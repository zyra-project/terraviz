// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The server side of a volume atlas's upload and transcode
 * (`docs/VOLUMETRIC_PHASE4_PLAN.md` §As built (4b-2)).
 *
 * An atlas arrives the way a companion's frames do, as an image
 * sequence through `POST .../asset` (`kind: 'volume'`) and
 * `.../asset/{upload_id}/complete`, which dispatches the transcode; the
 * runner encodes it and calls `/transcode-complete`, which lands here.
 * What differs is what the transcode writes and how it is kept in
 * order:
 *
 * - **It writes `volume_ref` and `volume_codec`**, the atlas's master
 *   playlist (`r2:videos/{id}/{upload}/master.m3u8`, built here from the
 *   route's ids, never taken from the caller) and the codec the encode
 *   reported. It never touches `data_ref` or the companion's
 *   `transcoding` lock, so an atlas and its companion can be uploaded
 *   and transcoded side by side.
 * - **The newest-minted dispatched upload wins.** There is no lock
 *   column: an atlas upload's row is `completed` once `/complete` has
 *   claimed it for dispatch (`claimAtlasUpload`), and an encode lands
 *   only while no atlas upload of the dataset minted after it (a higher
 *   ULID) has been claimed, and its own upload is still claimed (not
 *   failed, not put back to pending), both checked in the write itself. "Newest" is by mint, not
 *   by dispatch: an upload minted first and completed last is still the
 *   older one, and is refused at `/complete` if a newer one was already
 *   dispatched, and one claimed after a newer one is failed there before
 *   it is dispatched. Each atlas upload's run has a workflow
 *   concurrency group of its own, so no run is cancelled for another
 *   upload's: one cancelled while queued reports nothing, and would
 *   leave its upload claimed. An older run's encode is refused when it
 *   reports, and its upload marked superseded then
 *   (`volume_upload_superseded`); a failed run's report marks its
 *   upload `failed`
 *   (`failVolumeTranscode`), but only under the claim the run was
 *   dispatched with (`claimed_at`). A publisher's edit that moves
 *   `volume_ref` or changes `volume_layout` marks every claimed upload
 *   but the one the row then names failed
 *   (`atlasUploadsSupersededByEdit`), so neither an encode still
 *   running nor a late report of one that landed overwrites the edit.
 * - **The playlist is read back.** The codec written is the one the
 *   bundle's master playlist in R2 names, which must also be the one
 *   the runner reported, at the planned size, with one rendition.
 * - **The encode must still be the one the dataset asks for.** The
 *   runner reports the frame size, frames per timestep and rate it
 *   encoded at; a dataset whose layout or rate changed while it ran is
 *   refused rather than given an atlas planned for another.
 * - **It is a volume write like any other.** On a live row the volume
 *   with its new atlas passes the publish check first, and the write is
 *   guarded on every column that check read, as a publisher's edit is
 *   (`volume-publish.ts`), with its `dataset.update` audit row in the
 *   same batch.
 */

import type { CatalogEnv } from './env'
import { withDataNotices, type DatasetRow } from './catalog-store'
import { getAssetUpload, markTranscodingUploadCompleted, type AssetUploadRow } from './asset-uploads'
import { changedValue, datasetAuditStatement } from './audit-store'
import { buildVideoBundleMasterKey, isFrameSequencePrefix } from './r2-store'
import { resolveAssetRefStrict } from './r2-public-url'
import { invalidateSnapshot } from './snapshot'
import { validateVolumeFields, type ValidationError } from './validators'
import { hasVolume, hasVolumeColumns, volumeMigrationMissing, volumePublishErrors, volumeRulesGuard } from './volume-publish'
import {
  encodedAsPlanned,
  planAtlasEncode,
  type AtlasEncodedAs,
  type AtlasEncodePlan,
  type AtlasProblem,
} from '../../../../src/types/volume-atlas'
import { parseVolumeLayout } from '../../../../src/types/volume-layout'
import { isVolumeCodecString, volumeCodecFamily } from '../../../../src/types/volume-wire'

const ULID = '[0-9A-HJKMNP-TV-Z]{26}'

/** The `volume_ref` an atlas upload's transcode writes. */
export function volumeAtlasRef(datasetId: string, uploadId: string): string {
  return `r2:${buildVideoBundleMasterKey(datasetId, uploadId)}`
}

/**
 * The 2D companion's frame count, when this node knows it. While a
 * companion transcode runs, it is the incoming upload's: the companion
 * the atlas will sit beside once that lands (an incoming MP4 has no
 * count, so null). Otherwise `data_ref` is the bundle of an
 * image-sequence upload of this dataset, whose frame count is that
 * upload's. Null otherwise (an MP4 source, a link the publisher
 * pasted), and the duration rule is skipped. The row's own
 * `frame_count` is not used: a later MP4 upload leaves it holding the
 * previous sequence's count.
 */
export async function companionFrameCount(db: D1Database, row: DatasetRow): Promise<number | null> {
  let uploadId: string | null = null
  if (row.transcoding && row.active_transcode_upload_id) {
    uploadId = row.active_transcode_upload_id
  } else {
    const bundle = new RegExp(`^r2:videos/${row.id}/(${ULID})/master\\.m3u8$`).exec(row.data_ref ?? '')
    uploadId = bundle ? bundle[1] : null
  }
  if (!uploadId) return null
  const upload = await getAssetUpload(db, uploadId)
  if (!upload || upload.dataset_id !== row.id || upload.kind !== 'data') return null
  return upload.frame_count ?? null
}

/** The columns {@link companionFrameCount} reads, which an atlas's
 *  write is guarded on beside the volume rules' own. */
const COMPANION_COLUMNS = ['data_ref', 'transcoding', 'active_transcode_upload_id'] as const

/** Plan an atlas of `atlasFrames` frames against the row as it stands. */
export async function planAtlasForRow(
  db: D1Database,
  row: DatasetRow,
  atlasFrames: number,
): Promise<{ ok: true; plan: AtlasEncodePlan } | { ok: false; problems: AtlasProblem[] }> {
  return planAtlasEncode({
    volumeLayout: row.volume_layout,
    playbackFps: row.playback_fps,
    atlasFrames,
    companionFrames: await companionFrameCount(db, row),
  })
}

/**
 * The frame count of the atlas the row names, when this node encoded
 * it: `volume_ref` is the bundle of one of the dataset's own atlas
 * uploads, and that upload landed. Null for an atlas given as a link,
 * or one whose upload row is gone or never completed.
 */
async function landedAtlasFrameCount(db: D1Database, row: DatasetRow): Promise<number | null> {
  const bundle = new RegExp(`^r2:videos/${row.id}/(${ULID})/master\\.m3u8$`).exec(row.volume_ref ?? '')
  if (!bundle) return null
  const upload = await getAssetUpload(db, bundle[1])
  if (!upload || upload.dataset_id !== row.id || upload.kind !== 'volume' || upload.status !== 'completed') return null
  return upload.frame_count ?? null
}

/** What the publisher portal shows beside a dataset's volume. */
export interface VolumeProblems {
  /** Every reason a publish, or a live edit, would refuse the volume as
   *  it stands (`volumePublishErrors`), empty when there is none. */
  errors: ValidationError[]
  /** What a publish lets through but the publisher should fix: an
   *  atlas this node encoded that no longer matches the layout or the
   *  2D video. */
  warnings: ValidationError[]
}

/**
 * The publisher GET's `volume_errors` and `volume_warnings`: null when
 * the row has no volume, or the database has no volume columns.
 *
 * `errors` is the publish check itself. `warnings` asks one thing more,
 * of an atlas this node encoded: whether it is still a whole number of
 * timesteps at the layout's `framesPerStep`, and as many timesteps as
 * the 2D video, the rule the atlas was checked against when it landed
 * and that nothing asks again. A video uploaded again after the atlas,
 * a video transcode that failed after the atlas was planned against its
 * incoming upload, or a `framesPerStep` changed since, each leaves the
 * two apart, and only a new atlas closes it. The rule is
 * `planAtlasEncode`'s own; the messages say what to do about a stored
 * atlas rather than an upload.
 *
 * Not a publish refusal, so not an error: a 2D video given as an MP4
 * or a link has no length the node knows, and a refusal that holds
 * only for some videos would be one a publisher cannot predict. Nor is
 * it the whole of whether the atlas fits: the frame size and tiling it
 * was encoded at are not stored on the upload, so a layout edit that
 * keeps `framesPerStep` and changes the frame or the tiling is not
 * seen here.
 */
export async function volumeProblemsForRow(env: CatalogEnv, row: DatasetRow): Promise<VolumeProblems | null> {
  if (!hasVolumeColumns(row) || !hasVolume(row)) return null
  const errors = volumePublishErrors(row, ref => resolveAssetRefStrict(env, ref))
  const warnings: ValidationError[] = []
  const db = env.CATALOG_DB!
  const atlasFrames = await landedAtlasFrameCount(db, row)
  if (atlasFrames === null) return { errors, warnings }
  const companionFrames = await companionFrameCount(db, row)
  const planned = planAtlasEncode({
    volumeLayout: row.volume_layout,
    playbackFps: row.playback_fps,
    atlasFrames,
    companionFrames,
  })
  const F = parseVolumeLayout(row.volume_layout)?.framesPerStep
  if (planned.ok || F === undefined) return { errors, warnings }
  for (const problem of planned.problems) {
    if (problem.code === 'volume_frame_count') {
      warnings.push({
        field: 'volume_ref',
        code: 'volume_frame_count',
        message:
          `The atlas this node encoded has ${atlasFrames} frames, which is not a whole number of timesteps at ` +
          `${F} frames per timestep: the layout's frames per timestep changed after the atlas was encoded. ` +
          'Upload the atlas frames again, packed for this layout, or set frames per timestep back.',
      })
    } else if (problem.code === 'volume_duration' && companionFrames !== null) {
      warnings.push({
        field: 'volume_ref',
        code: 'volume_duration',
        message:
          `The dataset's 2D video has ${companionFrames} timesteps, but the atlas this node encoded has ` +
          `${atlasFrames / F} (${atlasFrames} frames at ${F} per timestep), so the two no longer line up. This ` +
          'happens when the video is uploaded again without the atlas, a video upload fails after the atlas ' +
          "was encoded, or the layout's frames per timestep changes. Upload the atlas frames again, packed " +
          'for the current layout and video.',
      })
    }
  }
  return { errors, warnings }
}

/** Whether a codec is one the transcode writes: H.264, which is all it
 *  encodes (`TRANSCODED_ATLAS_SHAPES`). */
export function isTranscodedAtlasCodec(codec: unknown): codec is string {
  return isVolumeCodecString(codec) && volumeCodecFamily(codec) === 'h264'
}

/** The body the runner posts for an atlas. */
export interface VolumeCompleteBody {
  upload_id: string
  source_digest: string
  /** The RFC 6381 codec the encode's master playlist names. */
  codec: string
  /** What the runner encoded, from its plan. */
  encoded: AtlasEncodedAs
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/** Read an atlas's `/transcode-complete` body beyond the two fields
 *  every body has (checked by the route). */
export function parseVolumeCompleteBody(
  raw: Record<string, unknown>,
  base: { upload_id: string; source_digest: string },
): VolumeCompleteBody | { error: string } {
  if (!isTranscodedAtlasCodec(raw.codec)) {
    return { error: 'codec must be the H.264 RFC 6381 codec the atlas encode wrote (avc1.… or avc3.…).' }
  }
  const encoded = raw.encoded
  if (typeof encoded !== 'object' || encoded === null || Array.isArray(encoded)) {
    return { error: 'encoded must be an object: the width, height, frames_per_step and playback_fps encoded at.' }
  }
  const e = encoded as Record<string, unknown>
  if (
    !Number.isInteger(e.width) || !Number.isInteger(e.height) || !Number.isInteger(e.frames_per_step) ||
    !isPositiveNumber(e.width) || !isPositiveNumber(e.height) || !isPositiveNumber(e.frames_per_step) ||
    !isPositiveNumber(e.playback_fps)
  ) {
    return { error: 'encoded.width, height and frames_per_step must be positive integers, and playback_fps a positive number.' }
  }
  return {
    ...base,
    codec: raw.codec,
    encoded: {
      width: e.width as number,
      height: e.height as number,
      frames_per_step: e.frames_per_step as number,
      playback_fps: e.playback_fps as number,
    },
  }
}

/** The outcome of an atlas's `/transcode-complete`, for the route to answer. */
export type VolumeCompleteResult =
  | { ok: true; dataset: DatasetRow | null; idempotent: boolean }
  | { ok: false; status: number; error: string; message: string }
  | { ok: false; status: number; errors: ValidationError[] }

function refusal(status: number, error: string, message: string): VolumeCompleteResult {
  return { ok: false, status, error, message }
}

/** True while no atlas upload of the dataset minted after `?` (the
 *  dataset, then the upload; ULIDs sort by mint time) has been claimed
 *  for dispatch. */
const NOT_SUPERSEDED_SQL =
  `NOT EXISTS (SELECT 1 FROM asset_uploads AS newer WHERE newer.dataset_id = ? AND newer.kind = 'volume' ` +
  `AND newer.status = 'completed' AND newer.id > ?)`

/** True while upload `?` is claimed for dispatch: `completed`, not
 *  failed and not put back to pending. A run whose dispatch errored
 *  after GitHub had taken it, and whose claim was released, does not
 *  land: the newest-wins check and an edit's sweep see only claimed
 *  uploads, so a released one landing could overwrite either. */
const OWN_CLAIMED_SQL = `EXISTS (SELECT 1 FROM asset_uploads AS own WHERE own.id = ? AND own.status = 'completed')`

/** Whether an atlas upload of the dataset minted after `upload` has
 *  been claimed for dispatch, so `upload`'s encode would not land. */
export async function isSuperseded(db: D1Database, upload: AssetUploadRow): Promise<boolean> {
  const held = await db
    .prepare(`SELECT 1 AS held WHERE ${NOT_SUPERSEDED_SQL}`)
    .bind(upload.dataset_id, upload.id)
    .first()
  return held === null
}

/**
 * Claim a pending atlas upload for dispatch: `completed` is what
 * "dispatched" means for one. True for the one call that moved it, so
 * two `/complete` calls racing on the same upload dispatch one runner,
 * not two. The claim comes before the dispatch, so the newest-wins
 * check sees it at once; {@link releaseAtlasClaim} puts it back when
 * the dispatch fails.
 */
export async function claimAtlasUpload(db: D1Database, uploadId: string, now: string): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE asset_uploads SET status = 'completed', completed_at = ?, failure_reason = NULL
       WHERE id = ? AND kind = 'volume' AND status = 'pending'`,
    )
    .bind(now, uploadId)
    .run()
  return (result.meta?.changes ?? 0) === 1
}

/** Mark a claimed atlas upload failed because a newer one was claimed
 *  first; it is not dispatched. */
export async function supersedeAtlasClaim(db: D1Database, uploadId: string, claimedAt: string): Promise<void> {
  await db
    .prepare(
      `UPDATE asset_uploads SET status = 'failed', failure_reason = 'volume_upload_superseded'
       WHERE id = ? AND kind = 'volume' AND status = 'completed' AND completed_at = ?`,
    )
    .bind(uploadId, claimedAt)
    .run()
}

/** Mark an upload whose encode was refused as superseded. Its run is
 *  over, and each atlas upload's run has a lane of its own, so an older
 *  upload's encode is refused here as a matter of course: marked, it
 *  reads as superseded rather than still encoding, and the failure
 *  report the refusal sets off finds it no longer claimed and changes
 *  nothing. Only the claim the upload holds now is marked. */
async function markRefusedAsSuperseded(db: D1Database, upload: AssetUploadRow): Promise<void> {
  await db
    .prepare(
      `UPDATE asset_uploads SET status = 'failed', failure_reason = 'volume_upload_superseded'
       WHERE id = ? AND kind = 'volume' AND status = 'completed' AND completed_at IS ?`,
    )
    .bind(upload.id, upload.completed_at)
    .run()
}

/** Put back a claim whose dispatch failed, so a retry dispatches again.
 *  Only the claim's own state is undone: an upload marked failed since
 *  stays failed. */
export async function releaseAtlasClaim(db: D1Database, uploadId: string, claimedAt: string): Promise<void> {
  await db
    .prepare(
      `UPDATE asset_uploads SET status = 'pending', completed_at = NULL
       WHERE id = ? AND kind = 'volume' AND status = 'completed' AND completed_at = ?`,
    )
    .bind(uploadId, claimedAt)
    .run()
}

/** Where an atlas upload stands, for `/complete`'s answers:
 *  `encoding` once dispatched, `applied` once its encode is the row's
 *  volume, `superseded` once a newer upload or an edit took its place,
 *  `failed` once its transcode failed or it was refused. */
export type AtlasUploadState = 'pending' | 'encoding' | 'applied' | 'superseded' | 'failed'

const SUPERSEDED_REASONS: ReadonlySet<string> = new Set(['volume_upload_superseded', 'superseded_by_edit'])

export async function atlasUploadState(
  db: D1Database,
  row: DatasetRow,
  upload: AssetUploadRow,
): Promise<AtlasUploadState> {
  if (row.volume_ref === volumeAtlasRef(row.id, upload.id)) return 'applied'
  if (upload.status === 'pending') return 'pending'
  if (upload.status === 'failed') {
    return SUPERSEDED_REASONS.has(upload.failure_reason ?? '') ? 'superseded' : 'failed'
  }
  return (await isSuperseded(db, upload)) ? 'superseded' : 'encoding'
}

/**
 * The statement, for a publisher's edit that moves `volume_ref` or
 * changes `volume_layout`, that marks failed (`superseded_by_edit`)
 * every claimed atlas upload of the dataset but the one the row names
 * after the edit (`kept`, when it names one). Runs in the edit's batch
 * under `written`, so only an edit that landed does this.
 *
 * Every one, not only those newer than the atlas the row held. An
 * encode lands while its upload is claimed and no newer one is, so a
 * report that arrives late (a runner retrying one whose first answer
 * was lost) could otherwise bring back the atlas the edit replaced, or
 * one older than it, which failing the replaced atlas would leave
 * newest. A layout change counts because an atlas's frames were packed
 * for the layout it was claimed under: one changed under its encode
 * (levels swapped, the header moved) would let it land under a layout
 * that reads it wrongly, and the plan's size and rate, which the
 * report is checked against, do not show that.
 */
export function atlasUploadsSupersededByEdit(
  db: D1Database,
  datasetId: string,
  kept: string | null,
  now: string,
  written: { sql: string; binds: unknown[] },
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE asset_uploads
         SET status = 'failed', failure_reason = 'superseded_by_edit', completed_at = ?
       WHERE dataset_id = ? AND kind = 'volume' AND status = 'completed'
         AND ('r2:videos/' || dataset_id || '/' || id || '/master.m3u8') IS NOT ?
         AND ${written.sql}`,
    )
    .bind(now, datasetId, kept, ...written.binds)
}

/** Read back what the atlas bundle's master playlist in R2 holds. */
export type AtlasMasterReading =
  | { ok: true; codec: string }
  | { ok: false; status: number; error: string; message: string }

/** A master playlist is a few hundred bytes; anything this size is not
 *  one the runner wrote. */
const MAX_MASTER_BYTES = 64 * 1024

/**
 * Read the master playlist of an atlas bundle from R2 and check it is
 * the encode the plan asked for: one rendition, at the planned size,
 * naming one H.264 codec. Answers that codec, which is what the
 * dataset's `volume_codec` is set to.
 */
export async function readAtlasMaster(
  env: CatalogEnv,
  datasetId: string,
  uploadId: string,
  plan: Pick<AtlasEncodePlan, 'width' | 'height'>,
): Promise<AtlasMasterReading> {
  if (!env.CATALOG_R2) {
    return {
      ok: false,
      status: 503,
      error: 'r2_unconfigured',
      message: 'The CATALOG_R2 binding is not configured, so the atlas bundle cannot be read back.',
    }
  }
  const key = buildVideoBundleMasterKey(datasetId, uploadId)
  const object = await env.CATALOG_R2.get(key)
  if (!object) {
    return {
      ok: false,
      status: 409,
      error: 'volume_bundle_missing',
      message: `The atlas bundle's master playlist (${key}) is not in R2. The transcode did not upload it.`,
    }
  }
  if (object.size > MAX_MASTER_BYTES) {
    return { ok: false, status: 409, error: 'volume_bundle_mismatch', message: `${key} is too large to be a master playlist.` }
  }
  const text = await object.text()
  const streams = text.split(/\r?\n/).filter(line => line.startsWith('#EXT-X-STREAM-INF:'))
  if (streams.length !== 1) {
    return {
      ok: false,
      status: 409,
      error: 'volume_bundle_mismatch',
      message: `${key} lists ${streams.length} renditions; an atlas has exactly one.`,
    }
  }
  const resolution = /[:,]RESOLUTION=(\d+)x(\d+)(?:,|$)/.exec(streams[0])
  if (!resolution || Number(resolution[1]) !== plan.width || Number(resolution[2]) !== plan.height) {
    return {
      ok: false,
      status: 409,
      error: 'volume_bundle_mismatch',
      message:
        `${key}'s rendition is ${resolution ? `${resolution[1]}×${resolution[2]}` : 'of no stated size'}; ` +
        `the atlas was planned at ${plan.width}×${plan.height}.`,
    }
  }
  const codecs = /[:,]CODECS="([^"]*)"/.exec(streams[0])
  const codec = codecs?.[1] ?? ''
  if (!isTranscodedAtlasCodec(codec)) {
    return {
      ok: false,
      status: 409,
      error: 'volume_bundle_mismatch',
      message: `${key} names ${codec ? `codec "${codec}"` : 'no codec'}; an atlas bundle names one H.264 codec.`,
    }
  }
  return { ok: true, codec }
}

/**
 * Land an atlas's encode on its dataset: write `volume_ref` (built here)
 * and `volume_codec`, after the checks the module docstring lists. The
 * caller has checked the caller is privileged and that `upload` is this
 * dataset's `volume` upload.
 */
export async function completeVolumeTranscode(
  env: CatalogEnv,
  actorId: string,
  row: DatasetRow,
  upload: AssetUploadRow,
  body: VolumeCompleteBody,
  retried = false,
): Promise<VolumeCompleteResult> {
  const db = env.CATALOG_DB!
  const targetKey = upload.target_ref.startsWith('r2:') ? upload.target_ref.slice('r2:'.length) : ''
  if (upload.frame_count == null || !isFrameSequencePrefix(targetKey)) {
    return refusal(409, 'upload_kind_mismatch', `Upload ${upload.id} is not an atlas image sequence.`)
  }
  if (body.source_digest !== upload.claimed_digest) {
    return refusal(
      409,
      'source_digest_mismatch',
      'Supplied source_digest does not match the atlas upload\'s frame list. Refusing to apply: the workflow may ' +
        'be reporting the wrong upload.',
    )
  }
  if (!hasVolumeColumns(row)) return { ok: false, status: 503, errors: [volumeMigrationMissing('volume_ref')] }

  const volumeRef = volumeAtlasRef(row.id, upload.id)
  const now = new Date().toISOString()
  if (row.volume_ref === volumeRef && row.volume_codec === body.codec) {
    // A retry whose first answer was lost on the wire: the encode
    // already landed. The upload is marked as the first call would have.
    await markTranscodingUploadCompleted(db, upload.id, now)
    return { ok: true, dataset: row, idempotent: true }
  }
  if (upload.status === 'failed') {
    return refusal(
      409,
      'upload_failed',
      `Atlas upload ${upload.id} was reported failed (${upload.failure_reason ?? 'unknown'}), so its encode is not applied.`,
    )
  }
  if (upload.status !== 'completed') {
    return refusal(
      409,
      'upload_not_claimed',
      `Atlas upload ${upload.id} is not claimed for dispatch (its dispatch was reported failed and put back), so ` +
        'this encode is not applied. Completing the upload again dispatches it again.',
    )
  }
  if (await isSuperseded(db, upload)) {
    await markRefusedAsSuperseded(db, upload)
    return refusal(
      409,
      'volume_upload_superseded',
      `A later atlas upload of dataset ${row.id} has been dispatched, so upload ${upload.id}'s encode is not applied.`,
    )
  }

  const planned = await planAtlasForRow(db, row, upload.frame_count)
  if (!planned.ok) return { ok: false, status: 409, errors: planned.problems }
  if (!encodedAsPlanned(body.encoded, planned.plan)) {
    const p = planned.plan
    return {
      ok: false,
      status: 409,
      errors: [{
        field: 'volume_layout',
        code: 'volume_encode_stale',
        message:
          `The atlas was encoded at ${body.encoded.width}×${body.encoded.height}, ${body.encoded.frames_per_step} ` +
          `frame(s) a timestep at ${body.encoded.playback_fps} timesteps a second, but the dataset now asks for ` +
          `${p.width}×${p.height}, ${p.framesPerStep} at ${p.playbackFps}: its layout or rate changed during the ` +
          'transcode. Upload the atlas again.',
      }],
    }
  }

  // The codec written is the one the bundle names; the runner's report
  // must agree with it. Mock R2 has no bundle to read, so it trusts the
  // report.
  let codec = body.codec
  if (env.MOCK_R2 !== 'true') {
    const master = await readAtlasMaster(env, row.id, upload.id, planned.plan)
    if (!master.ok) return master
    if (master.codec !== body.codec) {
      return refusal(
        409,
        'volume_codec_mismatch',
        `The runner reported codec "${body.codec}", but the bundle's master playlist names "${master.codec}".`,
      )
    }
    codec = master.codec
  }

  const after = { ...row, volume_ref: volumeRef, volume_codec: codec } as DatasetRow
  const fieldErrors: ValidationError[] = []
  validateVolumeFields({ volume_ref: volumeRef, volume_codec: codec }, fieldErrors)
  if (fieldErrors.length) return { ok: false, status: 409, errors: fieldErrors }
  const live = row.published_at != null && row.retracted_at == null
  if (live) {
    const errors = volumePublishErrors(after, ref => resolveAssetRefStrict(env, ref))
    if (errors.length) return { ok: false, status: 409, errors }
  }

  // Guarded on every column the check read and the row's publication,
  // as a publisher's volume edit is, on the columns the plan read the
  // companion from, and on the upload's standing: not superseded, not
  // marked failed. The audit row is selected under the same condition
  // in the same batch, so it exists exactly when the atlas lands, with
  // the atlas it replaced.
  const rules = volumeRulesGuard(row, { publication: true })
  const companion = COMPANION_COLUMNS.map(column => `${column} IS ?`).join(' AND ')
  const guard = {
    sql: `${rules.sql} AND ${companion} AND ${NOT_SUPERSEDED_SQL} AND ${OWN_CLAIMED_SQL}`,
    binds: [...rules.binds, ...COMPANION_COLUMNS.map(column => row[column] ?? null), row.id, upload.id, upload.id],
  }
  const results = await withDataNotices(async withNotices => {
    const audit = datasetAuditStatement(db, {
      actorId,
      action: 'dataset.update',
      datasetId: row.id,
      now,
      metadata: {
        fields: ['volume_ref', 'volume_codec'],
        reason: 'volume_transcode_complete',
        upload_id: upload.id,
        volume_codec: codec,
      },
      fromRow: [changedValue('volume_ref', volumeRef)],
      notice: withNotices,
      guard,
    }).statement
    const write = db
      .prepare(
        `UPDATE datasets SET volume_ref = ?, volume_codec = ?, updated_at = ? WHERE id = ? AND ${guard.sql}`,
      )
      .bind(volumeRef, codec, now, row.id, ...guard.binds)
    return db.batch([audit, write])
  })
  if ((results[1].meta?.changes ?? 0) === 0) {
    if (await isSuperseded(db, upload)) {
      await markRefusedAsSuperseded(db, upload)
      return refusal(
        409,
        'volume_upload_superseded',
        `A later atlas upload of dataset ${row.id} was dispatched while this encode was being applied.`,
      )
    }
    // The row or the upload moved under the write. Once, read both
    // again and judge the encode afresh: a companion stamped or landed
    // in between usually leaves its length, and so the plan, as it was.
    if (!retried) {
      const [fresh, freshUpload] = await Promise.all([
        db.prepare(`SELECT * FROM datasets WHERE id = ?`).bind(row.id).first<DatasetRow>(),
        getAssetUpload(db, upload.id),
      ])
      if (fresh && freshUpload) return completeVolumeTranscode(env, actorId, fresh, freshUpload, body, true)
    }
    return {
      ok: false,
      status: 409,
      errors: [{
        field: 'volume',
        code: 'concurrent_update',
        message:
          'The dataset, its volume or the atlas upload changed while the encode was being applied. Nothing was ' +
          'saved; upload the atlas again if it is still wanted.',
      }],
    }
  }

  // The dispatch marked the upload completed; this is the backstop for
  // a dispatch whose mark was lost, as the companion's route does.
  await markTranscodingUploadCompleted(db, upload.id, now)
  const updated = await db.prepare(`SELECT * FROM datasets WHERE id = ?`).bind(row.id).first<DatasetRow>()
  if (updated?.published_at && !updated.retracted_at) await invalidateSnapshot(env)
  return { ok: true, dataset: updated, idempotent: false }
}

/**
 * Record an atlas transcode's failure (the workflow's failure step):
 * the upload becomes `failed`, which takes it out of the running for
 * "newest dispatched", and a later report of its encode is refused. No
 * dataset column changes, since an atlas holds no lock on the row, so
 * no audit row is written either; the Actions run is the record of
 * why. A report for an encode that already landed, or for an upload of
 * another dataset, changes nothing. Returns whether the upload was
 * marked.
 *
 * `claimedAt` is the claim the failed run was dispatched under (the
 * dispatch payload's `claimed_at`, echoed back by the failure step).
 * Given, only that claim is failed: a run whose upload has since been
 * released and claimed again (a retry after a dispatch that errored
 * though GitHub had taken it) is cancelled by the retry's run, and its
 * report must not fail the upload the retry is encoding. Absent (a
 * dispatch from before the field), any pending or claimed upload is.
 */
export async function failVolumeTranscode(
  db: D1Database,
  row: DatasetRow,
  upload: AssetUploadRow,
  now: string,
  claimedAt: string | null = null,
): Promise<boolean> {
  if (row.volume_ref === volumeAtlasRef(row.id, upload.id)) return false
  const claim = claimedAt == null ? `status IN ('pending', 'completed')` : `status = 'completed' AND completed_at = ?`
  const result = await db
    .prepare(
      `UPDATE asset_uploads
         SET status = 'failed', completed_at = ?, failure_reason = 'transcode_failed'
       WHERE id = ? AND dataset_id = ? AND kind = 'volume' AND ${claim}
         AND NOT EXISTS (SELECT 1 FROM datasets WHERE datasets.id = ? AND datasets.volume_ref IS ?)`,
    )
    .bind(now, upload.id, row.id, ...(claimedAt == null ? [] : [claimedAt]), row.id, volumeAtlasRef(row.id, upload.id))
    .run()
  return (result.meta?.changes ?? 0) > 0
}

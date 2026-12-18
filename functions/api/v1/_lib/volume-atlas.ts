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
 * - **The newest dispatched upload wins.** There is no lock column: an
 *   atlas upload's row is `completed` once its transcode is dispatched,
 *   and an encode lands only while no later atlas upload of the dataset
 *   has been dispatched and its own upload has not been reported failed,
 *   both checked in the write itself. The workflow cancels an older
 *   atlas run when a newer one starts, and the cancelled run's failure
 *   report marks its upload `failed` (`failVolumeTranscode`).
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
import { hasVolumeColumns, volumeMigrationMissing, volumePublishErrors, volumeRulesGuard } from './volume-publish'
import {
  encodedAsPlanned,
  planAtlasEncode,
  type AtlasEncodedAs,
  type AtlasEncodePlan,
  type AtlasProblem,
} from '../../../../src/types/volume-atlas'
import { isVolumeCodecString, volumeCodecFamily } from '../../../../src/types/volume-wire'

const ULID = '[0-9A-HJKMNP-TV-Z]{26}'

/** The `volume_ref` an atlas upload's transcode writes. */
export function volumeAtlasRef(datasetId: string, uploadId: string): string {
  return `r2:${buildVideoBundleMasterKey(datasetId, uploadId)}`
}

/**
 * The 2D companion's frame count, when this node knows it: its
 * `data_ref` is the bundle of an image-sequence upload of this dataset,
 * whose frame count is that upload's. Null otherwise (an MP4 source, a
 * link the publisher pasted), and the duration rule is skipped. The
 * row's own `frame_count` is not used: a later MP4 upload leaves it
 * holding the previous sequence's count.
 */
export async function companionFrameCount(db: D1Database, row: DatasetRow): Promise<number | null> {
  const bundle = new RegExp(`^r2:videos/${row.id}/(${ULID})/master\\.m3u8$`).exec(row.data_ref ?? '')
  if (!bundle) return null
  const upload = await getAssetUpload(db, bundle[1])
  if (!upload || upload.dataset_id !== row.id || upload.kind !== 'data') return null
  return upload.frame_count ?? null
}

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

/** True while no atlas upload of the dataset newer than `?` (the
 *  dataset, then the upload) has had its transcode dispatched. */
const NOT_SUPERSEDED_SQL =
  `NOT EXISTS (SELECT 1 FROM asset_uploads AS newer WHERE newer.dataset_id = ? AND newer.kind = 'volume' ` +
  `AND newer.status = 'completed' AND newer.id > ?)`

/** True while upload `?` has not been reported failed. */
const NOT_FAILED_SQL = `EXISTS (SELECT 1 FROM asset_uploads AS own WHERE own.id = ? AND own.status != 'failed')`

/** Whether an atlas upload of the dataset newer than `upload` has had
 *  its transcode dispatched, so `upload`'s encode would not land. */
export async function isSuperseded(db: D1Database, upload: AssetUploadRow): Promise<boolean> {
  const held = await db
    .prepare(`SELECT 1 AS held WHERE ${NOT_SUPERSEDED_SQL}`)
    .bind(upload.dataset_id, upload.id)
    .first()
  return held === null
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
  if (await isSuperseded(db, upload)) {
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

  const after = { ...row, volume_ref: volumeRef, volume_codec: body.codec } as DatasetRow
  const fieldErrors: ValidationError[] = []
  validateVolumeFields({ volume_ref: volumeRef, volume_codec: body.codec }, fieldErrors)
  if (fieldErrors.length) return { ok: false, status: 409, errors: fieldErrors }
  const live = row.published_at != null && row.retracted_at == null
  if (live) {
    const errors = volumePublishErrors(after, ref => resolveAssetRefStrict(env, ref))
    if (errors.length) return { ok: false, status: 409, errors }
  }

  // Guarded on every column the check read and the row's publication,
  // as a publisher's volume edit is, and on the upload's standing: not
  // superseded, not reported failed. The audit row is selected under
  // the same condition in the same batch, so it exists exactly when the
  // atlas lands, with the atlas it replaced.
  const rules = volumeRulesGuard(row, { publication: true })
  const guard = {
    sql: `${rules.sql} AND ${NOT_SUPERSEDED_SQL} AND ${NOT_FAILED_SQL}`,
    binds: [...rules.binds, row.id, upload.id, upload.id],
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
        volume_codec: body.codec,
      },
      fromRow: [changedValue('volume_ref', volumeRef)],
      notice: withNotices,
      guard,
    }).statement
    const write = db
      .prepare(
        `UPDATE datasets SET volume_ref = ?, volume_codec = ?, updated_at = ? WHERE id = ? AND ${guard.sql}`,
      )
      .bind(volumeRef, body.codec, now, row.id, ...guard.binds)
    return db.batch([audit, write])
  })
  if ((results[1].meta?.changes ?? 0) === 0) {
    if (await isSuperseded(db, upload)) {
      return refusal(
        409,
        'volume_upload_superseded',
        `A later atlas upload of dataset ${row.id} was dispatched while this encode was being applied.`,
      )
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
 * Record an atlas transcode's failure (the workflow's failure step, a
 * failed or cancelled run): the upload becomes `failed`, which takes it
 * out of the running for "newest dispatched", and a later report of its
 * encode is refused. No dataset column changes, since an atlas holds no
 * lock on the row. A report for an encode that already landed changes
 * nothing. Returns whether the upload was marked.
 */
export async function failVolumeTranscode(
  db: D1Database,
  row: DatasetRow,
  upload: AssetUploadRow,
  now: string,
): Promise<boolean> {
  if (row.volume_ref === volumeAtlasRef(row.id, upload.id)) return false
  const result = await db
    .prepare(
      `UPDATE asset_uploads
         SET status = 'failed', completed_at = ?, failure_reason = 'transcode_failed'
       WHERE id = ? AND kind = 'volume' AND status IN ('pending', 'completed')
         AND NOT EXISTS (SELECT 1 FROM datasets WHERE datasets.id = ? AND datasets.volume_ref IS ?)`,
    )
    .bind(now, upload.id, row.id, volumeAtlasRef(row.id, upload.id))
    .run()
  return (result.meta?.changes ?? 0) > 0
}

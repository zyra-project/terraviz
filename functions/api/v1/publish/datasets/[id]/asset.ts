// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * POST /api/v1/publish/datasets/{id}/asset
 *
 * Initiate an asset upload. Body declares
 * `{ kind, mime, size, content_digest }`; the handler validates the
 * shape, picks the right backend (Stream for `data` videos, R2 for
 * everything else), mints a short-lived upload URL, and persists an
 * `asset_uploads` row in `pending` state. The publisher then PUTs/
 * POSTs the file bytes directly to the URL we returned, then calls
 * `POST .../{upload_id}/complete` (Commit D) which verifies the
 * digest and flips the corresponding `*_ref` column on the dataset
 * row.
 *
 * Response shape:
 *   {
 *     "upload_id": "01HX...",      // ULID, key for /complete
 *     "kind":      "data",
 *     "target":    "stream" | "r2",
 *     "stream":    { "upload_url", "stream_uid" }    // when target=stream
 *     "r2":        { "method", "url", "headers", "key" } // when target=r2
 *     "expires_at": "2026-04-29T..."
 *   }
 *
 * Authorization: same publisher-API rules as the rest of `/publish/`.
 * Community publishers can only initiate uploads for rows they own;
 * staff see everything. 404 — same as `GET .../{id}` — when the row
 * isn't visible; 403 `forbidden_role` when it is visible but the
 * caller's role cannot edit it (the same rule as PUT).
 *
 * Failure modes:
 *   - 400 invalid_json / invalid_body — body shape problems.
 *   - 400 with `{errors: [...]}` — per-field validation failures
 *     (kind, mime, size cap, content_digest shape).
 *   - 403 forbidden_role — the row is visible but not editable by
 *     the caller's role.
 *   - 404 not_found — dataset id not visible to caller.
 *   - 503 binding_missing — CATALOG_DB / CATALOG_KV not wired (the
 *     middleware catches CATALOG_DB; CATALOG_R2 only matters at
 *     /complete time).
 *   - 503 r2_unconfigured / stream_unconfigured — neither real
 *     credentials nor mock-mode flag is set. Surfaced explicitly so
 *     a misconfigured deploy gets a fix-it hint, not a 500.
 */

import type { CatalogEnv } from '../../../_lib/env'
import type { PublisherData } from '../../_middleware'
import type { DatasetRow } from '../../../_lib/catalog-store'
import type { PublisherRow } from '../../../_lib/publisher-store'
import { canMutateDataset, getDatasetForPublisher } from '../../../_lib/dataset-mutations'
import { isConfigurationError, safeErrorReason } from '../../../_lib/errors'
import { isLoopbackHost } from '../../../_lib/loopback'
import { RENDER_ENCODING_DATA_LUMA } from '../../../../../../src/types/color-scale'
import {
  FRAME_OPERATION_CONCURRENCY,
  runBoundedPool,
} from '../../../_lib/bounded-pool'
import {
  buildAssetKey,
  buildContentAddressedFrameKey,
  buildFrameSequencePrefix,
  buildFrameSourceFilenamesKey,
  buildVideoSourceKey,
  buildVolumeFrameKey,
  presignPut,
  R2_PUT_TTL_SECONDS,
  R2_PUT_TTL_VIDEO_SECONDS,
  type AssetKind,
} from '../../../_lib/r2-store'
import {
  mintDirectUploadUrl,
  STREAM_DIRECT_UPLOAD_TTL_SECONDS,
} from '../../../_lib/stream-store'
import {
  extForMime,
  insertAssetUpload,
  validateAssetInit,
  validateImageSequenceInit,
} from '../../../_lib/asset-uploads'
import { newUlid } from '../../../_lib/ulid'
import { planAtlasForRow } from '../../../_lib/volume-atlas'
import { hasVolumeColumns, volumeMigrationMissing } from '../../../_lib/volume-publish'

const CONTENT_TYPE = 'application/json; charset=utf-8'

function jsonError(status: number, error: string, message: string): Response {
  return new Response(JSON.stringify({ error, message }), {
    status,
    headers: { 'Content-Type': CONTENT_TYPE },
  })
}

function pickId(context: Parameters<PagesFunction<CatalogEnv, 'id'>>[0]): string | null {
  const idParam = context.params.id
  const id = Array.isArray(idParam) ? idParam[0] : idParam
  return id || null
}

/**
 * Decide which backend an `(kind, mime)` pair lands in. Phase 3pd
 * collapsed the two-backend split: Cloudflare Stream is gone, R2
 * is the only target. Video data still gets a special key layout
 * (see `buildVideoSourceKey` in `r2-store.ts`) so the GHA transcode
 * workflow can find the source at a predictable path, but the
 * upload mechanism is the same presigned PUT.
 *
 * The function signature still returns the union type so
 * downstream code paths can be torn out incrementally — the Stream
 * branch in `complete.ts` and `stream-store.ts` is now dead code
 * waiting for a follow-up cleanup PR.
 */
function chooseTarget(_kind: AssetKind, _mime: string): 'r2' | 'stream' {
  return 'r2'
}

/**
 * Is this a video data upload? Distinct from *where it lands*: since
 * the `transcode: false` option, a video data upload may be either a
 * source for the workflow or the served asset itself.
 *
 * This predicate governs the things true of both — the extended
 * presigned TTL (a 10 GB ceiling either way) and the concurrency
 * guard, which matters *more* for a publish-as-is upload: an in-flight
 * transcode's `/transcode-complete` would overwrite the `data_ref` a
 * direct upload just wrote.
 */
function isVideoDataUpload(kind: AssetKind, mime: string): boolean {
  return kind === 'data' && mime === 'video/mp4'
}

/**
 * For `kind='data'`, the upload's mime must match the dataset's
 * declared `format` so the catalog row stays internally consistent.
 * Tour datasets are the one cross-bucket case: the row says
 * `tour/json`; the upload's actual HTTP content-type is
 * `application/json`.
 */
export function mimeMatchesFormat(mime: string, format: string): boolean {
  if (mime === format) return true
  if (format === 'tour/json' && mime === 'application/json') return true
  return false
}

export const onRequestPost: PagesFunction<CatalogEnv, 'id'> = async context => {
  const publisher = (context.data as unknown as PublisherData).publisher
  const id = pickId(context)
  if (!id) return jsonError(400, 'invalid_request', 'Missing dataset id.')

  const existing = await getDatasetForPublisher(context.env.CATALOG_DB!, publisher, id)
  if (!existing) return jsonError(404, 'not_found', `Dataset ${id} not found.`)
  // An upload ends in a write to the row, so it takes the same role as
  // PUT: a reviewer can see every row and change none.
  if (!canMutateDataset(publisher, existing)) {
    return jsonError(403, 'forbidden_role', 'Uploading to this dataset requires an authoring role.')
  }

  let body: unknown
  try {
    body = await context.request.json()
  } catch {
    return jsonError(400, 'invalid_json', 'Request body is not valid JSON.')
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return jsonError(400, 'invalid_body', 'Request body must be an object.')
  }

  // Discriminator: an image-sequence upload arrives as the same
  // /asset endpoint but with a `frames` array in the body. Route
  // the request through a different validator + key-minting flow.
  // The MP4 / single-image path is everything below this block.
  if (Array.isArray((body as Record<string, unknown>).frames)) {
    return handleImageSequenceInit(
      context,
      id,
      publisher,
      existing,
      body as Record<string, unknown>,
    )
  }

  const validated = validateAssetInit(body as Record<string, unknown>)
  if (!validated.ok) {
    return new Response(JSON.stringify({ errors: validated.errors }), {
      status: 400,
      headers: { 'Content-Type': CONTENT_TYPE },
    })
  }
  const { kind, mime, size, content_digest, transcode } = validated.value

  // For `data` uploads, the mime must match the dataset's declared
  // `format` — otherwise we'd commit a `data_ref` to bytes whose
  // type contradicts the catalog row, breaking manifest resolution
  // for downstream consumers. `tour/json` ↔ `application/json` is
  // the one cross-bucket equivalence we honour (the row says
  // `tour/json`; the upload's HTTP content-type is the standard
  // `application/json`).
  if (kind === 'data' && !mimeMatchesFormat(mime, existing.format)) {
    return new Response(
      JSON.stringify({
        errors: [
          {
            field: 'mime',
            code: 'mime_format_mismatch',
            message: `Upload mime "${mime}" does not match dataset format "${existing.format}". Update the dataset's format first if you intend to change the asset type.`,
          },
        ],
      }),
      { status: 400, headers: { 'Content-Type': CONTENT_TYPE } },
    )
  }

  // Refuse to mint a fresh video-source upload while the row is
  // already transcoding. The overlap-guard in
  // /asset/{upload_id}/complete would 409 the same case later,
  // but a 2-hour presigned PUT URL paired with the 10 GB
  // MAX_BYTES_DATA cap means a publisher (or stale edit-page
  // tab) could waste a multi-GB upload before learning the row
  // is locked. Failing fast at mint time saves the bandwidth.
  // PR #112 followup — asset.ts:pre-mint-transcoding-check.
  //
  // Scope is video-only — image and aux uploads don't go through
  // the transcoding lifecycle, so a parallel image upload during
  // a video transcode is harmless.
  // `transcode: false` is only offered where the transcode is
  // destructive rather than merely redundant. For a data-encoded
  // video, luma *is* the measurement: `DATA_ENCODED_RENDITIONS` pins
  // one rung at 4096x2048, so a larger frame is decimated, and the
  // re-encode moves values rather than softening a picture. For an
  // ordinary video the transcode earns its keep — it normalises to 30
  // fps, which `tourEngine`'s `requestedFps / 30` assumes, and builds
  // the ladder the player expects. Refusing here rather than in the UI
  // because the UI is not the authoritative check.
  if (!transcode) {
    if (!isVideoDataUpload(kind, mime)) {
      return jsonError(
        422,
        'transcode_not_applicable',
        'transcode: false applies only to a kind="data" upload with mime="video/mp4". ' +
          'Every other asset kind is already stored as uploaded.',
      )
    }
    if (existing.render_encoding !== RENDER_ENCODING_DATA_LUMA) {
      return jsonError(
        422,
        'transcode_required',
        'transcode: false publishes the uploaded file as the served asset without ' +
          're-encoding, which is supported only for data-encoded datasets ' +
          `(render_encoding = "${RENDER_ENCODING_DATA_LUMA}"). Dataset ${id} has ` +
          `render_encoding = ${existing.render_encoding ?? 'null'}. For an ordinary ` +
          'video the transcode normalises frame rate to 30 fps and builds the HLS ' +
          'ladder the player expects; skipping it would publish whatever was uploaded. ' +
          "Set the dataset's render encoding first, or omit transcode.",
      )
    }
  }

  if (isVideoDataUpload(kind, mime) && existing.transcoding) {
    return jsonError(
      409,
      'transcoding_in_progress',
      `Dataset ${id} is already transcoding ` +
        (existing.active_transcode_upload_id
          ? `upload ${existing.active_transcode_upload_id}`
          : `(no active upload binding — corrupted state, contact an operator)`) +
        `. Wait for the workflow to finish (the "Transcoding…" badge on the detail ` +
        `page will clear when it does) before starting a new upload.`,
    )
  }

  const target = chooseTarget(kind, mime)
  const uploadId = newUlid()
  const now = new Date().toISOString()
  // Whether this upload is in mock mode — used by the CLI / portal
  // to skip the actual byte transit (the mock URLs aren't reachable)
  // and by `/complete` to short-circuit digest verification (no
  // bytes were ever uploaded). Mirrors the existing Stream-mock
  // behaviour: the publisher's claimed digest becomes ground truth.
  const mock =
    (target === 'r2' && context.env.MOCK_R2 === 'true') ||
    (target === 'stream' && context.env.MOCK_STREAM === 'true')

  // Defense in depth: refuse mock mode on a non-loopback hostname.
  // A misconfigured production deploy with `MOCK_R2=true` /
  // `MOCK_STREAM=true` left on could otherwise mint stub upload
  // URLs and accept them at /complete without any real bytes. Same
  // pattern as the publish middleware's `DEV_BYPASS_ACCESS` check.
  if (mock) {
    const url = new URL(context.request.url)
    if (!isLoopbackHost(url.hostname)) {
      const flag = target === 'stream' ? 'mock_stream_unsafe' : 'mock_r2_unsafe'
      const envVar = target === 'stream' ? 'MOCK_STREAM' : 'MOCK_R2'
      return jsonError(
        500,
        flag,
        `${envVar}=true refuses to honor a non-loopback hostname (got "${url.hostname}").`,
      )
    }
  }

  // Mint the upload URL + target_ref. Errors from the storage helpers
  // (R2 unconfigured, Stream API failure, etc.) become 503s — we don't
  // know whether to retry or fix config without operator action.
  let response: AssetInitResponse
  try {
    if (target === 'stream') {
      const mint = await mintDirectUploadUrl(context.env, {
        meta: { dataset_id: id, upload_id: uploadId, kind, content_digest },
      })
      const targetRef = `stream:${mint.stream_uid}`
      await insertAssetUpload(context.env.CATALOG_DB!, {
        id: uploadId,
        dataset_id: id,
        publisher_id: publisher.id,
        kind,
        target: 'stream',
        target_ref: targetRef,
        mime,
        declared_size: size,
        claimed_digest: content_digest,
        created_at: now,
      })
      response = {
        upload_id: uploadId,
        kind,
        target: 'stream',
        stream: { upload_url: mint.upload_url, stream_uid: mint.stream_uid },
        expires_at: mint.expires_at,
        mock,
      }
    } else {
      // Video data uploads land at the predictable
      // `uploads/{dataset_id}/{upload_id}/source.mp4` key so the
      // GHA transcode workflow can find them via the
      // `client_payload.source_key` passed in the
      // repository_dispatch fired at /complete time. Per-upload
      // prefix keeps a re-upload to a still-transcoding row from
      // overwriting the source bytes the prior workflow may still
      // be reading. Every other asset kind keeps the content-
      // addressed `datasets/{id}/by-digest/...` scheme that lets
      // revisions land at a new path without invalidating any
      // existing cache.
      const ext = extForMime(mime)
      const hex = content_digest.slice('sha256:'.length)
      const isVideo = isVideoDataUpload(kind, mime)
      // `transcode: false` sends a video to the content-addressed key
      // instead of `uploads/…/source.mp4`. That single choice is the
      // whole mechanism: `/complete` branches on `isVideoSourceKey`,
      // so a key that does not match it takes the direct path —
      // `data_ref` written from the upload's own ref, no dispatch, no
      // `transcoding=1`. Nothing downstream needed a new branch.
      const key = isVideo && transcode
        ? buildVideoSourceKey(id, uploadId)
        : buildAssetKey(id, kind, hex, ext)
      // Video sources get the extended TTL — `R2_PUT_TTL_SECONDS`
      // (15 min) is fine for image / aux uploads but too short
      // for the 10 GB MAX_BYTES_DATA ceiling on residential
      // uplinks. PR #112 followup — the prior default expired
      // multi-GB uploads mid-transfer.
      const presigned = await presignPut(context.env, key, {
        contentType: mime,
        ttlSeconds: isVideo ? R2_PUT_TTL_VIDEO_SECONDS : undefined,
      })
      const targetRef = `r2:${key}`
      await insertAssetUpload(context.env.CATALOG_DB!, {
        id: uploadId,
        dataset_id: id,
        publisher_id: publisher.id,
        kind,
        target: 'r2',
        target_ref: targetRef,
        mime,
        declared_size: size,
        claimed_digest: content_digest,
        created_at: now,
      })
      response = {
        upload_id: uploadId,
        kind,
        target: 'r2',
        r2: {
          method: presigned.method,
          url: presigned.url,
          headers: presigned.headers,
          key: presigned.key,
        },
        expires_at: presigned.expires_at,
        mock,
      }
    }
  } catch (err) {
    // Distinguish missing-credentials (operator must fix the deploy)
    // from upstream-service failures (transient, may succeed on retry).
    // `safeErrorReason` preserves our typed-error messages but redacts
    // arbitrary thrown values to a generic fallback so internal paths
    // / SDK stack content can't leak — CodeQL "Information exposure
    // through a stack trace" guard.
    if (isConfigurationError(err)) {
      const code = target === 'stream' ? 'stream_unconfigured' : 'r2_unconfigured'
      return jsonError(503, code, safeErrorReason(err, 'Upload backend is not configured.'))
    }
    const code = target === 'stream' ? 'stream_upstream_error' : 'r2_upstream_error'
    return jsonError(502, code, safeErrorReason(err, 'Upload backend returned an error.'))
  }

  return new Response(JSON.stringify(response), {
    status: 201,
    headers: {
      'Content-Type': CONTENT_TYPE,
      'Cache-Control': 'private, no-store',
      Location: `/api/v1/publish/datasets/${id}/asset/${uploadId}`,
    },
  })
}

interface AssetInitResponse {
  upload_id: string
  kind: AssetKind
  target: 'r2' | 'stream'
  stream?: { upload_url: string; stream_uid: string }
  r2?: { method: 'PUT'; url: string; headers: Record<string, string>; key: string }
  expires_at: string
  /**
   * `true` when MOCK_R2 / MOCK_STREAM is set for this target. The
   * mint URL is reachable only as a string (mock-r2.localhost
   * doesn't accept real bytes); the CLI / portal honour this flag
   * by skipping the upload step, and `/complete` honours it by
   * trusting the publisher's claimed digest as ground truth.
   */
  mock: boolean
}

interface ImageSequenceInitFrameResponse {
  filename: string
  /** Zero-based position in the encode order. The runner maps this
   *  back to the `source_filenames.json` manifest entry (index →
   *  digest) so recall can resolve the content-addressed key. */
  index: number
  method: 'PUT'
  url: string
  headers: Record<string, string>
  /** Content-addressed R2 key the presigned URL writes to —
   *  `videos/{dataset_id}/frames/sha256/{hex}.{ext}`. Shared across
   *  uploads, so the runner HEAD-skips keys already present. */
  key: string
}

interface ImageSequenceInitResponse {
  upload_id: string
  kind: 'data' | 'volume'
  target: 'r2'
  /** Per-frame presigned PUTs, one per entry in the request's
   *  `frames` array, in the same order the publisher supplied. */
  frames: ImageSequenceInitFrameResponse[]
  /** Presigned PUT for the source-filenames JSON blob the
   *  publisher's client builds from the original filenames + the
   *  per-frame indexes. The blob is fetched by the GHA runner
   *  alongside the frames; its hash is what gets carried through
   *  `source_digest` on the dispatch payload. */
  source_filenames: {
    method: 'PUT'
    url: string
    headers: Record<string, string>
    key: string
  }
  expires_at: string
  mock: boolean
}

/**
 * Phase 3pf image-sequence upload init. Validates the body's
 * `frames` array, checks the row's format / overlap guards, then
 * mints one presigned PUT per frame + one for the source-filenames
 * JSON blob. Persists a single `asset_uploads` row with
 * `frame_count = N` so /complete can branch its HEAD-all loop.
 *
 * The per-frame R2 keys are content-addressed —
 * `videos/{dataset_id}/frames/sha256/{hex}.{ext}` via
 * `buildContentAddressedFrameKey`, with `extension` derived from the
 * validated mime via `extForMime`. The asset_uploads row's
 * `target_ref` stores the per-upload `frames/` prefix purely as the
 * frames-upload recognition marker for /complete (the
 * `source_filenames.json` manifest lives alongside it); the frame
 * bytes themselves live in the shared content-addressed store, keyed
 * by each frame's digest from the manifest.
 *
 * Format constraint: image-sequence uploads only target video
 * datasets (`format = 'video/mp4'`). The runner's output is
 * always an HLS bundle regardless of source kind; a publisher
 * who wants to publish individual images uses the existing
 * single-file path.
 *
 * **A volume atlas** (`kind: 'volume'`, PNG only) is checked against
 * the volume instead (`planAtlasEncode`): the row must have a layout the
 * transcode can encode (a 4096×2048 frame), a `playback_fps` that
 * divides 30 with its frames per timestep, and a whole number of
 * timesteps, as many as the companion has when that is known. It holds
 * no lock and is not refused while the companion transcodes, since its
 * encode writes `volume_ref`, not `data_ref`. Its frames go to their own
 * content-addressed directory (`buildVolumeFrameKey`), out of the
 * companion's frame GC's reach.
 */
async function handleImageSequenceInit(
  context: Parameters<PagesFunction<CatalogEnv, 'id'>>[0],
  id: string,
  publisher: PublisherRow,
  existing: DatasetRow,
  body: Record<string, unknown>,
): Promise<Response> {
  const validated = validateImageSequenceInit(body)
  if (!validated.ok) {
    return new Response(JSON.stringify({ errors: validated.errors }), {
      status: 400,
      headers: { 'Content-Type': CONTENT_TYPE },
    })
  }
  const { kind, mime, extension, frames, totalSize, sourceFilenamesDigest } = validated.value
  if (kind === 'volume') {
    if (!hasVolumeColumns(existing)) {
      return new Response(JSON.stringify({ errors: [volumeMigrationMissing('volume_layout')] }), {
        status: 503,
        headers: { 'Content-Type': CONTENT_TYPE },
      })
    }
    const planned = await planAtlasForRow(context.env.CATALOG_DB!, existing, frames.length)
    if (!planned.ok) {
      return new Response(JSON.stringify({ errors: planned.problems }), {
        status: 400,
        headers: { 'Content-Type': CONTENT_TYPE },
      })
    }
  }

  // Image-sequence sources always encode to a video HLS bundle —
  // the dataset row's `format` therefore has to be `video/mp4`.
  // A publisher who wants to publish a single image uses the
  // single-file branch above; a publisher who wants to publish a
  // tour uses the manual `data_ref` field. The error envelope
  // mirrors `mime_format_mismatch` from the single-file path so
  // the client renders one code path for both shapes.
  //
  // Status is 400 here (mint-time "body rejected against current
  // state") and 409 at the matching check in /complete (apply-time
  // "dataset state changed between mint and complete"). The two
  // status codes are deliberately different — they describe
  // semantically different scenarios — but the `code` + `field`
  // are shared so a client that switches on `code` handles both
  // uniformly. Phase 3pf-review/E — Copilot discussion_r3263124301.
  if (kind === 'data' && existing.format !== 'video/mp4') {
    return new Response(
      JSON.stringify({
        errors: [
          {
            field: 'format',
            code: 'frames_require_video_format',
            message:
              `Image-sequence uploads target a video dataset (format=video/mp4), ` +
              `but dataset ${id} has format "${existing.format}". Change the dataset's ` +
              `format to video/mp4 before uploading frames.`,
          },
        ],
      }),
      { status: 400, headers: { 'Content-Type': CONTENT_TYPE } },
    )
  }

  // Same transcoding-overlap guard the MP4 path uses. A row
  // mid-transcode would otherwise consume a multi-GB frame batch
  // before /complete refuses it. Not for an atlas, whose transcode
  // writes the volume's columns and leaves the lock alone.
  if (kind === 'data' && existing.transcoding) {
    return jsonError(
      409,
      'transcoding_in_progress',
      `Dataset ${id} is already transcoding ` +
        (existing.active_transcode_upload_id
          ? `upload ${existing.active_transcode_upload_id}`
          : `(no active upload binding — corrupted state, contact an operator)`) +
        `. Wait for the workflow to finish (the "Transcoding…" badge on the detail ` +
        `page will clear when it does) before starting a new upload.`,
    )
  }

  const uploadId = newUlid()
  const now = new Date().toISOString()
  const mock = context.env.MOCK_R2 === 'true'

  // Mock-mode loopback refusal (defense in depth) — same as the
  // single-file branch.
  if (mock) {
    const url = new URL(context.request.url)
    if (!isLoopbackHost(url.hostname)) {
      return jsonError(
        500,
        'mock_r2_unsafe',
        `MOCK_R2=true refuses to honor a non-loopback hostname (got "${url.hostname}").`,
      )
    }
  }

  let frameMints: ImageSequenceInitFrameResponse[]
  let sourceFilenamesMint: ImageSequenceInitResponse['source_filenames']
  try {
    // Per-frame mints — bounded-concurrency via `runBoundedPool`
    // rather than `Promise.all`. Each `presignPut` is a SigV4
    // HMAC computation; at the 10 000-frame cap, 10 001
    // concurrent presigns would burst the Workers CPU-time
    // budget on a single invocation. 16 parallel workers keeps
    // the SigV4 burst bounded while still being faster than
    // strict sequential. Phase 3pf-review/G — Copilot
    // discussion_r3263466400. Mock-mode `presignPut` is just
    // string construction so the budget concern doesn't apply
    // there, but the same code path works.
    const framePresignJobs = frames.map((f, index) => async () => {
      // Content-addressed: each frame's key is derived from its own
      // SHA-256, shared across every upload of this dataset
      // (`docs/INCREMENTAL_FRAME_UPLOAD_PLAN.md`). A scheduled
      // re-publish therefore reuses unchanged frames — the runner
      // HEAD-skips keys already in R2 and PUTs only the delta — instead
      // of re-uploading the whole window to a fresh per-upload prefix.
      const key = kind === 'volume'
        ? buildVolumeFrameKey(id, f.digest, extension)
        : buildContentAddressedFrameKey(id, f.digest, extension)
      const presigned = await presignPut(context.env, key, {
        contentType: mime,
        // Video-tier TTL covers multi-GB sequence uploads on a
        // residential uplink; the typical 240-frame 4K PNG batch
        // is ~7 GB but the publisher hashes + PUTs frames serially
        // (bounded concurrency), so the practical upload time
        // tracks the MP4 path.
        ttlSeconds: R2_PUT_TTL_VIDEO_SECONDS,
      })
      return { presigned, frame: f, index }
    })
    const framePresigns = await runBoundedPool(framePresignJobs, FRAME_OPERATION_CONCURRENCY)
    frameMints = framePresigns.map(({ presigned, frame, index }) => ({
      filename: frame.filename,
      index,
      method: presigned.method,
      url: presigned.url,
      headers: presigned.headers,
      key: presigned.key,
    }))
    // Source-filenames blob — same video-tier TTL as the frames.
    // The GHA runner PUTs this manifest *after* uploading every frame,
    // so on a multi-GB cold upload (a first content-addressed run can
    // push the whole window, ~18 min) the default short TTL would have
    // already expired, 403-ing the manifest PUT with `ExpiredRequest`.
    // The manifest is part of the same long upload, so its URL must
    // live as long as the frame URLs.
    const fnKey = buildFrameSourceFilenamesKey(id, uploadId)
    const fnPresigned = await presignPut(context.env, fnKey, {
      contentType: 'application/json',
      ttlSeconds: R2_PUT_TTL_VIDEO_SECONDS,
    })
    sourceFilenamesMint = {
      method: fnPresigned.method,
      url: fnPresigned.url,
      headers: fnPresigned.headers,
      key: fnPresigned.key,
    }
  } catch (err) {
    if (isConfigurationError(err)) {
      return jsonError(503, 'r2_unconfigured', safeErrorReason(err, 'R2 binding is not configured.'))
    }
    return jsonError(502, 'r2_upstream_error', safeErrorReason(err, 'R2 returned an error.'))
  }

  // Single asset_uploads row covers the whole sequence. The
  // claimed_digest column carries the SHA-256 of the canonical
  // source-filenames JSON (computed client-side from the per-frame
  // digest list); the GHA runner re-verifies that digest before
  // running ffmpeg, so a tampered manifest fails the workflow
  // rather than the publisher API.
  //
  // **Digest trust model.** The publisher's client computes
  // `sourceFilenamesDigest` BEFORE PUTing the actual blob — there is
  // no enforcement here that the bytes which subsequently land at
  // the source-filenames presigned URL hash to the declared value.
  // A buggy or hostile client could PUT bytes that don't match;
  // `verifySourceFilenamesBlob` in `cli/transcode-from-dispatch.ts`
  // catches the mismatch by re-hashing the blob inside the GHA
  // runner before encoding (same bargain the MP4 path makes with
  // the source MP4's claimed digest). This is intentional — the
  // alternative (Worker-side re-hash) wouldn't help because the
  // PUT goes directly to R2 and the Worker never sees the bytes
  // anyway. The indirection (publisher hashes JSON → PUTs JSON →
  // runner re-hashes JSON) is what makes the trust boundary work.
  //
  // We trust the parent body's claimed total `size` was already
  // cross-checked against the sum of `frames[*].size` by the
  // validator, so `declared_size` is the validated `totalSize`.
  //
  // `target_ref` holds the prefix (with trailing slash) so a
  // future inspection of the row points at the directory the
  // frames live under. /complete reconstructs the per-frame keys
  // from `dataset_id + upload_id + frame_count + extension`.
  const targetRef = `r2:${buildFrameSequencePrefix(id, uploadId)}`
  await insertAssetUpload(context.env.CATALOG_DB!, {
    id: uploadId,
    dataset_id: id,
    publisher_id: publisher.id,
    kind,
    target: 'r2',
    target_ref: targetRef,
    mime,
    declared_size: totalSize,
    claimed_digest: sourceFilenamesDigest,
    created_at: now,
    frame_count: frames.length,
  })

  const response: ImageSequenceInitResponse = {
    upload_id: uploadId,
    kind,
    target: 'r2',
    frames: frameMints,
    source_filenames: sourceFilenamesMint,
    // `validateImageSequenceInit` rejects empty `frames` arrays
    // before we reach here, so the frame-tier video TTL applies
    // unconditionally — every presigned PUT in the response uses
    // the same expiry.
    expires_at: new Date(Date.now() + R2_PUT_TTL_VIDEO_SECONDS * 1000).toISOString(),
    mock,
  }

  return new Response(JSON.stringify(response), {
    status: 201,
    headers: {
      'Content-Type': CONTENT_TYPE,
      'Cache-Control': 'private, no-store',
      Location: `/api/v1/publish/datasets/${id}/asset/${uploadId}`,
    },
  })
}

/** Re-export for symmetry with the rest of the routes — keeps import sites tidy. */
export const TTLS = {
  R2_PUT_TTL_SECONDS,
  R2_PUT_TTL_VIDEO_SECONDS,
  STREAM_DIRECT_UPLOAD_TTL_SECONDS,
}

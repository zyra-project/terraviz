#!/usr/bin/env -S npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * `transcode-from-dispatch` — invoked by the `transcode-hls` GitHub
 * Actions workflow when the publisher portal fires a
 * `repository_dispatch` after a video upload lands in R2.
 *
 * Per-invocation pipeline:
 *
 *   1. Read `--dataset-id`, `--source-key`, `--source-digest` from
 *      argv (the workflow forwards them from the dispatch's
 *      `client_payload`).
 *   2. Pull the source MP4 from R2 via the S3-compatible API into a
 *      per-run workdir. The publisher's portal upload already
 *      landed at `uploads/{dataset_id}/{upload_id}/source.mp4`;
 *      we read it back here.
 *   3. Re-verify the source digest. Mismatch → fail fast; the
 *      caller's claim was wrong or the R2 object was tampered.
 *   4. `encodeHls` against the 4K + 1080p + 720p 2:1 spherical
 *      ladder shared with `migrate-r2-hls`. Same renditions, same
 *      CRF, same 6-second segments.
 *   5. `uploadHlsBundle` to a per-upload prefix
 *      `videos/{datasetId}/{uploadId}/`. The master.m3u8 lands
 *      at `videos/{datasetId}/{uploadId}/master.m3u8`. Scoping
 *      by upload_id keeps a re-upload to an already-published
 *      row from overwriting the bundle the public manifest is
 *      mid-playback against.
 *   6. POST the publisher API's `transcode-complete` endpoint
 *      with `{ upload_id, source_digest }` using the Cloudflare
 *      Access service-token headers. The handler constructs
 *      `data_ref` server-side from the route id + upload_id,
 *      flips it, and clears `transcoding`.
 *   7. Clean up the workdir on success. Failed runs keep it for
 *      post-mortem unless `--cleanup-on-failure` is set.
 *
 * Environment variables (all required unless noted):
 *
 *   TERRAVIZ_SERVER             — base URL of the Pages deploy
 *                                  (e.g. `https://terraviz.app`).
 *   CF_ACCESS_CLIENT_ID         — Access service-token id.
 *   CF_ACCESS_CLIENT_SECRET     — Access service-token secret.
 *                                  Together the two carry a
 *                                  `role=service` publisher
 *                                  identity through the API.
 *   R2_S3_ENDPOINT              — R2 S3-compatible endpoint.
 *   R2_ACCESS_KEY_ID            — R2 S3 access key id.
 *   R2_SECRET_ACCESS_KEY        — R2 S3 secret access key.
 *   CATALOG_R2_BUCKET           — optional; defaults to
 *                                  `terraviz-assets`.
 *
 * Flags:
 *
 *   --dataset-id=<ULID>         Required. The dataset to encode for.
 *   --source-key=<r2-key>       Required. Source MP4 key in R2.
 *                                Validated to start with
 *                                `uploads/` so the runner refuses
 *                                to encode against arbitrary keys.
 *   --source-digest=<sha256:..> Required. Verified against the
 *                                downloaded bytes before encoding.
 *   --workdir=<path>            Optional. Per-run workdir parent.
 *                                Defaults to
 *                                `/tmp/terraviz-transcode/{id}`.
 *   --cleanup-on-failure        Optional. Remove the workdir even
 *                                on failure.
 *   --ffmpeg-bin=<path>         Optional. ffmpeg binary override.
 *   --target=volume             Optional, with --source-kind=frames and
 *                                --frame-extension=png: the frames are a
 *                                volume atlas (`docs/VOLUMETRIC_PHASE4_PLAN.md`
 *                                §As built (4b-2)). The encode is planned
 *                                from the row's `volume_layout` and
 *                                `playback_fps` (`planAtlasEncode`): one
 *                                rung at the layout's frame, CRF 12, input
 *                                rate `playback_fps × framesPerStep`, a
 *                                keyframe on frame 0 of every timestep
 *                                when a timestep spans several frames.
 *                                Every frame must be an 8-bit grayscale
 *                                PNG of exactly that frame; the encode is
 *                                probed for its keyframes and length, and
 *                                decoded back against the PNGs, before
 *                                upload; and `transcode-complete` is told
 *                                the codec and what was encoded, and
 *                                writes `volume_ref`, not `data_ref`.
 *
 * Exit codes:
 *
 *   0 — success
 *   1 — argument / env validation error
 *   2 — source download / digest mismatch
 *   3 — encode failure (`encodeHls` threw)
 *   4 — upload failure (`uploadHlsBundle` threw)
 *   5 — transcode-complete PATCH failure (publisher API non-2xx)
 *   6 — frame-sequence fetch, digest or (atlas) frame-format failure
 *   7 — the dataset does not take this atlas (no layout, a frame the
 *       transcode does not encode, a rate or frame count that does not
 *       fit), read from the row before anything is downloaded
 *   8 — the row's volume settings could not be read (network, a non-2xx
 *       answer, a body without a dataset)
 *
 * The exit code maps onto the workflow's job status so an operator
 * skimming the GitHub Actions UI sees which stage broke without
 * digging into the run log.
 */

import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { open, readFile } from 'node:fs/promises'
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { Readable } from 'node:stream'
import { AwsClient } from 'aws4fetch'
import {
  DATA_ENCODED_RENDITIONS,
  DEFAULT_RENDITIONS,
  encodeHls,
  OUTPUT_FRAME_RATE,
  segmentSecondsFor,
  volumeAtlasRendition,
} from './lib/ffmpeg-hls'
import { RENDER_ENCODING_DATA_LUMA } from '../src/types/color-scale'
import { MAX_IMAGE_SEQUENCE_FRAMES } from '../src/types/image-sequence-constants'
import {
  deleteR2Object,
  getR2ObjectText,
  listR2KeysPaginated,
  r2ObjectExists,
  uploadHlsBundle,
  uploadR2Object,
  loadR2ConfigFromEnv,
  type R2UploadConfig,
} from './lib/r2-upload'
import { isoDurationToSeconds } from './lib/r2-frames'
import {
  buildMasterPlaylist,
  DATA_ENCODED_RENDITION_DESCRIPTORS,
  DEFAULT_RENDITION_DESCRIPTORS,
  gridOffset,
  segmentKey,
  type FrameEntry,
  type SegmentManifest,
} from './lib/hls-incremental'
import { runIncremental, type IncrementalDeps } from './lib/hls-incremental-runner'
import { frameContentKey, volumeFrameKey } from './lib/frame-store'
import {
  atlasEncodedAs,
  planAtlasEncode,
  VOLUME_ATLAS_EXTENSION,
  type AtlasEncodePlan,
} from '../src/types/volume-atlas'

const R2_REGION = 'auto'

/** Source-shape discriminator carried in the dispatch payload's
 *  `kind` field. The runner's pre-encode logic differs (single
 *  GET vs. N parallel GETs); the encode + upload + callback
 *  stages are identical. */
export type SourceKind = 'video' | 'frames'

export type Args =
  | {
      sourceKind: 'video'
      datasetId: string
      uploadId: string
      sourceKey: string
      sourceDigest: string
      workdir: string
      cleanupOnFailure: boolean
      ffmpegBin: string | null
    }
  | {
      sourceKind: 'frames'
      datasetId: string
      uploadId: string
      frameCount: number
      frameExtension: string
      sourceDigest: string
      workdir: string
      cleanupOnFailure: boolean
      ffmpegBin: string | null
      /** The frames are a volume atlas (`--target=volume`). */
      volume: boolean
    }

const FRAME_EXTENSION_ALLOWLIST = new Set(['png', 'jpg', 'webp'])

/** A rejected argument as an error message shows it: quoted and
 *  escaped, so a newline in a dispatch payload value cannot start a
 *  `::name::` workflow command in the runner's log. The runner also reads
 *  the legacy `##[name]` syntax *anywhere* in a line, quotes included, so
 *  every `##[` is broken as `cli/import-events.ts`'s `forLog` does. */
export function shown(value: string | null): string {
  return value === null ? '(missing)' : JSON.stringify(value).replace(/##\[/g, '##\\[')
}

export function parseArgs(argv: readonly string[]): Args | { error: string } {
  const get = (name: string): string | null => {
    const prefix = `--${name}=`
    const match = argv.find(a => a.startsWith(prefix))
    return match ? match.slice(prefix.length) : null
  }
  const has = (name: string): boolean => argv.includes(`--${name}`)

  const datasetId = get('dataset-id')
  if (!datasetId || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(datasetId)) {
    return { error: `--dataset-id must be a ULID (26 base32 chars); got ${shown(datasetId)}` }
  }
  const uploadId = get('upload-id')
  if (!uploadId || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(uploadId)) {
    return { error: `--upload-id must be a ULID (26 base32 chars); got ${shown(uploadId)}` }
  }
  const sourceDigest = get('source-digest')
  if (!sourceDigest || !/^sha256:[0-9a-f]{64}$/.test(sourceDigest)) {
    return {
      error: `--source-digest must be sha256:<64-hex>; got ${shown(sourceDigest)}`,
    }
  }
  const workdir = get('workdir') ?? `/tmp/terraviz-transcode/${datasetId}-${uploadId}`
  const cleanupOnFailure = has('cleanup-on-failure')
  const ffmpegBin = get('ffmpeg-bin')

  // Phase 3pf: a `--source-kind` flag selects between the
  // legacy MP4 source path (default) and the image-sequence
  // path. Default is `'video'` so the existing GHA workflow
  // keeps working unchanged for MP4 dispatches.
  const sourceKindRaw = get('source-kind') ?? 'video'
  if (sourceKindRaw !== 'video' && sourceKindRaw !== 'frames') {
    return {
      error: `--source-kind must be 'video' or 'frames'; got ${shown(sourceKindRaw)}`,
    }
  }
  const sourceKind = sourceKindRaw as SourceKind

  // `--target=volume` makes a frame sequence a volume atlas; `data`,
  // the default, is the dataset's own frames.
  const target = get('target') ?? 'data'
  if (target !== 'data' && target !== 'volume') {
    return { error: `--target must be 'data' or 'volume'; got ${shown(target)}` }
  }
  if (target === 'volume' && sourceKind !== 'frames') {
    return { error: `--target=volume needs --source-kind=frames; got ${shown(sourceKind)}` }
  }

  if (sourceKind === 'video') {
    const sourceKey = get('source-key')
    // Match the full shape and pin the embedded ids to the route
    // arguments. The prior prefix/suffix-only check accepted
    // arbitrary middle segments (e.g. the obsolete one-level
    // `uploads/{dataset_id}/source.mp4`) and didn't notice when
    // a misrouted dispatch carried a key for a different dataset
    // or upload. PR #112 Copilot 3pd-followup.
    const expectedSourceKey = `uploads/${datasetId}/${uploadId}/source.mp4`
    if (!sourceKey || sourceKey !== expectedSourceKey) {
      return {
        error: `--source-key must equal ${expectedSourceKey}; got ${shown(sourceKey)}`,
      }
    }
    return {
      sourceKind: 'video',
      datasetId,
      uploadId,
      sourceKey,
      sourceDigest,
      workdir,
      cleanupOnFailure,
      ffmpegBin,
    }
  }

  // sourceKind === 'frames'
  const frameCountRaw = get('frame-count')
  const frameCount = frameCountRaw !== null ? Number(frameCountRaw) : NaN
  if (
    !Number.isInteger(frameCount) ||
    frameCount <= 0 ||
    frameCount > MAX_IMAGE_SEQUENCE_FRAMES
  ) {
    return {
      error: `--frame-count must be a positive integer ≤ ${MAX_IMAGE_SEQUENCE_FRAMES}; got ${shown(frameCountRaw)}`,
    }
  }
  const frameExtension = get('frame-extension')
  if (!frameExtension || !FRAME_EXTENSION_ALLOWLIST.has(frameExtension)) {
    return {
      error: `--frame-extension must be one of ${[...FRAME_EXTENSION_ALLOWLIST].join(', ')}; got ${shown(frameExtension)}`,
    }
  }
  if (target === 'volume' && frameExtension !== VOLUME_ATLAS_EXTENSION) {
    return { error: `--target=volume needs --frame-extension=${VOLUME_ATLAS_EXTENSION}; got ${shown(frameExtension)}` }
  }
  return {
    sourceKind: 'frames',
    datasetId,
    uploadId,
    frameCount,
    frameExtension,
    sourceDigest,
    workdir,
    cleanupOnFailure,
    ffmpegBin,
    volume: target === 'volume',
  }
}

interface ServerEnv {
  server: string
  accessClientId: string
  accessClientSecret: string
}

/**
 * Read the runner's server URL + Access service token from the
 * environment.
 *
 * Every value is trimmed before it is checked, so a secret that
 * arrived with a trailing newline — the usual outcome of a
 * GitHub Actions secret pasted with a line break, or of
 * `CF_ACCESS_CLIENT_SECRET=$(cat token.txt)` — is normalised
 * rather than sent. An untrimmed token reaches the downstream
 * node as a value its Access comparison rejects, and the failure
 * surfaces as an opaque 403 rather than as the configuration
 * error it actually is. Trimming first also means a
 * whitespace-only secret is reported as missing, which is the
 * message an operator can act on.
 */
export function loadServerEnv(env: NodeJS.ProcessEnv = process.env): ServerEnv | { error: string } {
  const server = env.TERRAVIZ_SERVER?.trim()
  const accessClientId = env.CF_ACCESS_CLIENT_ID?.trim()
  const accessClientSecret = env.CF_ACCESS_CLIENT_SECRET?.trim()

  const missing: string[] = []
  if (!server) missing.push('TERRAVIZ_SERVER')
  if (!accessClientId) missing.push('CF_ACCESS_CLIENT_ID')
  if (!accessClientSecret) missing.push('CF_ACCESS_CLIENT_SECRET')
  if (missing.length) {
    return { error: `Missing env vars: ${missing.join(', ')}` }
  }
  return {
    server: server!.replace(/\/$/, ''),
    accessClientId: accessClientId!,
    accessClientSecret: accessClientSecret!,
  }
}

/** One entry in the source-filenames JSON manifest. Mirrors the
 *  shape the publisher's client builds in `asset-uploader.ts`'s
 *  `runFrameSequence` — `{index, filename, digest}` for each
 *  frame. */
interface SourceFilenameEntry {
  index: number
  filename: string
  digest: string
}

/**
 * Fetch the canonical source-filenames JSON blob, recompute its
 * SHA-256, compare against the dispatch payload's `source_digest`,
 * and return the parsed manifest so the per-frame downloader can
 * verify each frame against its declared digest.
 *
 * The two-step verification (blob hash + per-frame hash) is what
 * makes the trust chain real: the blob hash proves the manifest
 * itself wasn't tampered with after the publisher signed off; the
 * per-frame check proves the bytes R2 hands us match the
 * publisher's hash of the bytes they PUT. Without the per-frame
 * step, the in-browser SHA-256 work the publisher did during
 * upload would be wasted (the runner has nothing to verify
 * against). Phase 3pf-review/D — Copilot
 * discussion_r3263124234.
 */
async function verifySourceFilenamesBlob(
  config: R2UploadConfig,
  args: { datasetId: string; uploadId: string; sourceDigest: string; workdir: string },
): Promise<SourceFilenameEntry[]> {
  const key = `uploads/${args.datasetId}/${args.uploadId}/source_filenames.json`
  const destPath = join(args.workdir, 'source_filenames.json')
  const result = await downloadFromR2(config, key, destPath)
  if (result.digest !== args.sourceDigest) {
    throw new Error(
      `source-filenames digest mismatch. expected=${args.sourceDigest} actual=${result.digest}`,
    )
  }
  const text = await readFile(destPath, 'utf-8')
  const parsed = JSON.parse(text) as unknown
  if (!Array.isArray(parsed)) {
    throw new Error('source-filenames JSON is not an array')
  }
  return parsed.map((entry, i) => {
    if (
      !entry ||
      typeof entry !== 'object' ||
      typeof (entry as Record<string, unknown>).index !== 'number' ||
      typeof (entry as Record<string, unknown>).filename !== 'string' ||
      typeof (entry as Record<string, unknown>).digest !== 'string' ||
      !/^sha256:[0-9a-f]{64}$/.test((entry as Record<string, unknown>).digest as string)
    ) {
      throw new Error(`source-filenames[${i}] is malformed: ${String(JSON.stringify(entry)).replace(/##\[/g, '##\\[')}`)
    }
    // The blob is canonical encode order — each entry's `index`
    // field must be a non-negative integer that matches its
    // array position. Validating here makes the positional
    // lookup in `downloadFrames` trustworthy: if `index === i`
    // for every entry, then `manifest[i]` is guaranteed to be
    // the entry for frame `i` and every index is unique. Without
    // this check, a manifest with shuffled entries (or duplicate
    // / missing indexes) would verify each frame's digest
    // against the wrong declared hash.
    const entryIndex = (entry as Record<string, unknown>).index as number
    if (!Number.isInteger(entryIndex) || entryIndex !== i) {
      throw new Error(
        `source-filenames[${i}].index=${entryIndex} does not match array position`,
      )
    }
    return entry as SourceFilenameEntry
  })
}

/**
 * Image-sequence source fetch. Downloads all N frames in parallel
 * (with a bounded concurrency so the runner's outbound socket
 * count stays reasonable on a 10 000-frame upper-bound), writing
 * each to `frames/{NNNNN}.{ext}` under the workdir.
 *
 * Each downloaded frame is re-hashed via the streaming SHA-256
 * inside `downloadFromR2` and the result compared against the
 * declared digest from the canonical source-filenames manifest
 * (which the runner has already verified via
 * `verifySourceFilenamesBlob`). Mismatch on any frame fails the
 * whole encode — the GHA workflow exits with code 6 and the
 * dataset row stays `transcoding=1` for operator review.
 *
 * Bounded-concurrency upper-bound is 16 — sufficient to keep the
 * R2 endpoint warm without consuming the runner's file-descriptor
 * budget at the cap. The MP4 path's single GET is the obvious
 * baseline; image sequences only need parallelism because there
 * are many objects, not because any single one is large.
 */
async function downloadFrames(
  config: R2UploadConfig,
  framesDir: string,
  args: { datasetId: string; uploadId: string; frameCount: number; frameExtension: string },
  manifest: SourceFilenameEntry[],
  keyFor: (datasetId: string, digest: string, ext: string) => string = frameContentKey,
): Promise<void> {
  if (manifest.length !== args.frameCount) {
    throw new Error(
      `source-filenames manifest length ${manifest.length} does not match dispatch frame_count ${args.frameCount}`,
    )
  }
  const CONCURRENCY = 16
  let cursor = 0
  let firstError: Error | null = null

  async function worker(): Promise<void> {
    while (firstError === null) {
      const i = cursor++
      if (i >= args.frameCount) return
      const padded = String(i).padStart(5, '0')
      // `verifySourceFilenamesBlob` enforces `entry.index === i` for
      // every entry, so positional lookup is the entry for frame `i`.
      const entry = manifest[i]
      // Content-addressed source: resolve each frame to its shared
      // `videos/{ds}/frames/sha256/{hex}.{ext}` key from the manifest
      // digest, not a per-upload index key
      // (`docs/INCREMENTAL_FRAME_UPLOAD_PLAN.md`).
      const key = keyFor(args.datasetId, entry.digest, args.frameExtension)
      const destPath = join(framesDir, `${padded}.${args.frameExtension}`)
      try {
        // Re-assert the index↔position invariant so a future refactor
        // that loosens the verify step can't silently desync the
        // digest check from the frame being downloaded.
        if (entry.index !== i) {
          throw new Error(
            `manifest entry index ${entry.index} does not match frame position ${i}`,
          )
        }
        const result = await downloadFromR2(config, key, destPath)
        // The key is content-addressed, so a digest mismatch here means
        // R2 served the wrong bytes for this hash (corruption) — fail
        // the encode loudly rather than build a bad bundle.
        if (result.digest !== entry.digest) {
          throw new Error(
            `digest mismatch (expected=${entry.digest} actual=${result.digest})`,
          )
        }
      } catch (err) {
        const wrapped = err instanceof Error ? err : new Error(String(err))
        // First-failure-wins so subsequent workers exit promptly.
        // The wrapped message embeds the offending key so the
        // operator's GHA log points directly at which frame
        // failed rather than a generic "R2 GET returned 404".
        if (firstError === null) {
          firstError = new Error(`Frame fetch failed at ${key}: ${wrapped.message}`)
        }
        return
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()))
  if (firstError) throw firstError
}

async function downloadFromR2(
  config: R2UploadConfig,
  key: string,
  destPath: string,
): Promise<{ digest: string; bytes: number }> {
  const client = new AwsClient({
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    service: 's3',
    region: R2_REGION,
  })
  const encodedKey = key.split('/').map(s => encodeURIComponent(s)).join('/')
  const url = `${config.endpoint}/${encodeURIComponent(config.bucket)}/${encodedKey}`

  const res = await client.fetch(url, { method: 'GET' })
  if (!res.ok || !res.body) {
    throw new Error(`R2 GET ${key} returned ${res.status}: ${await res.text().catch(() => '')}`)
  }

  const hash = createHash('sha256')
  const sink = createWriteStream(destPath)
  let bytes = 0
  const reader = res.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      hash.update(value)
      bytes += value.length
      if (!sink.write(value)) {
        await new Promise<void>(resolve => sink.once('drain', () => resolve()))
      }
    }
  } finally {
    sink.end()
    await new Promise<void>(resolve => sink.once('close', () => resolve()))
  }
  return { digest: `sha256:${hash.digest('hex')}`, bytes }
}

/**
 * Detect Cloudflare's WAF managed-challenge interstitial in a
 * response we got back from `transcode-complete`. Access service
 * tokens bypass Cloudflare Access but NOT Bot Fight Mode / WAF
 * managed rules — when the WAF challenges a runner request, the
 * response is a `Just a moment...` HTML page with a `_cf_chl_opt`
 * JS blob, served at the edge before the request ever reaches the
 * publisher Worker. Without this detection the failure dumps ~30
 * KB of obfuscated challenge HTML into the GHA log; with it the
 * operator sees a one-line pointer at the SELF_HOSTING WAF rule.
 */
export function isCloudflareChallenge(contentType: string | null, body: string): boolean {
  if (!contentType || !contentType.toLowerCase().includes('text/html')) return false
  // Both markers appear in every Cloudflare challenge variant
  // (managed / interactive / JS). The publisher API only ever
  // returns application/json, so any HTML body carrying either
  // marker is definitionally an edge intercept.
  return body.includes('_cf_chl_opt') || body.includes('challenge-platform')
}

export async function postTranscodeComplete(
  server: ServerEnv,
  datasetId: string,
  uploadId: string,
  sourceDigest: string,
  /** More of the body: an atlas's `codec` and `encoded`. */
  extra: Record<string, unknown> = {},
): Promise<void> {
  const url = `${server.server}/api/v1/publish/datasets/${datasetId}/transcode-complete`
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'CF-Access-Client-Id': server.accessClientId,
      'CF-Access-Client-Secret': server.accessClientSecret,
    },
    // The server constructs data_ref itself from the route id +
    // upload_id. We just identify which upload this transcode
    // finalises; the path convention is fixed
    // (`r2:videos/{datasetId}/{uploadId}/master.m3u8`) so neither
    // side has to negotiate it.
    body: JSON.stringify({ ...extra, upload_id: uploadId, source_digest: sourceDigest }),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    if (isCloudflareChallenge(res.headers.get('content-type'), body)) {
      let zone = 'unknown'
      try {
        zone = new URL(url).hostname
      } catch {
        /* keep the fallback */
      }
      throw new Error(
        `transcode-complete blocked by Cloudflare's WAF managed challenge ` +
          `(status ${res.status}, zone ${zone}). Access service tokens bypass ` +
          `Access but not Bot Fight Mode / WAF managed rules, so the request ` +
          `never reached the publisher Worker. Fix: add a WAF Skip custom rule ` +
          `for /api/v1/publish/* requests carrying the cf-access-client-id ` +
          `header — see docs/SELF_HOSTING.md Phase 13.2 "WAF skip rule for the ` +
          `transcode-complete callback" for the exact rule.`,
      )
    }
    throw new Error(`transcode-complete returned ${res.status}: ${body}`)
  }

  // 2xx is necessary but not sufficient. A Pages deploy that
  // doesn't have the /transcode-complete route handler returns
  // the SPA's index.html with status 200 for any unmatched API
  // path — exactly what the CLI was trusting as success. Verify
  // the response is JSON with the row payload the route is
  // supposed to return; if it's HTML (or anything other shape),
  // the workflow is talking to the wrong deploy. PR #112
  // followup — caught after a smoke-test "transcoding cleared"
  // log lied because the workflow was hitting a main-branch
  // deploy that predated this PR's route handler.
  const contentType = res.headers.get('content-type') ?? ''
  const body = await res.text().catch(() => '')
  if (!contentType.toLowerCase().includes('application/json')) {
    let zone = 'unknown'
    try {
      zone = new URL(url).hostname
    } catch {
      /* keep the fallback */
    }
    const snippet = body.slice(0, 200).replace(/\s+/g, ' ').trim()
    throw new Error(
      `transcode-complete returned a 2xx response with non-JSON content-type ` +
        `"${contentType}" from ${zone}. The route handler did not run — most ` +
        `likely the Pages deploy at this hostname does not have the ` +
        `/transcode-complete function file yet (the deploy is on a branch ` +
        `that predates the publisher transcode pipeline). Check that ` +
        `TERRAVIZ_SERVER points at a deploy that includes the publisher API ` +
        `routes. Body preview: ${snippet}`,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch (err) {
    throw new Error(
      `transcode-complete returned 2xx with Content-Type ${contentType} but ` +
        `the body is not parseable JSON: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  // The success response always carries a `dataset` field (either
  // the freshly-cleared row or, on idempotent retry, the
  // already-cleared row). Either shape proves the route ran.
  // `typeof null === 'object'` in JS so the null case needs an
  // explicit guard.
  const dataset =
    typeof parsed === 'object' && parsed !== null
      ? (parsed as { dataset?: unknown }).dataset
      : undefined
  if (typeof dataset !== 'object' || dataset === null) {
    throw new Error(
      `transcode-complete returned 2xx JSON but the body shape doesn't match ` +
        `the route's contract (expected { dataset: {...}, ... }). The deploy ` +
        `may be serving a different route handler. Body: ${body.slice(0, 200)}`,
    )
  }
}

/**
 * Report a FAILED transcode so the dataset row's `transcoding` lock is
 * released — it would otherwise stick forever, blocking re-uploads and
 * showing a perpetual in-progress state. Called from the transcode-hls
 * workflow's failure/cancellation step, which covers the job timeout
 * that SIGKILLs the main runner before it can post `transcode-complete`.
 * Best-effort, but surfaces real problems (auth, wrong deploy) the same
 * way `postTranscodeComplete` does so the operator sees a stuck row.
 */
export async function postTranscodeFailed(
  server: ServerEnv,
  datasetId: string,
  uploadId: string,
  errorSummary: string,
  claimedAt: string | null = null,
): Promise<void> {
  const url = `${server.server}/api/v1/publish/datasets/${datasetId}/transcode-failed`
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'CF-Access-Client-Id': server.accessClientId,
      'CF-Access-Client-Secret': server.accessClientSecret,
    },
    body: JSON.stringify({
      upload_id: uploadId,
      error_summary: errorSummary,
      ...(claimedAt ? { claimed_at: claimedAt } : {}),
    }),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    if (isCloudflareChallenge(res.headers.get('content-type'), body)) {
      throw new Error(
        `transcode-failed blocked by Cloudflare's WAF managed challenge (status ${res.status}). ` +
          `Access service tokens bypass Access but not Bot Fight Mode / WAF managed rules — see ` +
          `docs/SELF_HOSTING.md Phase 13.2 for the WAF skip rule.`,
      )
    }
    throw new Error(`transcode-failed returned ${res.status}: ${body}`)
  }
  // Same wrong-deploy guard as transcode-complete: an SPA index.html
  // served with 200 for an unmatched API path would otherwise read as
  // a successful lock release.
  const contentType = res.headers.get('content-type') ?? ''
  if (!contentType.toLowerCase().includes('application/json')) {
    const snippet = (await res.text().catch(() => '')).slice(0, 200).replace(/\s+/g, ' ').trim()
    throw new Error(
      `transcode-failed returned 2xx with non-JSON content-type "${contentType}" — the route ` +
        `handler did not run (deploy predates /transcode-failed?). Body preview: ${snippet}`,
    )
  }
}

/** The dataset's time-coverage grid, the basis for absolute-grid
 *  chunking (`docs/INCREMENTAL_HLS_PLAN.md` §1). */
interface DatasetGrid {
  startTime: string
  period: string
  startTimeMs: number
  periodMs: number
}

/**
 * Fetch the dataset row's `start_time` + `period` for incremental
 * chunking. The runner already holds the CF-Access service token, so
 * this GET works for draft rows too; the metadata sidecar PATCHed
 * these fields earlier in the same workflow run, so the row is
 * current.
 *
 * Returns null — selecting the full-encode fallback — when the row is
 * missing, lacks a start_time/period, or carries an unparseable
 * timestamp/duration. Incremental is best-effort: any gap in the grid
 * inputs degrades gracefully.
 */
async function fetchRenderSettings(
  server: ServerEnv,
  datasetId: string,
): Promise<{ dataEncoded: boolean; playbackFps: number | null }> {
  const url = `${server.server}/api/v1/publish/datasets/${datasetId}`
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'CF-Access-Client-Id': server.accessClientId,
        'CF-Access-Client-Secret': server.accessClientSecret,
      },
    })
    if (!res.ok) {
      console.error(`[transcode] render settings fetch returned ${res.status} — encoding as a picture at the default rate`)
      return { dataEncoded: false, playbackFps: null }
    }
    const parsed = (await res.json()) as {
      dataset?: { render_encoding?: unknown; playback_fps?: unknown }
    }
    const fps = parsed?.dataset?.playback_fps
    return {
      dataEncoded: parsed?.dataset?.render_encoding === RENDER_ENCODING_DATA_LUMA,
      // Refuse anything that isn't a usable rate rather than letting a
      // 0 or a negative through to ffmpeg, where it would either fail
      // obscurely or produce a bundle nobody can seek.
      playbackFps: typeof fps === 'number' && Number.isFinite(fps) && fps > 0 ? fps : null,
    }
  } catch (err) {
    console.error(
      `[transcode] render settings fetch failed — encoding as a picture at the default rate: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    )
    return { dataEncoded: false, playbackFps: null }
  }
}

async function fetchDatasetGrid(
  server: ServerEnv,
  datasetId: string,
): Promise<DatasetGrid | null> {
  const url = `${server.server}/api/v1/publish/datasets/${datasetId}`
  let res: Response
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'CF-Access-Client-Id': server.accessClientId,
        'CF-Access-Client-Secret': server.accessClientSecret,
      },
    })
  } catch (err) {
    console.error(
      `[transcode] dataset grid fetch failed (network) — full encode: ${err instanceof Error ? err.message : String(err)}`,
    )
    return null
  }
  if (!res.ok) {
    console.error(`[transcode] dataset grid fetch returned ${res.status} — full encode`)
    return null
  }
  let parsed: unknown
  try {
    parsed = await res.json()
  } catch {
    return null
  }
  const dataset =
    typeof parsed === 'object' && parsed !== null
      ? (parsed as { dataset?: unknown }).dataset
      : null
  if (typeof dataset !== 'object' || dataset === null) return null
  const row = dataset as Record<string, unknown>
  const startTime = typeof row.start_time === 'string' ? row.start_time : null
  const period = typeof row.period === 'string' ? row.period : null
  if (!startTime || !period) {
    console.error('[transcode] dataset has no start_time/period — full encode')
    return null
  }
  const startTimeMs = Date.parse(startTime)
  const periodSeconds = isoDurationToSeconds(period)
  if (!Number.isFinite(startTimeMs) || periodSeconds === null || periodSeconds <= 0) {
    console.error('[transcode] dataset start_time/period unparseable — full encode')
    return null
  }
  return { startTime, period, startTimeMs, periodMs: periodSeconds * 1000 }
}

/** What an atlas encode needs from the row: its layout and rate. */
interface VolumeSettings {
  volumeLayout: string | null
  playbackFps: number | null
}

/**
 * Read the row's `volume_layout` and `playback_fps` for an atlas
 * encode. Unlike the companion's render settings this fails closed:
 * an atlas planned from a guess would be encoded at the wrong rate or
 * keyframed in the wrong places, and nothing about a wrong one looks
 * wrong until its levels are read back in the wrong timesteps.
 */
async function fetchVolumeSettings(server: ServerEnv, datasetId: string): Promise<VolumeSettings> {
  const url = `${server.server}/api/v1/publish/datasets/${datasetId}`
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'CF-Access-Client-Id': server.accessClientId,
      'CF-Access-Client-Secret': server.accessClientSecret,
    },
  })
  if (!res.ok) throw new Error(`volume settings fetch returned ${res.status}`)
  const parsed = (await res.json()) as { dataset?: { volume_layout?: unknown; playback_fps?: unknown } }
  const dataset = parsed?.dataset
  if (typeof dataset !== 'object' || dataset === null) throw new Error('volume settings fetch returned no dataset')
  return {
    volumeLayout: typeof dataset.volume_layout === 'string' ? dataset.volume_layout : null,
    playbackFps: typeof dataset.playback_fps === 'number' ? dataset.playback_fps : null,
  }
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/**
 * Why a PNG's header does not make it an atlas frame of `plan`, or null.
 * Reads the signature and the IHDR chunk (the first 26 bytes): an atlas
 * frame is an 8-bit grayscale PNG of exactly the layout's frame. A
 * different size would be rescaled by the encode's scaler, moving every
 * tile; a colour frame would have its luma recomputed from RGB on the
 * way into YUV, changing the codes the levels and the header blocks
 * are made of.
 */
export function atlasPngProblem(header: Uint8Array, plan: Pick<AtlasEncodePlan, 'width' | 'height'>): string | null {
  if (header.length < 26 || PNG_SIGNATURE.some((b, i) => header[i] !== b)) return 'is not a PNG'
  if (String.fromCharCode(header[12], header[13], header[14], header[15]) !== 'IHDR') return 'has no IHDR chunk first'
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength)
  const width = view.getUint32(16)
  const height = view.getUint32(20)
  const bitDepth = header[24]
  const colourType = header[25]
  if (width !== plan.width || height !== plan.height) {
    return `is ${width}x${height}, not the layout's ${plan.width}x${plan.height}`
  }
  if (colourType !== 0 || bitDepth !== 8) {
    return `is PNG colour type ${colourType} at ${bitDepth} bits, not 8-bit grayscale (colour type 0)`
  }
  return null
}

/** Check every downloaded atlas frame's PNG header against the plan. */
async function checkAtlasFrames(framesDir: string, frameCount: number, plan: AtlasEncodePlan): Promise<void> {
  for (let i = 0; i < frameCount; i++) {
    const path = join(framesDir, `${String(i).padStart(5, '0')}.${VOLUME_ATLAS_EXTENSION}`)
    const file = await open(path, 'r')
    try {
      const header = new Uint8Array(26)
      const { bytesRead } = await file.read(header, 0, 26, 0)
      const problem = atlasPngProblem(header.subarray(0, bytesRead), plan)
      if (problem) throw new Error(`atlas frame ${i} ${problem}`)
    } finally {
      await file.close()
    }
  }
}

/**
 * Why an atlas encode, given as ffprobe's `pts,flags` packet lines for
 * its one rendition, is not the one planned, or null: it must hold
 * every atlas frame for `heldCopies` output frames (so it lasts as long
 * as its companion), and when the plan asks for keyframes, have one on
 * frame 0 of every timestep. Checked after the encode because the
 * keyframe expression counts output frames, held copies included, and
 * that is ffmpeg's behaviour to keep, not this repo's.
 */
export function atlasEncodeProblem(
  packetLines: readonly string[],
  plan: Pick<AtlasEncodePlan, 'heldCopies' | 'keyframeInterval'>,
  atlasFrames: number,
): string | null {
  const ticksPerFrame = 90_000 / OUTPUT_FRAME_RATE
  const packets: { pts: number; key: boolean }[] = []
  for (const line of packetLines) {
    const [pts, flags] = line.trim().split(',')
    if (!pts) continue
    const value = Number(pts)
    if (!Number.isFinite(value)) return `ffprobe gave an unreadable pts "${pts.slice(0, 32)}"`
    packets.push({ pts: value, key: (flags ?? '').startsWith('K') })
  }
  const expected = atlasFrames * plan.heldCopies
  if (packets.length !== expected) {
    return `the encode has ${packets.length} frames; ${atlasFrames} atlas frames held ${plan.heldCopies} each is ${expected}`
  }
  if (plan.keyframeInterval == null) return null
  // A loop, not Math.min(...): spread passes every packet as an argument
  // and overflows the stack past about 125,000 of them.
  let first = Infinity
  for (const p of packets) if (p.pts < first) first = p.pts
  const keyframes = new Set(packets.filter(p => p.key).map(p => Math.round((p.pts - first) / ticksPerFrame)))
  for (let n = 0; n < expected; n += plan.keyframeInterval) {
    if (!keyframes.has(n)) return `output frame ${n}, the first of timestep ${n / plan.keyframeInterval}, is not a keyframe`
  }
  return null
}

/** Probe an encoded rendition's packets (pts and flags, no decode). */
async function probePackets(playlistPath: string, ffprobeBin: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffprobeBin, [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'packet=pts,flags', '-of', 'csv=p=0', playlistPath,
    ], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.stderr.on('data', chunk => { err = (err + chunk).slice(-2048) })
    child.on('error', reject)
    child.on('close', code => {
      if (code === 0) resolve(out.split('\n').filter(Boolean))
      else reject(new Error(`ffprobe exited ${code} on ${playlistPath}: ${err.trim()}`))
    })
  })
}

/**
 * The ffprobe beside an `--ffmpeg-bin` override, so a run pinned to one
 * build probes with the same build; the one on PATH otherwise.
 */
export function ffprobeBeside(ffmpegBin: string | null): string {
  if (!ffmpegBin) return 'ffprobe'
  const name = basename(ffmpegBin).replace(/ffmpeg/, 'ffprobe')
  // Kept as a path when it was one (`./ffmpeg` → `./ffprobe`), since a
  // bare name is looked up on PATH instead.
  return ffmpegBin.includes('/') ? `${dirname(ffmpegBin)}/${name}` : name
}

/** Raw frames of `frameBytes` each from a stream, in order. Throws on a
 *  partial frame at the end. */
async function* rawFrames(stream: Readable, frameBytes: number): AsyncGenerator<Buffer> {
  let pending: Buffer[] = []
  let have = 0
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    pending.push(chunk)
    have += chunk.length
    while (have >= frameBytes) {
      const all = pending.length === 1 ? pending[0] : Buffer.concat(pending, have)
      yield all.subarray(0, frameBytes)
      const rest = all.subarray(frameBytes)
      pending = rest.length > 0 ? [rest] : []
      have = rest.length
    }
  }
  if (have > 0) throw new Error(`a partial frame of ${have} bytes at the end of the stream`)
}

/** Spawn ffmpeg writing raw 8-bit gray frames to stdout. */
function grayFrames(ffmpegBin: string, inputArgs: readonly string[], filter: string | null) {
  const child = spawn(ffmpegBin, [
    '-v', 'error', ...inputArgs,
    ...(filter ? ['-vf', filter] : []),
    '-vsync', 'passthrough', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  let err = ''
  child.stderr.on('data', chunk => { err = (err + chunk).slice(-2048) })
  const exited = new Promise<void>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', code => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${err.trim()}`))))
  })
  // Handled here as well, since a check that stops early kills the
  // process and never awaits its exit.
  exited.catch(() => {})
  return { frames: child.stdout, exited, kill: () => child.kill('SIGKILL') }
}

/** How one decoded copy of an atlas frame compares with its PNG. */
export interface CopyError {
  /** Sum of absolute differences, in codes. */
  sumAbs: number
  /** Texels more than one code off, and more than two. */
  overOne: number
  overTwo: number
  /** Texels whose PNG code is above 0 (smoke, not clear air), and of
   *  those, how many are more than one code off: Phase 0's measure. */
  smoke: number
  smokeOverOne: number
  maxError: number
}

/** Compare a decoded copy with its source PNG, both 8-bit gray. The
 *  decode is already expanded to full range by ffmpeg's YUV→gray. */
export function compareCopy(decoded: Uint8Array, source: Uint8Array): CopyError {
  let sumAbs = 0, overOne = 0, overTwo = 0, smoke = 0, smokeOverOne = 0, maxError = 0
  for (let i = 0; i < source.length; i++) {
    const e = Math.abs(decoded[i] - source[i])
    sumAbs += e
    if (e > 1) overOne++
    if (e > 2) overTwo++
    if (e > maxError) maxError = e
    if (source[i] > 0) {
      smoke++
      if (e > 1) smokeOverOne++
    }
  }
  return { sumAbs, overOne, overTwo, smoke, smokeOverOne, maxError }
}

/** Mean absolute difference over every `stride`-th texel: the cheap
 *  measure the identity check compares between neighbours. */
export function sampledMae(a: Uint8Array, b: Uint8Array, stride = 16): number {
  let sum = 0, n = 0
  for (let i = 0; i < a.length; i += stride) {
    sum += Math.abs(a[i] - b[i])
    n++
  }
  return n === 0 ? 0 : sum / n
}

/** A decoded copy whose mean error, in codes, passes this is not the
 *  encode the plan asked for: a wrong frame, or a rate the encoder
 *  could not hold. Far above Phase 0's CRF 12 measurement, so it is a
 *  check for a broken encode, not a quality bar. */
export const MAX_ATLAS_COPY_MAE = 2

/**
 * How far apart, in mean codes over the sample, two atlas frames must be
 * before a copy decoding closer to the neighbour than to its own frame
 * counts as the wrong frame. Below it the codec may drop the change as
 * noise, a copy then reads as its neighbour, and the copy is still
 * within a code of its own frame; above it, a copy that reads as its
 * neighbour is a code or more off, which CRF 12 (about half a code) does
 * not do to a frame it was given.
 */
export const MIN_NEIGHBOUR_APART = 1

/**
 * Whether a decoded copy reads as a neighbouring atlas frame rather
 * than its own: clearly closer to the neighbour (under half its
 * distance from its own frame), with the two frames far enough apart
 * that the codec could not have merged them as noise.
 */
export function readsAsNeighbour(copy: Uint8Array, own: Uint8Array, neighbour: Uint8Array): boolean {
  if (sampledMae(own, neighbour) < MIN_NEIGHBOUR_APART) return false
  return sampledMae(copy, neighbour) < sampledMae(copy, own) / 2
}

/** Phase 0's measure at CRF 12 (near-native 8K HEVC): one smoke texel
 *  in seventeen more than a code off. A 4K H.264 atlas worse than this
 *  is logged as a warning, for the first real encode to settle. */
export const PHASE0_SMOKE_OVER_ONE = 1 / 17

/** What an atlas decodes back to, over every copy compared. */
export interface AtlasFidelity {
  copies: number
  meanAbsError: number
  fracOverOne: number
  fracOverTwo: number
  smokeOverOne: number
  maxError: number
  worstCopyMae: number
}

/**
 * Decode the encoded atlas and compare it with its PNGs: the first and
 * the last output copy of every atlas frame must decode closer to its
 * own PNG than to its neighbours' (so every frame sits on its own
 * output frames, which a packet count alone cannot see), and within
 * `MAX_ATLAS_COPY_MAE`. Answers the problem, or null, and the measure,
 * which the runner logs.
 */
export async function checkAtlasDecode(opts: {
  framesDir: string
  frameCount: number
  playlist: string
  plan: Pick<AtlasEncodePlan, 'width' | 'height' | 'heldCopies'>
  ffmpegBin: string
}): Promise<{ problem: string | null; fidelity: AtlasFidelity }> {
  const { plan } = opts
  const frameBytes = plan.width * plan.height
  const held = plan.heldCopies
  const copiesPerFrame = held > 1 ? 2 : 1
  const source = grayFrames(opts.ffmpegBin, ['-framerate', '1', '-i', join(opts.framesDir, `%05d.${VOLUME_ATLAS_EXTENSION}`)], null)
  const decoded = grayFrames(
    opts.ffmpegBin,
    ['-i', opts.playlist],
    held > 1 ? `select='eq(mod(n,${held}),0)+eq(mod(n,${held}),${held - 1})'` : null,
  )
  const sources = rawFrames(source.frames, frameBytes)
  const copies = rawFrames(decoded.frames, frameBytes)
  const total: CopyError = { sumAbs: 0, overOne: 0, overTwo: 0, smoke: 0, smokeOverOne: 0, maxError: 0 }
  let compared = 0
  let worstCopyMae = 0
  let problem: string | null = null
  // Set once both streams were read to their end with no problem; until
  // then, leaving this function (a problem, or a throw) kills both.
  let finished = false
  /** Why an ffmpeg stopped early, from its exit, for the message. */
  const why = (p: { exited: Promise<void> }) =>
    Promise.race([
      p.exited.then(() => '', (err: unknown) => ` (${err instanceof Error ? err.message : String(err)})`),
      new Promise<string>(resolve => setTimeout(() => resolve(''), 2000)),
    ])
  const fidelity = (): AtlasFidelity => {
    const texels = compared * frameBytes || 1
    return {
      copies: compared,
      meanAbsError: total.sumAbs / texels,
      fracOverOne: total.overOne / texels,
      fracOverTwo: total.overTwo / texels,
      smokeOverOne: total.smoke ? total.smokeOverOne / total.smoke : 0,
      maxError: total.maxError,
      worstCopyMae,
    }
  }
  try {
    // A copy of each PNG is kept, since the stream's buffer is reused.
    const next = async (): Promise<Uint8Array | null> => {
      const r = await sources.next()
      return r.done ? null : Uint8Array.from(r.value)
    }
    let prev: Uint8Array | null = null
    let cur = await next()
    let after = cur ? await next() : null
    for (let i = 0; i < opts.frameCount && problem === null; i++) {
      if (!cur) {
        problem = `the PNGs ran out at atlas frame ${i} of ${opts.frameCount}${await why(source)}`
        break
      }
      for (let c = 0; c < copiesPerFrame; c++) {
        const output = i * held + (c === 0 ? 0 : held - 1)
        const r = await copies.next()
        if (r.done) {
          problem = `the encode decoded to fewer frames than planned: output frame ${output} is missing${await why(decoded)}`
          break
        }
        const e = compareCopy(r.value, cur)
        const mae = e.sumAbs / frameBytes
        compared++
        total.sumAbs += e.sumAbs
        total.overOne += e.overOne
        total.overTwo += e.overTwo
        total.smoke += e.smoke
        total.smokeOverOne += e.smokeOverOne
        total.maxError = Math.max(total.maxError, e.maxError)
        worstCopyMae = Math.max(worstCopyMae, mae)
        for (const [neighbour, at] of [[prev, i - 1], [after, i + 1]] as const) {
          if (problem === null && neighbour && readsAsNeighbour(r.value, cur, neighbour)) {
            problem = `output frame ${output}, a copy of atlas frame ${i}, decodes closer to atlas frame ${at}`
          }
        }
        if (problem === null && mae > MAX_ATLAS_COPY_MAE) {
          problem = `output frame ${output}, a copy of atlas frame ${i}, is ${mae.toFixed(2)} codes off on average`
        }
        if (problem !== null) break
      }
      prev = cur
      cur = after
      after = cur ? await next() : null
    }
    if (problem === null && !(await copies.next()).done) {
      problem = 'the encode decoded to more frames than planned'
    }
    finished = problem === null
  } finally {
    if (!finished) {
      source.kill()
      decoded.kill()
    }
  }
  if (finished) await Promise.all([source.exited, decoded.exited])
  return { problem, fidelity: fidelity() }
}

/**
 * The RFC 6381 name of an H.264 stream, from the first sequence
 * parameter set in its Annex B bytes: `avc1.` and the SPS's profile,
 * constraint flags and level as hex, which is how ffmpeg's HLS muxer
 * names one. Null when the bytes hold no SPS. The three bytes are read
 * as they stand: an emulation prevention byte cannot fall among them,
 * since one follows two zero bytes and `profile_idc` is never zero.
 */
export function h264CodecFromAnnexB(bytes: Uint8Array): string | null {
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] !== 0 || bytes[i + 1] !== 0 || bytes[i + 2] !== 1) continue
    if ((bytes[i + 3] & 0x1f) !== 7) continue
    if (i + 7 > bytes.length) return null
    return `avc1.${Array.from(bytes.subarray(i + 4, i + 7), b => b.toString(16).padStart(2, '0')).join('')}`
  }
  return null
}

/**
 * The master playlist for the atlas's one rung, written by the runner
 * rather than kept from ffmpeg. ffmpeg's HLS muxer writes a rendition
 * into the master only when it knows a bit rate for it, from the
 * encoder's rate cap or the audio's: an uncapped CRF encode with no
 * audio has neither, so on 4.4 and on 6.1 alike its master lists no
 * rendition and names no codec. `BANDWIDTH` here is the peak segment
 * bit rate measured from the files as RFC 8216bis defines it: the
 * highest rate of any run of consecutive segments lasting half to one
 * and a half times the target duration, so a short last segment that
 * opens on a keyframe is judged with the one before it. The codec is
 * read from the stream itself.
 */
export function atlasMasterPlaylist(args: {
  /** The rung's variant playlist (`stream_0/playlist.m3u8`). */
  variant: string
  /** Bytes of each segment the variant names, by its URI. */
  segmentBytes: (uri: string) => number
  width: number
  height: number
  codec: string
}): string {
  const lines = args.variant.split(/\r?\n/)
  const segments: { seconds: number; bytes: number }[] = []
  for (let i = 0; i < lines.length; i++) {
    const extinf = /^#EXTINF:([0-9.]+)/.exec(lines[i])
    if (!extinf) continue
    const uri = (lines[i + 1] ?? '').trim()
    const seconds = Number(extinf[1])
    const bytes = uri && !uri.startsWith('#') ? args.segmentBytes(uri) : NaN
    if (!(seconds > 0) || !(bytes > 0)) {
      throw new Error(`the atlas variant playlist has a segment entry with no usable length or file at line ${i + 1}`)
    }
    segments.push({ seconds, bytes })
  }
  if (segments.length === 0) throw new Error('the atlas variant playlist lists no segments')
  const target = Number(/^#EXT-X-TARGETDURATION:(\d+)/m.exec(args.variant)?.[1]) ||
    Math.max(...segments.map(s => s.seconds))
  let peak = 0
  for (let i = 0; i < segments.length; i++) {
    let bytes = 0
    let seconds = 0
    for (let j = i; j < segments.length; j++) {
      bytes += segments[j].bytes
      seconds += segments[j].seconds
      if (seconds > 1.5 * target) break
      if (seconds >= 0.5 * target) peak = Math.max(peak, (bytes * 8) / seconds)
    }
  }
  if (peak === 0) {
    // Shorter in all than half the target: the whole is the only run.
    const bytes = segments.reduce((sum, s) => sum + s.bytes, 0)
    const seconds = segments.reduce((sum, s) => sum + s.seconds, 0)
    peak = (bytes * 8) / seconds
  }
  return buildMasterPlaylist([{
    id: 'stream_0',
    bandwidth: Math.ceil(peak),
    width: args.width,
    height: args.height,
    codecs: args.codec,
  }])
}

/**
 * The start of the H.264 elementary stream in an MPEG-TS segment, as
 * Annex B bytes: the payload of the first PES packet on the PID the
 * program map names for stream type 0x1B, with its PES header taken
 * off. Read here rather than by an ffmpeg muxer or parser, which a
 * build can leave out. Empty when the segment has no H.264 stream.
 */
export function h264StartFromTs(ts: Uint8Array): Uint8Array {
  const PACKET = 188
  /** The payload of one packet, and whether a unit starts in it. */
  const payloadOf = (at: number): { pid: number; start: boolean; payload: Uint8Array } | null => {
    if (ts[at] !== 0x47) return null
    const pid = ((ts[at + 1] & 0x1f) << 8) | ts[at + 2]
    const control = (ts[at + 3] >> 4) & 3
    if (!(control & 1)) return { pid, start: false, payload: new Uint8Array(0) }
    const offset = 4 + (control & 2 ? 1 + ts[at + 4] : 0)
    if (offset >= PACKET) return { pid, start: false, payload: new Uint8Array(0) }
    return { pid, start: (ts[at + 1] & 0x40) !== 0, payload: ts.subarray(at + offset, at + PACKET) }
  }
  /** A PSI section's bytes, past its pointer field. */
  const section = (payload: Uint8Array): Uint8Array => payload.subarray(1 + payload[0])

  let pmtPid = -1
  let videoPid = -1
  const es: number[] = []
  let collecting = false
  for (let at = 0; at + PACKET <= ts.length; at += PACKET) {
    const packet = payloadOf(at)
    if (!packet) break
    const { pid, start, payload } = packet
    if (pid === 0 && start && pmtPid < 0) {
      const pat = section(payload)
      const end = Math.min(pat.length, 3 + (((pat[1] & 0x0f) << 8) | pat[2]) - 4)
      for (let i = 8; i + 4 <= end; i += 4) {
        if (((pat[i] << 8) | pat[i + 1]) !== 0) {
          pmtPid = ((pat[i + 2] & 0x1f) << 8) | pat[i + 3]
          break
        }
      }
    } else if (pid === pmtPid && start && videoPid < 0) {
      const pmt = section(payload)
      const end = Math.min(pmt.length, 3 + (((pmt[1] & 0x0f) << 8) | pmt[2]) - 4)
      for (let i = 12 + (((pmt[10] & 0x0f) << 8) | pmt[11]); i + 5 <= end; i += 5 + (((pmt[i + 3] & 0x0f) << 8) | pmt[i + 4])) {
        if (pmt[i] === 0x1b) {
          videoPid = ((pmt[i + 1] & 0x1f) << 8) | pmt[i + 2]
          break
        }
      }
    } else if (pid === videoPid && videoPid >= 0) {
      if (start) {
        if (collecting) break
        collecting = true
        // 00 00 01, stream id, length (2), flags (2), header length.
        es.push(...payload.subarray(9 + payload[8]))
      } else if (collecting) {
        es.push(...payload)
      }
      // The parameter sets come first in an access unit; a few
      // kilobytes always reach past them.
      if (es.length >= 4096) break
    }
  }
  return new Uint8Array(es)
}

/** Write the atlas's master playlist into the bundle and answer the
 *  codec it names. */
export function writeAtlasMaster(outputDir: string, plan: Pick<AtlasEncodePlan, 'width' | 'height'>): string {
  const variantDir = join(outputDir, 'stream_0')
  const variant = readFileSync(join(variantDir, 'playlist.m3u8'), 'utf-8')
  const first = variant.split(/\r?\n/).map(line => line.trim()).find(line => line && !line.startsWith('#'))
  if (!first) throw new Error('the atlas variant playlist lists no segments')
  const codec = h264CodecFromAnnexB(h264StartFromTs(readFileSync(join(variantDir, first))))
  if (!codec) throw new Error(`the atlas's first segment (${first}) holds no H.264 sequence parameter set`)
  writeFileSync(
    join(outputDir, 'master.m3u8'),
    atlasMasterPlaylist({
      variant,
      segmentBytes: uri => statSync(join(variantDir, uri)).size,
      width: plan.width,
      height: plan.height,
      codec,
    }),
  )
  return codec
}

/**
 * Encode one ≤180-frame chunk into exactly one `.ts` segment per
 * rendition. The chunk's frames are copied (renumbered 0..N-1) into a
 * temp input dir so the image-sequence demuxer reads a contiguous
 * `%05d` run, then `encodeHls` produces `stream_<i>/segment_000.ts`
 * for each rendition (≤180 frames < the 6 s `hls_time` ⇒ one
 * segment). Returns the segment bytes keyed by `stream_<i>` (matching
 * `DEFAULT_RENDITION_DESCRIPTORS[i].id`) plus the measured `extinf`
 * read verbatim from ffmpeg's emitted variant playlist — identical
 * across renditions, so the runner writes the muxer's real duration
 * rather than assuming frames/30.
 */
async function encodeChunkSegments(
  args: { frameExtension: string; ffmpegBin: string | null },
  framesDir: string,
  chunkFrames: readonly FrameEntry[],
  dataEncoded: boolean,
  inputFps: number = OUTPUT_FRAME_RATE,
): Promise<{ segments: Record<string, Uint8Array>; extinf: number; codecs?: Record<string, string> }> {
  const ext = args.frameExtension
  const tmpIn = mkdtempSync(join(tmpdir(), 'tvchunk-in-'))
  const tmpOut = mkdtempSync(join(tmpdir(), 'tvchunk-out-'))
  try {
    chunkFrames.forEach((frame, i) => {
      const src = join(framesDir, `${String(frame.index).padStart(5, '0')}.${ext}`)
      const dst = join(tmpIn, `${String(i).padStart(5, '0')}.${ext}`)
      copyFileSync(src, dst)
    })
    await encodeHls({
      inputPath: join(tmpIn, `%05d.${ext}`),
      outputDir: tmpOut,
      ffmpegBin: args.ffmpegBin ?? undefined,
      // Input rate only: how long each source frame is held. The
      // `-r 30` the encoder puts on every *output* rendition is
      // untouched, so tourEngine's requestedFps/30 still holds.
      inputArgs: ['-framerate', String(inputFps)],
      hasAudio: false,
      dataEncoded,
    })
    const segments: Record<string, Uint8Array> = {}
    const rungs = dataEncoded ? DATA_ENCODED_RENDITIONS : DEFAULT_RENDITIONS
    for (let i = 0; i < rungs.length; i++) {
      const streamDir = join(tmpOut, `stream_${i}`)
      // A ≤180-frame chunk must encode to exactly one segment for the
      // content-addressed model to hold. If ffmpeg split it (an
      // unexpected extra keyframe at the chunk seam), bail so the
      // caller falls back to a full encode rather than silently
      // dropping the trailing segment's bytes.
      if (existsSync(join(streamDir, 'segment_001.ts'))) {
        throw new Error(
          `chunk encode produced >1 segment for stream_${i} (frames=${chunkFrames.length})`,
        )
      }
      segments[`stream_${i}`] = new Uint8Array(readFileSync(join(streamDir, 'segment_000.ts')))
    }
    // EXTINF is identical across renditions (same frame count + fps);
    // read it from stream_0's emitted variant playlist so muxer
    // rounding on partial chunks is preserved verbatim.
    const playlist = readFileSync(join(tmpOut, 'stream_0', 'playlist.m3u8'), 'utf-8')
    const extinfMatch = /#EXTINF:([0-9]+(?:\.[0-9]+)?)/.exec(playlist)
    if (!extinfMatch) {
      throw new Error('chunk encode produced no #EXTINF in stream_0/playlist.m3u8')
    }
    // Parse ffmpeg's own master for the per-rendition CODECS strings
    // (e.g. stream_0 → avc1.4d4033). hls.js needs CODECS in the master
    // to set up MSE; the hand-built incremental master must carry the
    // exact values ffmpeg computed, matching the full-encode bundles.
    const codecs = parseMasterCodecs(readFileSync(join(tmpOut, 'master.m3u8'), 'utf-8'))
    return { segments, extinf: Number(extinfMatch[1]), codecs }
  } finally {
    rmSync(tmpIn, { recursive: true, force: true })
    rmSync(tmpOut, { recursive: true, force: true })
  }
}

/**
 * Map each `stream_N` to its `CODECS` string from an ffmpeg-emitted
 * master playlist. ffmpeg lists, per rendition, an
 * `#EXT-X-STREAM-INF:...,CODECS="avc1.4d4033"` line immediately
 * followed by the `stream_N/playlist.m3u8` URI; pair them. Returns
 * undefined when no CODECS were found (so the caller can fall back to
 * the prior manifest's values).
 */
function parseMasterCodecs(masterText: string): Record<string, string> | undefined {
  const lines = masterText.split('\n')
  const codecs: Record<string, string> = {}
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue
    const codecMatch = /CODECS="([^"]+)"/.exec(lines[i])
    const uri = (lines[i + 1] ?? '').trim()
    const idMatch = /^(stream_\d+)\//.exec(uri)
    if (codecMatch && idMatch) codecs[idMatch[1]] = codecMatch[1]
  }
  return Object.keys(codecs).length > 0 ? codecs : undefined
}

/** GET + parse the prior segment manifest, or null on 404 (cold
 *  start). Uses the shared retrying `getR2ObjectText`, so a transient
 *  R2 blip on the manifest read doesn't needlessly drop the run to a
 *  full re-encode. */
async function loadSegmentManifest(
  config: R2UploadConfig,
  key: string,
): Promise<SegmentManifest | null> {
  const text = await getR2ObjectText(config, key)
  if (text === null) return null
  try {
    return JSON.parse(text) as SegmentManifest
  } catch (err) {
    throw new Error(
      `segment-manifest.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

/**
 * List the shared segment store's hexes via the shared paginated
 * `listR2KeysPaginated`. Keys look like
 * `videos/{ds}/segments/sha256/{hex}.ts`; strip the prefix + `.ts` to
 * recover the hex. Used by GC to find orphans.
 */
async function listSegmentHexesR2(config: R2UploadConfig, prefix: string): Promise<string[]> {
  const keys = await listR2KeysPaginated(config, prefix)
  return keys
    .filter(key => key.startsWith(prefix) && key.endsWith('.ts'))
    .map(key => key.slice(prefix.length, -'.ts'.length))
}

/**
 * Attempt an incremental frame-sequence transcode (the default path
 * for frames). Returns true when the dataset was published
 * incrementally — the per-upload playlists, shared segment store, and
 * manifest are all written, satisfying the same
 * `r2:videos/{ds}/{up}/master.m3u8` `data_ref` contract as the full
 * encode. Returns false when the precondition isn't met (no derivable
 * grid) so the caller falls back. Throws on a hard mid-flight failure
 * — the caller catches it and falls back, so incremental can only
 * ever degrade to today's behavior.
 */
async function runFramesIncremental(
  args: { datasetId: string; uploadId: string; frameExtension: string; ffmpegBin: string | null },
  r2Config: R2UploadConfig,
  serverEnv: ServerEnv,
  framesDir: string,
  frames: readonly FrameEntry[],
  dataEncoded: boolean,
  inputFps: number = OUTPUT_FRAME_RATE,
): Promise<boolean> {
  const grid = await fetchDatasetGrid(serverEnv, args.datasetId)
  if (!grid) return false

  const manifestKey = `videos/${args.datasetId}/segment-manifest.json`
  const prevManifest = await loadSegmentManifest(r2Config, manifestKey)

  // EPOCH is frozen on the first run (the cold-start manifest records
  // it) and carried over unchanged thereafter, so a given real frame
  // keeps the same grid cell as the window slides. frame[0]'s absolute
  // time is the row's `start_time` (the sidecar PATCHes it to the
  // window's earliest frame each run).
  const epoch = prevManifest?.epoch ?? grid.startTime
  const epochMs = Date.parse(epoch)
  if (!Number.isFinite(epochMs)) {
    console.error('[transcode] segment manifest epoch unparseable — full encode')
    return false
  }
  const offset = gridOffset(grid.startTimeMs, epochMs, grid.periodMs)
  if (offset === null) {
    console.error('[transcode] frame[0] does not land on the cadence grid — full encode')
    return false
  }

  const datasetPrefix = `videos/${args.datasetId}`
  const deps: IncrementalDeps = {
    loadManifest: async () => prevManifest,
    saveManifest: async manifest => {
      await uploadR2Object(
        r2Config,
        manifestKey,
        new TextEncoder().encode(JSON.stringify(manifest)),
        'application/json',
      )
    },
    encodeChunk: chunkFrames =>
      encodeChunkSegments(args, framesDir, chunkFrames, dataEncoded, inputFps),
    segmentExists: hex => r2ObjectExists(r2Config, `${datasetPrefix}/${segmentKey(hex)}`),
    putSegment: async (hex, body) => {
      await uploadR2Object(r2Config, `${datasetPrefix}/${segmentKey(hex)}`, body, 'video/mp2t')
    },
    uploadPlaylists: async files => {
      const base = `${datasetPrefix}/${args.uploadId}`
      for (const [rel, content] of Object.entries(files)) {
        await uploadR2Object(
          r2Config,
          `${base}/${rel}`,
          new TextEncoder().encode(content),
          'application/vnd.apple.mpegurl',
        )
      }
    },
    listSegmentHexes: () => listSegmentHexesR2(r2Config, `${datasetPrefix}/segments/sha256/`),
    deleteSegments: async hexes => {
      for (const hex of hexes) {
        await deleteR2Object(r2Config, `${datasetPrefix}/${segmentKey(hex)}`)
      }
    },
    log: line => console.error(`[transcode] ${line}`),
  }

  // A data-encoded dataset publishes the source rung only, and its
  // descriptors carry `dataEncoded` so a segment cached under the
  // picture argv can never be recycled into this bundle — the two
  // ladders otherwise agree on dimensions AND CRF at the 4K rung.
  const descriptors = dataEncoded
    ? DATA_ENCODED_RENDITION_DESCRIPTORS
    : DEFAULT_RENDITION_DESCRIPTORS
  const ladder = dataEncoded ? DATA_ENCODED_RENDITIONS : DEFAULT_RENDITIONS
  const bandwidthByRendition = new Map(
    descriptors.map((d, i) => [d.id, ladder[i].maxBitrateKbps * 1000]),
  )

  const result = await runIncremental(deps, {
    frames,
    renditions: descriptors,
    offset,
    epoch,
    period: grid.period,
    playbackFps: inputFps,
    bandwidthByRendition,
  })
  console.error(
    `[transcode] incremental: ${result.totalChunks} chunks — encoded ${result.encodedChunks}, ` +
      `reused ${result.reusedChunks}, uploaded ${result.uploadedSegments} segment(s), ` +
      `pruned ${result.prunedSegments}`,
  )
  return true
}

/**
 * The volume atlas path (`--target=volume`), start to finish: plan the
 * encode from the row, fetch and verify the frames from the atlas's own
 * store, check every frame is a grayscale PNG of the layout's frame,
 * encode the one rung, probe it for its length and keyframes, upload it
 * to the upload's own prefix, and report the codec and the plan to
 * `transcode-complete`, which writes `volume_ref` and `volume_codec`.
 * Returns the exit code.
 */
async function runVolumeAtlas(
  args: Extract<Args, { sourceKind: 'frames' }>,
  r2Config: R2UploadConfig,
  serverEnv: ServerEnv,
  outputDir: string,
): Promise<number> {
  // 1. Plan from the row before anything is downloaded: a dataset that
  //    does not take this atlas should not cost a multi-GB fetch.
  let settings: VolumeSettings
  try {
    settings = await fetchVolumeSettings(serverEnv, args.datasetId)
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`)
    return 8
  }
  let plan: AtlasEncodePlan
  {
    const planned = planAtlasEncode({
      volumeLayout: settings.volumeLayout,
      playbackFps: settings.playbackFps,
      atlasFrames: args.frameCount,
      // The companion's length is the server's to check (it alone knows
      // where the companion came from); it checked at mint and dispatch
      // and checks again when the encode is reported.
      companionFrames: null,
    })
    if (!planned.ok) {
      for (const p of planned.problems) console.error(`error: ${p.field}: ${p.message}`)
      return 7
    }
    plan = planned.plan
  }
  console.error(
    `[transcode] atlas ${plan.width}x${plan.height}, ${plan.framesPerStep} frame(s) a timestep, ` +
      `${plan.timesteps} timesteps at ${plan.playbackFps}/s: input ${plan.inputFps} fps, each frame held ` +
      `${plan.heldCopies}, ${plan.keyframeInterval ? `a keyframe every ${plan.keyframeInterval} frames` : 'no forced keyframes'}`,
  )

  // 2. Frames: the manifest, then every frame against its digest, from
  //    the atlas's store, then every frame's PNG header.
  const framesDir = join(args.workdir, 'frames')
  mkdirSync(framesDir, { recursive: true })
  try {
    const manifest = await verifySourceFilenamesBlob(r2Config, args)
    await downloadFrames(r2Config, framesDir, args, manifest, volumeFrameKey)
    await checkAtlasFrames(framesDir, args.frameCount, plan)
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`)
    return 6
  }

  // 3. Encode the one rung, then probe it and decode it back.
  const ffmpegBin = args.ffmpegBin ?? 'ffmpeg'
  let codec: string
  try {
    const rendition = volumeAtlasRendition(plan, plan.keyframeInterval)
    const encodeStart = Date.now()
    const encoded = await encodeHls({
      inputPath: join(framesDir, `%05d.${VOLUME_ATLAS_EXTENSION}`),
      outputDir,
      ffmpegBin: args.ffmpegBin ?? undefined,
      onProgress: line => process.stderr.write(`[ffmpeg] ${line}\n`),
      // As a ratio, 30 over the held copies: exactly `inputFps`, where a
      // decimal such as 0.1 × 3 would reach ffmpeg as 0.30000000000000004
      // and be rounded to a rational that holds a frame once too often.
      inputArgs: ['-framerate', `${OUTPUT_FRAME_RATE}/${plan.heldCopies}`],
      hasAudio: false,
      dataEncoded: true,
      segmentSeconds: segmentSecondsFor(rendition),
      renditions: [rendition],
    })
    const seconds = (args.frameCount * plan.heldCopies) / OUTPUT_FRAME_RATE
    console.error(
      `[transcode] atlas encode done in ${Date.now() - encodeStart} ms: ${encoded.files.length} files, ` +
        `mean ${Math.round((encoded.outputBytes * 8) / seconds / 1000)} kbps (CRF ${rendition.crf}, uncapped)`,
    )
    const playlist = join(outputDir, 'stream_0', 'playlist.m3u8')
    const packetProblem = atlasEncodeProblem(await probePackets(playlist, ffprobeBeside(args.ffmpegBin)), plan, args.frameCount)
    if (packetProblem) throw new Error(`atlas encode is not the one planned: ${packetProblem}`)
    const decodeStart = Date.now()
    const { problem, fidelity } = await checkAtlasDecode({ framesDir, frameCount: args.frameCount, playlist, plan, ffmpegBin })
    console.error(
      `[transcode] atlas decoded back in ${Date.now() - decodeStart} ms over ${fidelity.copies} copies: ` +
        `mean error ${fidelity.meanAbsError.toFixed(3)} codes, ${(fidelity.fracOverOne * 100).toFixed(2)}% of texels ` +
        `more than a code off (${(fidelity.smokeOverOne * 100).toFixed(2)}% of smoke texels), ` +
        `${(fidelity.fracOverTwo * 100).toFixed(2)}% more than two, worst ${fidelity.maxError}, ` +
        `worst copy ${fidelity.worstCopyMae.toFixed(3)}`,
    )
    if (problem) throw new Error(`atlas does not decode to its frames: ${problem}`)
    if (fidelity.smokeOverOne > PHASE0_SMOKE_OVER_ONE) {
      console.error(
        `::warning::${(fidelity.smokeOverOne * 100).toFixed(1)}% of smoke texels decode more than a code off, ` +
          'more than Phase 0 measured at CRF 12 (one in seventeen). See docs/VOLUMETRIC_PHASE4_PLAN.md §As built (4b-2).',
      )
    }
    codec = writeAtlasMaster(outputDir, plan)
    console.error(`[transcode] atlas master playlist written: ${codec}`)
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`)
    return 3
  }

  // 4. Upload to the upload's own prefix, beside no other bundle.
  const bundlePrefix = `videos/${args.datasetId}/${args.uploadId}`
  try {
    console.error(`[transcode] uploading atlas → r2://${bundlePrefix}/`)
    const uploaded = await uploadHlsBundle(r2Config, outputDir, bundlePrefix, {
      onProgress: info => console.error(`[r2] PUT ${info.key} (${info.bytes} B; ${info.done}/${info.total})`),
    })
    console.error(`[transcode] atlas upload done; ${uploaded.totalBytes} bytes total`)
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`)
    return 4
  }

  // 5. Report. The server builds `volume_ref` from the route's ids and
  //    refuses the encode if the row no longer asks for this plan.
  try {
    await postTranscodeComplete(serverEnv, args.datasetId, args.uploadId, args.sourceDigest, {
      codec,
      encoded: atlasEncodedAs(plan),
    })
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`)
    return 5
  }
  console.error(`[transcode] done: volume_ref set, codec ${codec}`)
  return 0
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2)
  const parsedArgs = parseArgs(argv)
  if ('error' in parsedArgs) {
    console.error(`error: ${parsedArgs.error}`)
    return 1
  }
  const args = parsedArgs

  const serverEnv = loadServerEnv()
  if ('error' in serverEnv) {
    console.error(`error: ${serverEnv.error}`)
    return 1
  }

  const r2Config = loadR2ConfigFromEnv()
  if (!r2Config.endpoint || !r2Config.accessKeyId || !r2Config.secretAccessKey) {
    console.error(
      'error: R2 config is incomplete. Set R2_S3_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY.',
    )
    return 1
  }

  // Prepare the workdir.
  if (existsSync(args.workdir)) {
    rmSync(args.workdir, { recursive: true, force: true })
  }
  mkdirSync(args.workdir, { recursive: true })
  const outputDir = join(args.workdir, 'hls')
  mkdirSync(outputDir, { recursive: true })

  if (args.sourceKind === 'frames' && args.volume) {
    // Stays non-zero if the path throws rather than returning a code.
    let exitCode = 1
    try {
      exitCode = await runVolumeAtlas(args, r2Config, serverEnv, outputDir)
    } finally {
      if (exitCode === 0 || args.cleanupOnFailure) {
        try {
          rmSync(args.workdir, { recursive: true, force: true })
        } catch {
          /* best-effort */
        }
      } else {
        console.error(`[transcode] keeping workdir at ${args.workdir} for post-mortem`)
      }
    }
    return exitCode
  }

  let exitCode = 0
  let ffmpegInputPath: string
  let ffmpegInputArgs: readonly string[] = []
  // Set true when the frames path published via the incremental
  // encoder; the full-encode + bundle-upload block below is then
  // skipped. Stays false for MP4 sources and for any incremental
  // fallback, so those take the legacy path.
  // Read the encoding mode off the row before either encode path
  // runs. The publish job PATCHes `render_encoding` *before* firing
  // this transcode (see `applyMetadataSidecar`), so the row is
  // current here — the same ordering `fetchDatasetGrid` already
  // relies on. Fails closed to a picture encode: an unreadable row
  // yields a colourised bundle, which is wrong but watchable, rather
  // than a data bundle with resampled values in it.
  const { dataEncoded, playbackFps } = await fetchRenderSettings(serverEnv, args.datasetId)
  if (playbackFps != null) {
    console.error(
      `[transcode] playback_fps=${playbackFps} — each source frame held ` +
        `${(1 / playbackFps).toFixed(3)}s (output stays ${OUTPUT_FRAME_RATE} fps)`,
    )
  }
  if (dataEncoded) console.error('[transcode] render_encoding=data-luma — value-exact encode')

  let publishedIncrementally = false
  try {
    if (args.sourceKind === 'video') {
      // MP4 source — single GET, single digest verify.
      const sourcePath = join(args.workdir, 'source.mp4')
      console.error(`[transcode] downloading source from r2://${args.sourceKey}`)
      const downloaded = await downloadFromR2(r2Config, args.sourceKey, sourcePath)
      console.error(`[transcode] downloaded ${downloaded.bytes} bytes (${downloaded.digest})`)
      if (downloaded.digest !== args.sourceDigest) {
        console.error(
          `error: source digest mismatch. expected=${args.sourceDigest} actual=${downloaded.digest}`,
        )
        exitCode = 2
        return exitCode
      }
      ffmpegInputPath = sourcePath
      // No `inputArgs` for MP4 — ffmpeg reads encoded fps from the
      // source itself. The `-r 30` on each output rendition in
      // `buildFfmpegArgs` then normalises every encode to 30 fps.
    } else {
      // Image-sequence source — N parallel GETs of
      // `uploads/{ds}/{up}/frames/{NNNNN}.{ext}` + one GET of the
      // canonical source-filenames JSON blob whose hash we verify
      // against `--source-digest` before encoding.
      const framesDir = join(args.workdir, 'frames')
      mkdirSync(framesDir, { recursive: true })
      let frameManifest: FrameEntry[]
      try {
        // Fetch + verify the manifest FIRST so we have the
        // per-frame digests to compare against during each frame
        // download. Order matters: verifying frames before the
        // manifest means we'd trust whatever digests the publisher
        // claims for the bytes the publisher just PUT, which is
        // tautological. Verifying the manifest first (against the
        // dispatch payload's source_digest, which the publisher
        // API extracted from the asset_uploads row's
        // claimed_digest) gives us a trusted set of claims to
        // compare against.
        frameManifest = await verifySourceFilenamesBlob(r2Config, args)
        await downloadFrames(r2Config, framesDir, args, frameManifest)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        console.error(`error: ${message}`)
        // Exit code 6 — distinct from `2` (MP4 source) so an
        // operator skimming the workflow run can tell which path
        // failed without digging into the log.
        exitCode = 6
        return exitCode
      }

      // Incremental is the default for frame sequences: encode only
      // the changed chunks and recycle the rest. Any failure — or a
      // missing prior manifest / un-derivable grid — falls through to
      // the full-encode path below, so a bug can at worst reproduce
      // today's behavior.
      try {
        publishedIncrementally = await runFramesIncremental(
          args,
          r2Config,
          serverEnv,
          framesDir,
          frameManifest,
          dataEncoded,
          playbackFps ?? OUTPUT_FRAME_RATE,
        )
      } catch (err) {
        console.error(
          `[transcode] incremental encode failed — falling back to full encode: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        )
        publishedIncrementally = false
      }

      // ffmpeg's image-sequence demuxer reads `framesDir/%05d.png`
      // (or .jpg / .webp) and treats each numbered frame as one
      // input frame at the declared `-framerate`. The `-r 30` on
      // each output rendition then keeps the encode at the
      // catalog-wide 30 fps invariant.
      ffmpegInputPath = join(framesDir, `%05d.${args.frameExtension}`)
      // Same rate the incremental path uses, or the two disagree and
      // a fallback silently re-times the dataset.
      ffmpegInputArgs = ['-framerate', String(playbackFps ?? OUTPUT_FRAME_RATE)]
    }

    // Full-encode path. Skipped when the frames branch already
    // published incrementally (it wrote the same per-upload
    // `master.m3u8`, so the `data_ref` contract below is identical).
    if (!publishedIncrementally) {
      console.error(`[transcode] encoding ${ffmpegInputPath} → ${outputDir}`)
      const encodeStart = Date.now()
      const encoded = await encodeHls({
        inputPath: ffmpegInputPath,
        outputDir,
        ffmpegBin: args.ffmpegBin ?? undefined,
        onProgress: line => process.stderr.write(`[ffmpeg] ${line}\n`),
        inputArgs: ffmpegInputArgs,
        // Image sequences are silent — skip the audio probe (which
        // would fail against the image-sequence pattern anyway) and
        // tell `buildFfmpegArgs` to omit the audio mapping. MP4
        // sources keep the auto-detect default.
        hasAudio: args.sourceKind === 'frames' ? false : undefined,
        dataEncoded,
      })
      console.error(
        `[transcode] encode done in ${Date.now() - encodeStart} ms; ${encoded.files.length} files`,
      )

      // 4. Upload bundle to a per-upload-id prefix. Scoping by
      //    upload_id means a re-upload to an already-published row
      //    lands in a fresh prefix without overwriting the bundle
      //    the public manifest is still serving — the
      //    `/transcode-complete` route swaps `data_ref` atomically
      //    when this script finishes. Fix for PR #112 Copilot #15.
      const bundlePrefix = `videos/${args.datasetId}/${args.uploadId}`
      console.error(`[transcode] uploading bundle → r2://${bundlePrefix}/`)
      const uploadStart = Date.now()
      const uploaded = await uploadHlsBundle(r2Config, outputDir, bundlePrefix, {
        onProgress: info =>
          console.error(`[r2] PUT ${info.key} (${info.bytes} B; ${info.done}/${info.total})`),
      })
      console.error(
        `[transcode] upload done in ${Date.now() - uploadStart} ms; ${uploaded.totalBytes} bytes total`,
      )
    }

    // 5. POST transcode-complete. The server constructs the
    //    expected data_ref from (route id + upload id) and
    //    refuses any mismatch — we don't pass it.
    console.error(
      `[transcode] POST transcode-complete dataset=${args.datasetId} upload=${args.uploadId}`,
    )
    await postTranscodeComplete(serverEnv, args.datasetId, args.uploadId, args.sourceDigest)
    console.error('[transcode] done — row updated, transcoding cleared')
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error(`error: ${message}`)
    // Map error type to exit code; default to 5 (PATCH) since that's
    // the trailing step and the most ambiguous failure point.
    if (message.includes('R2 GET') || message.includes('digest mismatch')) exitCode = 2
    else if (message.includes('FfmpegError') || message.toLowerCase().includes('ffmpeg')) exitCode = 3
    else if (message.includes('uploadHlsBundle') || message.includes('R2UploadError')) exitCode = 4
    else if (message.includes('transcode-complete')) exitCode = 5
    else exitCode = 3
  } finally {
    if (exitCode === 0 || args.cleanupOnFailure) {
      try {
        rmSync(args.workdir, { recursive: true, force: true })
      } catch {
        /* best-effort */
      }
    } else {
      console.error(`[transcode] keeping workdir at ${args.workdir} for post-mortem`)
    }
  }
  return exitCode
}

// Only run when invoked directly (e.g. `tsx cli/transcode-from-dispatch.ts`
// from the GHA workflow). Tests import named helpers and shouldn't
// trigger the side-effecting pipeline at module load.
const invokedDirectly =
  typeof process.argv[1] === 'string' &&
  import.meta.url === `file://${process.argv[1]}`
if (invokedDirectly) {
  void main().then(code => process.exit(code))
}

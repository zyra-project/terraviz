// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Content-addressed frame store helpers, runner side
 * (`docs/INCREMENTAL_FRAME_UPLOAD_PLAN.md`).
 *
 * Frames live at the shared key
 * `videos/{datasetId}/frames/sha256/{hex}.{ext}` — keyed by the SHA-256
 * of their bytes, the same digest the publisher records in
 * `source_filenames.json`. The transcode resolves each frame to
 * download by digest (not a per-upload index), the publish path HEAD-
 * skips keys already present, and the mark-and-sweep GC prunes frames
 * no live upload references — exactly mirroring the HLS *segment* store
 * (`cli/lib/hls-incremental.ts`). The server-side equivalent of these
 * builders is `buildContentAddressedFrameKey` /
 * `buildFramesContentPrefix` in `functions/api/v1/_lib/r2-store.ts`;
 * the two must agree byte-for-byte.
 */

/** ULID shape (Crockford base32, 26 chars) — the same alphabet the
 *  server's `assertUlid` enforces. Kept local so this module stays
 *  dependency-free. */
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/

/** 64-char lowercase hex of a `sha256:<hex>` (or bare hex) digest, or
 *  null when it doesn't look like a SHA-256. */
export function frameHexFromDigest(digest: string): string | null {
  const hex = digest.replace(/^sha256:/, '')
  return /^[0-9a-f]{64}$/.test(hex) ? hex : null
}

/** Shared content-addressed key for a frame:
 *  `videos/{datasetId}/frames/sha256/{hex}.{ext}`. Throws on a
 *  malformed datasetId, digest, or extension — callers pass
 *  manifest-validated values, so a throw means a real desync, not user
 *  input. The validation matches the server's
 *  `buildContentAddressedFrameKey` so the two agree on which inputs are
 *  rejected, not just on the bytes a valid input produces. */
export function frameContentKey(datasetId: string, digest: string, ext: string): string {
  if (!ULID_RE.test(datasetId)) throw new Error(`frame-store: datasetId must be a ULID, got "${datasetId}"`)
  const hex = frameHexFromDigest(digest)
  if (!hex) throw new Error(`frame-store: bad digest "${digest}"`)
  if (!/^[a-z0-9]+$/.test(ext)) throw new Error(`frame-store: bad extension "${ext}"`)
  return `${frameStorePrefix(datasetId)}${hex}.${ext}`
}

/** Shared content-addressed key for one frame of a volume atlas:
 *  `videos/{datasetId}/volume-frames/sha256/{hex}.{ext}`, the server's
 *  `buildVolumeFrameKey`. A directory apart from the companion's
 *  `frames/sha256/`, which `frameStorePrefix` scopes the frame GC to,
 *  so the GC never sees an atlas frame. Same validation as
 *  `frameContentKey`. */
export function volumeFrameKey(datasetId: string, digest: string, ext: string): string {
  if (!ULID_RE.test(datasetId)) throw new Error(`frame-store: datasetId must be a ULID, got "${datasetId}"`)
  const hex = frameHexFromDigest(digest)
  if (!hex) throw new Error(`frame-store: bad digest "${digest}"`)
  if (!/^[a-z0-9]+$/.test(ext)) throw new Error(`frame-store: bad extension "${ext}"`)
  return `videos/${datasetId}/volume-frames/sha256/${hex}.${ext}`
}

/** Prefix holding all content-addressed frames for a dataset:
 *  `videos/{datasetId}/frames/sha256/` (trailing slash). Scopes the
 *  GC's R2 list to exactly the frame objects. Throws on a non-ULID
 *  datasetId (parity with the server's `buildFramesContentPrefix`), so
 *  a bad id can't silently list the wrong prefix. */
export function frameStorePrefix(datasetId: string): string {
  if (!ULID_RE.test(datasetId)) throw new Error(`frame-store: datasetId must be a ULID, got "${datasetId}"`)
  return `videos/${datasetId}/frames/sha256/`
}

/** Extract the `{hex}` from a content-addressed frame key (the value
 *  the GC's R2 list yields), or null when the key isn't one. An atlas
 *  frame's key (`volume-frames/`) is not one: the slash before
 *  `frames/` is what keeps the two stores apart. */
export function frameHexFromKey(key: string): string | null {
  const m = /\/frames\/sha256\/([0-9a-f]{64})\.[a-z0-9]+$/.exec(key)
  return m ? m[1] : null
}

/** Prefix holding all of a dataset's volume atlas frames:
 *  `videos/{datasetId}/volume-frames/sha256/` (trailing slash), the
 *  atlas GC's list scope, as `frameStorePrefix` is the companion's.
 *  Throws on a non-ULID datasetId. */
export function volumeFrameStorePrefix(datasetId: string): string {
  if (!ULID_RE.test(datasetId)) throw new Error(`frame-store: datasetId must be a ULID, got "${datasetId}"`)
  return `videos/${datasetId}/volume-frames/sha256/`
}

/** Extract the `{hex}` from an atlas frame's key, or null when the key
 *  isn't one. */
export function volumeFrameHexFromKey(key: string): string | null {
  const m = /\/volume-frames\/sha256\/([0-9a-f]{64})\.[a-z0-9]+$/.exec(key)
  return m ? m[1] : null
}

/**
 * The key of the `source_filenames.json` manifest behind the atlas a
 * `volume_ref` names, when it names one this node encoded:
 * `r2:videos/{datasetId}/{uploadId}/master.m3u8` gives
 * `uploads/{datasetId}/{uploadId}/source_filenames.json`, the server's
 * `buildFrameSourceFilenamesKey`, which the transcode leaves in place.
 * Null for any other ref (none, a `url:` link, another dataset's
 * bundle), which leaves the atlas GC no prior window to keep.
 */
export function atlasManifestKey(datasetId: string, volumeRef: string | null | undefined): string | null {
  if (!ULID_RE.test(datasetId) || !volumeRef) return null
  const m = /^r2:videos\/([0-9A-HJKMNP-TV-Z]{26})\/([0-9A-HJKMNP-TV-Z]{26})\/master\.m3u8$/.exec(volumeRef)
  if (!m || m[1] !== datasetId) return null
  return `uploads/${datasetId}/${m[2]}/source_filenames.json`
}

/**
 * Pure mark-and-sweep selection: given every hex currently in the
 * store and the digests referenced by the live + previous manifests
 * (the grace window), return the orphan hexes safe to delete.
 *
 * Keeping the previous upload's frames as well as the current one's
 * gives in-flight readers on the prior bundle a one-run grace window,
 * matching the HLS segment GC (`pruneSegments`).
 */
export function selectFrameOrphans(
  allHexes: readonly string[],
  keepDigests: readonly string[],
): string[] {
  const keep = new Set<string>()
  for (const d of keepDigests) {
    const hex = frameHexFromDigest(d)
    if (hex) keep.add(hex)
  }
  return allHexes.filter(hex => !keep.has(hex))
}

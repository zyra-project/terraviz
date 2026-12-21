// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Tests for `cli/lib/frames-publish.ts` — publishing a runner's
 * padded frame directory as an image-sequence asset
 * (`docs/ZYRA_INTEGRATION_PLAN.md` §Real-time frame store, stage 3).
 *
 * Coverage:
 *   - `hashFramesDir`: sorts + hashes frames, derives a uniform
 *     mime, rejects empty dirs and mixed extensions.
 *   - `buildSourceFilenames`: the `[{index,filename,digest}]`
 *     manifest + its SHA-256 (the byte-exact contract the transcode
 *     re-verifies).
 *   - `publishFrameSequence`: drives a stubbed TerravizClient
 *     through init → per-frame PUT → manifest PUT → complete, and
 *     honours the mock-mode skip.
 */

import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildSourceFilenames,
  CompleteRefusedError,
  hashFramesDir,
  publishFrameSequence,
  type FrameDigest,
} from './frames-publish'
import type { TerravizClient } from './client'

function tmpFrames(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'fpub-'))
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content)
  }
  return dir
}

function sha256Hex(s: string): string {
  return createHash('sha256').update(s).digest('hex')
}

describe('hashFramesDir', () => {
  it('hashes frames in sorted order with a uniform mime', async () => {
    const dir = tmpFrames({
      'f_20240108.png': 'b',
      'f_20240101.png': 'a',
    })
    const result = await hashFramesDir(dir)
    expect(result.mime).toBe('image/png')
    expect(result.totalSize).toBe(2)
    expect(result.frames.map(f => f.filename)).toEqual(['f_20240101.png', 'f_20240108.png'])
    expect(result.frames[0].digest).toBe(`sha256:${sha256Hex('a')}`)
  })

  it('maps jpg/jpeg to image/jpeg', async () => {
    const result = await hashFramesDir(tmpFrames({ 'a.jpg': 'x', 'b.jpeg': 'y' }))
    expect(result.mime).toBe('image/jpeg')
  })

  it('throws on an empty directory', async () => {
    await expect(hashFramesDir(tmpFrames({}))).rejects.toThrow(/no frames/)
  })

  it('throws on mixed frame mime types', async () => {
    await expect(hashFramesDir(tmpFrames({ 'a.png': 'x', 'b.jpg': 'y' }))).rejects.toThrow(/mixed/)
  })
})

describe('buildSourceFilenames', () => {
  it('builds the canonical [{index,filename,digest}] manifest + digest', () => {
    const frames: FrameDigest[] = [
      { filename: 'a.png', digest: 'sha256:aa', size: 1 },
      { filename: 'b.png', digest: 'sha256:bb', size: 1 },
    ]
    const { json, digest } = buildSourceFilenames(frames)
    expect(JSON.parse(json)).toEqual([
      { index: 0, filename: 'a.png', digest: 'sha256:aa' },
      { index: 1, filename: 'b.png', digest: 'sha256:bb' },
    ])
    // The digest is the SHA-256 of the exact bytes — the contract
    // the transcode runner re-verifies.
    expect(digest).toBe(`sha256:${sha256Hex(json)}`)
  })
})

/** Minimal stub of the TerravizClient surface publishFrameSequence
 *  touches, recording calls for assertions. */
function makeStubClient(
  opts: {
    mock?: boolean
    onUpload?: (url: string) => { ok: boolean; status: number; message?: string }
    /** One answer for every /complete, or a list taken in turn (the
     *  last repeats). */
    complete?: unknown
  } = {},
) {
  const calls = {
    init: [] as unknown[],
    putUrls: [] as string[],
    complete: [] as Array<[string, string]>,
  }
  const client = {
    initImageSequenceUpload: (datasetId: string, body: unknown) => {
      calls.init.push(body)
      const frames = (body as { frames: FrameDigest[] }).frames
      return Promise.resolve({
        ok: true,
        status: 201,
        body: {
          upload_id: 'UPLOAD01',
          kind: 'data',
          target: 'r2',
          // Mirror the real init: content-addressed per-frame keys
          // derived from each frame's digest
          // (videos/{dataset}/frames/sha256/{hex}.{ext}), so the
          // dedupe `exists` gate is exercised against the real key
          // shape, not the legacy per-upload index path.
          frames: frames.map((f, index) => ({
            filename: f.filename,
            index,
            method: 'PUT',
            url: `https://r2.example/frames/${index}`,
            headers: {},
            key: `videos/${datasetId}/frames/sha256/${f.digest.replace(/^sha256:/, '')}.png`,
          })),
          source_filenames: {
            method: 'PUT',
            url: 'https://r2.example/source_filenames.json',
            headers: {},
            key: `uploads/${datasetId}/UPLOAD01/source_filenames.json`,
          },
          expires_at: '2030-01-01T00:00:00Z',
          mock: opts.mock ?? false,
        },
      })
    },
    uploadBytes: (_target: string, url: string) => {
      calls.putUrls.push(url)
      return Promise.resolve(opts.onUpload?.(url) ?? { ok: true, status: 200 })
    },
    completeAssetUpload: (datasetId: string, uploadId: string) => {
      calls.complete.push([datasetId, uploadId])
      const answers = Array.isArray(opts.complete) ? opts.complete : [opts.complete]
      const answer = answers[Math.min(calls.complete.length, answers.length) - 1]
      return Promise.resolve(answer ?? { ok: true, status: 200, body: {} })
    },
  } as unknown as TerravizClient
  return { client, calls }
}

describe('publishFrameSequence', () => {
  it('inits, PUTs every frame + the manifest, then completes', async () => {
    const dir = tmpFrames({ 'f_1.png': 'a', 'f_2.png': 'b', 'f_3.png': 'c' })
    const { client, calls } = makeStubClient()
    const result = await publishFrameSequence(client, 'DATASET01', dir, { concurrency: 1 })

    expect(result).toMatchObject({ uploadId: 'UPLOAD01', frameCount: 3, uploaded: 3, reused: 0, mock: false })
    expect(result.digests).toHaveLength(3)
    expect(result.digests.every(d => /^sha256:[0-9a-f]{64}$/.test(d))).toBe(true)
    // 3 frame PUTs + 1 manifest PUT.
    expect(calls.putUrls).toHaveLength(4)
    expect(calls.putUrls).toContain('https://r2.example/source_filenames.json')
    expect(calls.complete).toEqual([['DATASET01', 'UPLOAD01']])
    // The init body carried the frames with digests + the manifest digest.
    const initBody = calls.init[0] as { frames: FrameDigest[]; source_filenames_digest: string }
    expect(initBody.frames.map(f => f.filename)).toEqual(['f_1.png', 'f_2.png', 'f_3.png'])
    expect(initBody.source_filenames_digest).toMatch(/^sha256:[0-9a-f]{64}$/)
  })

  it('skips frames whose content-addressed key already exists (dedupe)', async () => {
    const dir = tmpFrames({ 'f_1.png': 'a', 'f_2.png': 'b', 'f_3.png': 'c' })
    const { client, calls } = makeStubClient()
    // The stub keys frames content-addressed at
    // videos/DATASET01/frames/sha256/{sha256(content)}.png; pretend the
    // first two frames' bytes ('a', 'b') already live in R2, only 'c' is
    // new.
    const caKey = (content: string) =>
      `videos/DATASET01/frames/sha256/${sha256Hex(content)}.png`
    const present = new Set([caKey('a'), caKey('b')])
    const result = await publishFrameSequence(client, 'DATASET01', dir, {
      concurrency: 1,
      exists: (key: string) => Promise.resolve(present.has(key)),
    })

    expect(result).toMatchObject({ frameCount: 3, uploaded: 1, reused: 2 })
    // Only the 1 new frame PUT + the manifest PUT (manifest is never
    // deduped) = 2 calls.
    expect(calls.putUrls).toHaveLength(2)
    expect(calls.putUrls).toContain('https://r2.example/source_filenames.json')
    expect(calls.complete).toEqual([['DATASET01', 'UPLOAD01']])
  })

  it('uploads on a HEAD failure (best-effort gate never blocks the publish)', async () => {
    const dir = tmpFrames({ 'f_1.png': 'a' })
    const { client, calls } = makeStubClient()
    const result = await publishFrameSequence(client, 'DATASET01', dir, {
      concurrency: 1,
      exists: () => Promise.reject(new Error('HEAD blew up')),
    })
    // The throwing gate is swallowed → the frame is uploaded anyway.
    expect(result).toMatchObject({ uploaded: 1, reused: 0 })
    expect(calls.putUrls).toHaveLength(2) // frame + manifest
  })

  it('skips the byte PUTs in mock mode but still completes', async () => {
    const dir = tmpFrames({ 'f_1.png': 'a' })
    const { client, calls } = makeStubClient({ mock: true })
    const result = await publishFrameSequence(client, 'DATASET01', dir)

    expect(result.mock).toBe(true)
    expect(calls.putUrls).toHaveLength(0)
    expect(calls.complete).toEqual([['DATASET01', 'UPLOAD01']])
  })

  it('retries a transient 500 PUT and succeeds (R2 InternalError)', async () => {
    const dir = tmpFrames({ 'f_1.png': 'a' })
    const failedOnce = new Set<string>()
    const { client, calls } = makeStubClient({
      onUpload: url => {
        if (!failedOnce.has(url)) {
          failedOnce.add(url)
          return { ok: false, status: 500, message: 'InternalError' }
        }
        return { ok: true, status: 200 }
      },
    })
    const result = await publishFrameSequence(client, 'DATASET01', dir, { concurrency: 1, retryDelayMs: 0 })
    expect(result.frameCount).toBe(1)
    // frame PUT (1 fail + 1 ok) + manifest PUT (1 fail + 1 ok) = 4 calls.
    expect(calls.putUrls).toHaveLength(4)
  })

  it('gives up after putAttempts on a persistent 5xx and reports the attempt count', async () => {
    const dir = tmpFrames({ 'f_1.png': 'a' })
    const { client } = makeStubClient({ onUpload: () => ({ ok: false, status: 503, message: 'unavailable' }) })
    await expect(
      publishFrameSequence(client, 'DATASET01', dir, { concurrency: 1, putAttempts: 3, retryDelayMs: 0 }),
    ).rejects.toThrow(/after 3 attempt\(s\)/)
  })

  it('does not retry a deterministic 4xx', async () => {
    const dir = tmpFrames({ 'f_1.png': 'a' })
    const { client, calls } = makeStubClient({ onUpload: () => ({ ok: false, status: 403, message: 'forbidden' }) })
    await expect(
      publishFrameSequence(client, 'DATASET01', dir, { concurrency: 1, putAttempts: 4, retryDelayMs: 0 }),
    ).rejects.toThrow(/\(403\).*after 1 attempt/)
    expect(calls.putUrls).toHaveLength(1) // one attempt, no retry
  })

  it('clamps a stray putAttempts: 0 up to a single attempt', async () => {
    const dir = tmpFrames({ 'f_1.png': 'a' })
    const { client, calls } = makeStubClient({ onUpload: () => ({ ok: false, status: 500, message: 'x' }) })
    await expect(
      publishFrameSequence(client, 'DATASET01', dir, { concurrency: 1, putAttempts: 0, retryDelayMs: 0 }),
    ).rejects.toThrow(/after 1 attempt/)
    expect(calls.putUrls).toHaveLength(1) // clamped to 1, not 0
  })

  it("uploads a volume atlas as kind 'volume'", async () => {
    const dir = tmpFrames({ 'a_f0.png': 'a', 'a_f1.png': 'b' })
    const { client, calls } = makeStubClient()
    const result = await publishFrameSequence(client, 'DATASET01', dir, { concurrency: 1, kind: 'volume' })
    expect(result.frameCount).toBe(2)
    expect((calls.init[0] as { kind: string; mime: string })).toMatchObject({ kind: 'volume', mime: 'image/png' })
  })

  it('defaults to the dataset\'s own frames', async () => {
    const { client, calls } = makeStubClient()
    await publishFrameSequence(client, 'DATASET01', tmpFrames({ 'f_1.png': 'a' }), { concurrency: 1 })
    expect((calls.init[0] as { kind: string }).kind).toBe('data')
  })

  it('refuses a volume atlas that is not PNG before minting anything', async () => {
    const { client, calls } = makeStubClient()
    await expect(
      publishFrameSequence(client, 'DATASET01', tmpFrames({ 'a.jpg': 'a' }), { kind: 'volume' }),
    ).rejects.toThrow(/PNG sequence/)
    expect(calls.init).toHaveLength(0)
  })

  it("carries the node's refusals from a failed complete", async () => {
    // An atlas's /complete re-plans it against the row, so its refusal
    // names the rule; the error must say which.
    const { client } = makeStubClient({
      complete: {
        ok: false,
        status: 409,
        error: 'http_error',
        errors: [{ field: 'frames', code: 'volume_duration', message: 'too short' }],
      },
    })
    await expect(
      publishFrameSequence(client, 'DATASET01', tmpFrames({ 'f_1.png': 'a' }), { concurrency: 1, kind: 'volume' }),
    ).rejects.toThrow(/complete failed \(409\).*\[frames:volume_duration\]/)
  })

  it('retries a complete that failed on the network or a 5xx', async () => {
    const { client, calls } = makeStubClient({
      complete: [
        { ok: false, status: 0, error: 'network_error' },
        { ok: false, status: 502, error: 'http_error' },
        { ok: true, status: 202, body: {} },
      ],
    })
    const result = await publishFrameSequence(client, 'DATASET01', tmpFrames({ 'f_1.png': 'a' }), {
      concurrency: 1,
      completeDelayMs: 0,
    })
    expect(result.uploadId).toBe('UPLOAD01')
    expect(calls.complete).toHaveLength(3)
  })

  it('gives up on a 5xx after its attempts', async () => {
    const { client, calls } = makeStubClient({ complete: { ok: false, status: 503, error: 'http_error' } })
    await expect(
      publishFrameSequence(client, 'DATASET01', tmpFrames({ 'f_1.png': 'a' }), {
        concurrency: 1,
        completeAttempts: 2,
        completeDelayMs: 0,
      }),
    ).rejects.toThrow(/complete failed \(503\)/)
    expect(calls.complete).toHaveLength(2)
  })

  it('refuses a 4xx at once, with what the caller needs to tell refusals apart', async () => {
    const envelope = { error: 'volume_upload_superseded', volume_atlas_state: 'superseded' }
    const { client, calls } = makeStubClient({
      complete: { ok: false, status: 409, error: 'volume_upload_superseded', envelope },
    })
    const err = await publishFrameSequence(client, 'DATASET01', tmpFrames({ 'f_1.png': 'a' }), {
      concurrency: 1,
      kind: 'volume',
      completeDelayMs: 0,
    }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(CompleteRefusedError)
    const refused = err as CompleteRefusedError
    expect(refused).toMatchObject({ status: 409, code: 'volume_upload_superseded', uploadId: 'UPLOAD01', envelope })
    expect(refused.digests).toEqual([`sha256:${sha256Hex('a')}`])
    expect(calls.complete).toHaveLength(1)
  })
})

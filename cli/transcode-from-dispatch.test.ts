// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Unit tests for `cli/transcode-from-dispatch.ts`.
 *
 * The script itself drives the full transcode pipeline against a
 * real ffmpeg + R2 + publisher API — that's an end-to-end test
 * that lives on the GHA workflow runner, not in vitest. These
 * tests pin the two parts that are pure logic: the argv parser
 * and the env loader. Everything else is a wrapper around the
 * already-tested helpers in `cli/lib/`.
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encodeHls, segmentSecondsFor, volumeAtlasRendition } from './lib/ffmpeg-hls'
import {
  atlasEncodeProblem,
  atlasMasterPlaylist,
  atlasPngProblem,
  compareCopy,
  ffprobeBeside,
  h264CodecFromAnnexB,
  h264StartFromTs,
  isCloudflareChallenge,
  loadServerEnv,
  parseArgs,
  postTranscodeComplete,
  postTranscodeFailed,
  readsAsNeighbour,
  sampledMae,
  shown,
  writeAtlasMaster,
} from './transcode-from-dispatch'

const GOOD_DS = '01HXAAAAAAAAAAAAAAAAAAAAAA'
const GOOD_UP = '01HYAAAAAAAAAAAAAAAAAAAAAA'
// Source key embeds BOTH ids (PR #112 Copilot 3pd-followup —
// the prior one-level layout would let a workflow encode the
// wrong upload's bytes for a given dataset, since the key
// didn't carry the upload id).
const GOOD_KEY = `uploads/${GOOD_DS}/${GOOD_UP}/source.mp4`
const GOOD_DIGEST = 'sha256:' + 'a'.repeat(64)

describe('parseArgs', () => {
  it('parses a well-formed argv', () => {
    const r = parseArgs([
      `--dataset-id=${GOOD_DS}`,
      `--upload-id=${GOOD_UP}`,
      `--source-key=${GOOD_KEY}`,
      `--source-digest=${GOOD_DIGEST}`,
    ])
    expect('error' in r).toBe(false)
    if ('error' in r) return
    expect(r.datasetId).toBe(GOOD_DS)
    expect(r.uploadId).toBe(GOOD_UP)
    expect(r.sourceDigest).toBe(GOOD_DIGEST)
    expect(r.workdir).toBe(`/tmp/terraviz-transcode/${GOOD_DS}-${GOOD_UP}`)
    expect(r.cleanupOnFailure).toBe(false)
    // Default source-kind is 'video' — the existing GHA workflow
    // doesn't carry `--source-kind` for legacy MP4 dispatches.
    expect(r.sourceKind).toBe('video')
    if (r.sourceKind !== 'video') return
    expect(r.sourceKey).toBe(GOOD_KEY)
  })

  it('rejects a malformed dataset id', () => {
    const r = parseArgs([
      `--dataset-id=not-a-ulid`,
      `--upload-id=${GOOD_UP}`,
      `--source-key=${GOOD_KEY}`,
      `--source-digest=${GOOD_DIGEST}`,
    ])
    expect('error' in r).toBe(true)
    if ('error' in r) {
      expect(r.error).toMatch(/dataset-id/)
    }
  })

  it('quotes a rejected value, so a newline cannot start a workflow command', () => {
    const forged = 'x\n::error::forged\r::warning::also'
    const cases: string[][] = [
      [`--dataset-id=${forged}`],
      [`--dataset-id=${GOOD_DS}`, `--upload-id=${forged}`],
      [`--dataset-id=${GOOD_DS}`, `--upload-id=${GOOD_UP}`, `--source-digest=${forged}`],
      [`--dataset-id=${GOOD_DS}`, `--upload-id=${GOOD_UP}`, `--source-digest=${GOOD_DIGEST}`,
        `--source-kind=${forged}`],
      [`--dataset-id=${GOOD_DS}`, `--upload-id=${GOOD_UP}`, `--source-digest=${GOOD_DIGEST}`,
        `--source-key=${forged}`],
      [`--dataset-id=${GOOD_DS}`, `--upload-id=${GOOD_UP}`, `--source-digest=${GOOD_DIGEST}`,
        '--source-kind=frames', `--frame-count=${forged}`],
      [`--dataset-id=${GOOD_DS}`, `--upload-id=${GOOD_UP}`, `--source-digest=${GOOD_DIGEST}`,
        '--source-kind=frames', '--frame-count=3', `--frame-extension=${forged}`],
    ]
    for (const argv of cases) {
      const r = parseArgs(argv)
      expect('error' in r).toBe(true)
      if (!('error' in r)) continue
      expect(r.error).not.toMatch(/[\r\n]/)
      expect(r.error).toContain(JSON.stringify(forged))
    }
  })

  it('breaks a legacy ##[ command opener in a rejected value', () => {
    const forged = 'x##[error]forged'
    const r = parseArgs([`--dataset-id=${forged}`])
    expect('error' in r).toBe(true)
    if (!('error' in r)) return
    expect(r.error).not.toContain('##[')
    expect(r.error).toContain('##\\[error]forged')
  })

  it('shows a missing value as (missing) and breaks every ##[ opener', () => {
    expect(shown(null)).toBe('(missing)')
    expect(shown('##[a]##[b]')).toBe('"##\\[a]##\\[b]"')
  })

  it('rejects a malformed upload id', () => {
    const r = parseArgs([
      `--dataset-id=${GOOD_DS}`,
      `--upload-id=not-a-ulid`,
      `--source-key=${GOOD_KEY}`,
      `--source-digest=${GOOD_DIGEST}`,
    ])
    expect('error' in r).toBe(true)
    if ('error' in r) {
      expect(r.error).toMatch(/upload-id/)
    }
  })

  it('rejects a source key outside the uploads/ namespace', () => {
    const r = parseArgs([
      `--dataset-id=${GOOD_DS}`,
      `--upload-id=${GOOD_UP}`,
      `--source-key=datasets/${GOOD_DS}/by-digest/sha256/abc/asset.mp4`,
      `--source-digest=${GOOD_DIGEST}`,
    ])
    expect('error' in r).toBe(true)
    if ('error' in r) {
      expect(r.error).toMatch(/source-key/)
    }
  })

  it('rejects a source key in the obsolete one-level layout', () => {
    // Pre-3pd-review3/A wrote `uploads/{dataset}/source.mp4` —
    // accepting that here would let a re-upload race against
    // itself (no per-upload prefix). The shape changed but a
    // misconfigured workflow could still try to call the runner
    // with the old layout. PR #112 Copilot 3pd-followup.
    const r = parseArgs([
      `--dataset-id=${GOOD_DS}`,
      `--upload-id=${GOOD_UP}`,
      `--source-key=uploads/${GOOD_DS}/source.mp4`,
      `--source-digest=${GOOD_DIGEST}`,
    ])
    expect('error' in r).toBe(true)
    if ('error' in r) {
      expect(r.error).toMatch(/source-key/)
    }
  })

  it('rejects a source key whose dataset id segment doesn’t match --dataset-id', () => {
    // A misrouted dispatch could carry a key that's well-formed
    // but for a different dataset; without this check the runner
    // would happily encode the wrong bytes.
    const otherDs = '01HZAAAAAAAAAAAAAAAAAAAAAA'
    const r = parseArgs([
      `--dataset-id=${GOOD_DS}`,
      `--upload-id=${GOOD_UP}`,
      `--source-key=uploads/${otherDs}/${GOOD_UP}/source.mp4`,
      `--source-digest=${GOOD_DIGEST}`,
    ])
    expect('error' in r).toBe(true)
    if ('error' in r) {
      expect(r.error).toContain(GOOD_DS)
    }
  })

  it('rejects a source key whose upload id segment doesn’t match --upload-id', () => {
    const otherUp = '01HZAAAAAAAAAAAAAAAAAAAAAA'
    const r = parseArgs([
      `--dataset-id=${GOOD_DS}`,
      `--upload-id=${GOOD_UP}`,
      `--source-key=uploads/${GOOD_DS}/${otherUp}/source.mp4`,
      `--source-digest=${GOOD_DIGEST}`,
    ])
    expect('error' in r).toBe(true)
    if ('error' in r) {
      expect(r.error).toContain(GOOD_UP)
    }
  })

  it('rejects a malformed digest', () => {
    const r = parseArgs([
      `--dataset-id=${GOOD_DS}`,
      `--upload-id=${GOOD_UP}`,
      `--source-key=${GOOD_KEY}`,
      `--source-digest=md5:abcdef`,
    ])
    expect('error' in r).toBe(true)
  })

  it('respects --workdir and --cleanup-on-failure', () => {
    const r = parseArgs([
      `--dataset-id=${GOOD_DS}`,
      `--upload-id=${GOOD_UP}`,
      `--source-key=${GOOD_KEY}`,
      `--source-digest=${GOOD_DIGEST}`,
      `--workdir=/var/transcode`,
      '--cleanup-on-failure',
    ])
    if ('error' in r) throw new Error(r.error)
    expect(r.workdir).toBe('/var/transcode')
    expect(r.cleanupOnFailure).toBe(true)
  })

  // Phase 3pf image-sequence dispatch shape.

  it('parses --source-kind=frames with frame-count + frame-extension', () => {
    const r = parseArgs([
      `--dataset-id=${GOOD_DS}`,
      `--upload-id=${GOOD_UP}`,
      `--source-kind=frames`,
      `--frame-count=240`,
      `--frame-extension=png`,
      `--source-digest=${GOOD_DIGEST}`,
    ])
    if ('error' in r) throw new Error(r.error)
    expect(r.sourceKind).toBe('frames')
    if (r.sourceKind !== 'frames') return
    expect(r.frameCount).toBe(240)
    expect(r.frameExtension).toBe('png')
    // No --source-key required on the frames path — the runner
    // reconstructs the per-frame keys from datasetId + uploadId
    // + frameCount + frameExtension.
  })

  it('rejects an out-of-range frame-count', () => {
    const r = parseArgs([
      `--dataset-id=${GOOD_DS}`,
      `--upload-id=${GOOD_UP}`,
      `--source-kind=frames`,
      `--frame-count=10001`,
      `--frame-extension=png`,
      `--source-digest=${GOOD_DIGEST}`,
    ])
    expect('error' in r).toBe(true)
    if ('error' in r) expect(r.error).toMatch(/frame-count/)
  })

  it('rejects a frame-extension outside the allowlist', () => {
    const r = parseArgs([
      `--dataset-id=${GOOD_DS}`,
      `--upload-id=${GOOD_UP}`,
      `--source-kind=frames`,
      `--frame-count=240`,
      `--frame-extension=tiff`,
      `--source-digest=${GOOD_DIGEST}`,
    ])
    expect('error' in r).toBe(true)
    if ('error' in r) expect(r.error).toMatch(/frame-extension/)
  })

  it('rejects an unknown source-kind value', () => {
    const r = parseArgs([
      `--dataset-id=${GOOD_DS}`,
      `--upload-id=${GOOD_UP}`,
      `--source-kind=hologram`,
      `--source-digest=${GOOD_DIGEST}`,
    ])
    expect('error' in r).toBe(true)
    if ('error' in r) expect(r.error).toMatch(/source-kind/)
  })

  // Phase 4b-2 volume atlas dispatch shape.

  const VOLUME_ARGV = [
    `--dataset-id=${GOOD_DS}`,
    `--upload-id=${GOOD_UP}`,
    '--source-kind=frames',
    '--target=volume',
    '--frame-count=48',
    '--frame-extension=png',
    `--source-digest=${GOOD_DIGEST}`,
  ]

  it('parses --target=volume on a PNG frame sequence', () => {
    const r = parseArgs(VOLUME_ARGV)
    if ('error' in r) throw new Error(r.error)
    expect(r.sourceKind).toBe('frames')
    if (r.sourceKind !== 'frames') return
    expect(r.volume).toBe(true)
    expect(r.frameCount).toBe(48)
  })

  it('defaults --target to data, so the companion path is unchanged', () => {
    const r = parseArgs(VOLUME_ARGV.filter(a => a !== '--target=volume'))
    if ('error' in r) throw new Error(r.error)
    if (r.sourceKind !== 'frames') throw new Error('frames')
    expect(r.volume).toBe(false)
  })

  it('refuses --target=volume on an MP4 source or a non-PNG sequence, and an unknown target', () => {
    const mp4 = parseArgs([
      `--dataset-id=${GOOD_DS}`, `--upload-id=${GOOD_UP}`, `--source-key=${GOOD_KEY}`,
      `--source-digest=${GOOD_DIGEST}`, '--target=volume',
    ])
    expect('error' in mp4 && mp4.error).toMatch(/--target=volume needs --source-kind=frames/)
    const jpg = parseArgs(VOLUME_ARGV.map(a => (a === '--frame-extension=png' ? '--frame-extension=jpg' : a)))
    expect('error' in jpg && jpg.error).toMatch(/--target=volume needs --frame-extension=png/)
    const other = parseArgs(VOLUME_ARGV.map(a => (a === '--target=volume' ? '--target=x\n::error::' : a)))
    expect('error' in other && other.error).toMatch(/--target must be/)
    if ('error' in other) expect(other.error).not.toMatch(/[\r\n]/)
  })

  it('still requires --source-key on the default video path', () => {
    // No --source-kind given → defaults to 'video' → --source-key
    // becomes mandatory. The frames path skips this requirement.
    const r = parseArgs([
      `--dataset-id=${GOOD_DS}`,
      `--upload-id=${GOOD_UP}`,
      `--source-digest=${GOOD_DIGEST}`,
    ])
    expect('error' in r).toBe(true)
    if ('error' in r) expect(r.error).toMatch(/source-key/)
  })
})

describe('loadServerEnv', () => {
  const FULL_ENV = {
    TERRAVIZ_SERVER: 'https://terraviz.example.com/',
    CF_ACCESS_CLIENT_ID: 'id.access',
    CF_ACCESS_CLIENT_SECRET: 'secret',
  }

  it('strips the trailing slash from TERRAVIZ_SERVER', () => {
    const r = loadServerEnv(FULL_ENV)
    if ('error' in r) throw new Error(r.error)
    expect(r.server).toBe('https://terraviz.example.com')
  })

  it('errors when any env var is missing', () => {
    for (const key of Object.keys(FULL_ENV) as Array<keyof typeof FULL_ENV>) {
      const { [key]: _missing, ...rest } = FULL_ENV
      const r = loadServerEnv(rest)
      expect('error' in r).toBe(true)
      if ('error' in r) {
        expect(r.error).toContain(key)
      }
    }
  })

  it('trims whitespace off the server URL and both token halves', () => {
    // A GHA secret pasted with a line break is the usual source.
    // Untrimmed, the token reaches the node as a value its Access
    // comparison rejects — an opaque 403, not a config error.
    const r = loadServerEnv({
      TERRAVIZ_SERVER: '  https://terraviz.example.com/\n',
      CF_ACCESS_CLIENT_ID: 'id.access\n',
      CF_ACCESS_CLIENT_SECRET: '\tsecret\r\n',
    })
    if ('error' in r) throw new Error(r.error)
    expect(r).toEqual({
      server: 'https://terraviz.example.com',
      accessClientId: 'id.access',
      accessClientSecret: 'secret',
    })
  })

  it('treats a whitespace-only env var as missing', () => {
    const r = loadServerEnv({ ...FULL_ENV, CF_ACCESS_CLIENT_SECRET: '   ' })
    expect('error' in r).toBe(true)
    if ('error' in r) expect(r.error).toContain('CF_ACCESS_CLIENT_SECRET')
  })
})

describe('isCloudflareChallenge', () => {
  // Trimmed-but-recognisable shape of the managed-challenge HTML
  // Cloudflare actually served when the WAF intercepted a real
  // GHA run (PR #112). Keeps both markers so either-marker
  // detection round-trips.
  const CHALLENGE_BODY = `<!DOCTYPE html><html><head><title>Just a moment...</title></head>` +
    `<body><script>window._cf_chl_opt = {cType: 'managed', cZone: 'terraviz.example.com'};` +
    `var a = document.createElement('script');a.src = '/cdn-cgi/challenge-platform/h/b/orchestrate/...';` +
    `</script></body></html>`

  it('detects the managed-challenge body', () => {
    expect(isCloudflareChallenge('text/html; charset=UTF-8', CHALLENGE_BODY)).toBe(true)
  })

  it('detects on the _cf_chl_opt marker alone', () => {
    const body = '<html>window._cf_chl_opt = {};</html>'
    expect(isCloudflareChallenge('text/html', body)).toBe(true)
  })

  it('detects on the challenge-platform marker alone', () => {
    const body = '<html>a.src = "/cdn-cgi/challenge-platform/...";</html>'
    expect(isCloudflareChallenge('text/html', body)).toBe(true)
  })

  it('returns false for JSON error envelopes from the publisher API', () => {
    const body = JSON.stringify({ error: 'not_transcoding', message: 'Row is not transcoding.' })
    expect(isCloudflareChallenge('application/json; charset=utf-8', body)).toBe(false)
  })

  it('returns false when content-type is missing', () => {
    expect(isCloudflareChallenge(null, CHALLENGE_BODY)).toBe(false)
  })

  it('returns false for plain HTML without challenge markers', () => {
    expect(isCloudflareChallenge('text/html', '<html><body>Hello</body></html>')).toBe(false)
  })
})

describe('postTranscodeComplete — response validation', () => {
  // PR #112 followup: a smoke-test run on a half-deployed
  // environment (PR's preview Worker doing the upload, but the
  // workflow's TERRAVIZ_SERVER still pointing at production
  // which was on a pre-3pd main) returned a 200 with the SPA's
  // index.html for /api/v1/publish/.../transcode-complete. The
  // CLI's `res.ok` check trusted the 2xx and logged "row
  // updated, transcoding cleared" — but the route handler had
  // never run, so the dataset row stayed `transcoding=1` and
  // the publisher portal was stuck. These tests pin the new
  // content-type + body-shape checks so the same class of
  // deploy-mismatch failure surfaces as a loud error in the
  // GHA log rather than a quiet lie.
  const ENV = {
    server: 'https://terraviz.example.org',
    accessClientId: 'cf-client-id',
    accessClientSecret: 'cf-client-secret',
  }
  const DATASET = '01KRPHXAAAAAAAAAAAAAAAAAAA'
  const UPLOAD = '01KRVJHSZBQKS9CS5GFWKPEHH0'
  const DIGEST = 'sha256:' + 'a'.repeat(64)

  let fetchSpy: ReturnType<typeof vi.fn>
  beforeEach(() => {
    fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function htmlResponse(body: string, status = 200): Response {
    return new Response(body, {
      status,
      headers: { 'Content-Type': 'text/html; charset=UTF-8' },
    })
  }
  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    })
  }

  it('resolves cleanly on a 200 with the expected { dataset: ... } shape', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse({
        dataset: { id: DATASET, transcoding: null, data_ref: 'r2:videos/...' },
        idempotent: false,
      }),
    )
    await expect(postTranscodeComplete(ENV, DATASET, UPLOAD, DIGEST)).resolves.toBeUndefined()
  })

  it('resolves on the idempotent retry shape ({ dataset, idempotent: true })', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse({
        dataset: { id: DATASET, transcoding: null },
        idempotent: true,
      }),
    )
    await expect(postTranscodeComplete(ENV, DATASET, UPLOAD, DIGEST)).resolves.toBeUndefined()
  })

  it('throws when a 200 response carries text/html (deploy missing the route)', async () => {
    // The exact failure that bit a real smoke-test: Pages
    // served the SPA's index.html as a 200 fallback for the
    // unmatched API path. The old code logged success here.
    fetchSpy.mockResolvedValue(
      htmlResponse(
        '<!DOCTYPE html><html><head><title>Terraviz</title></head><body>...</body></html>',
      ),
    )
    await expect(postTranscodeComplete(ENV, DATASET, UPLOAD, DIGEST)).rejects.toThrow(
      /non-JSON content-type "text\/html/,
    )
  })

  it('throws when the 200 response body is not parseable JSON despite the header', async () => {
    fetchSpy.mockResolvedValue(
      new Response('not actually json', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    await expect(postTranscodeComplete(ENV, DATASET, UPLOAD, DIGEST)).rejects.toThrow(
      /not parseable JSON/,
    )
  })

  it('throws when the 200 JSON body is missing the dataset field', async () => {
    // A response from a wrong route handler that happens to
    // return JSON. Could be any number of misconfig scenarios
    // (a different route claimed this path, a stale build, etc.).
    fetchSpy.mockResolvedValue(jsonResponse({ unrelated: 'shape' }))
    await expect(postTranscodeComplete(ENV, DATASET, UPLOAD, DIGEST)).rejects.toThrow(
      /body shape doesn't match/,
    )
  })

  it("throws when the 200 JSON's dataset field isn't an object", async () => {
    // A 200 with `dataset: null` could come from a misbehaving
    // wrapper. Still a contract violation; should fail loud.
    fetchSpy.mockResolvedValue(jsonResponse({ dataset: null }))
    await expect(postTranscodeComplete(ENV, DATASET, UPLOAD, DIGEST)).rejects.toThrow(
      /body shape doesn't match/,
    )
  })
})

describe('postTranscodeComplete — an atlas report', () => {
  const ENV = {
    server: 'https://terraviz.example.org',
    accessClientId: 'cf-client-id',
    accessClientSecret: 'cf-client-secret',
  }
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends the codec and the encoded plan, and the ids it was given win over them', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ dataset: { id: GOOD_DS } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    vi.stubGlobal('fetch', fetchSpy)
    const encoded = { width: 4096, height: 2048, frames_per_step: 2, playback_fps: 3 }
    await postTranscodeComplete(ENV, GOOD_DS, GOOD_UP, GOOD_DIGEST, {
      codec: 'avc1.4d4033',
      encoded,
      upload_id: 'FORGED',
    })
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`${ENV.server}/api/v1/publish/datasets/${GOOD_DS}/transcode-complete`)
    expect(JSON.parse(String(init.body))).toEqual({
      codec: 'avc1.4d4033',
      encoded,
      upload_id: GOOD_UP,
      source_digest: GOOD_DIGEST,
    })
  })
})

/** A PNG's first 26 bytes: signature, IHDR length and type, size, depth, colour type. */
function pngHeader(width: number, height: number, bitDepth = 8, colourType = 0): Uint8Array {
  const out = new Uint8Array(26)
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  const view = new DataView(out.buffer)
  view.setUint32(8, 13)
  out.set([0x49, 0x48, 0x44, 0x52], 12)
  view.setUint32(16, width)
  view.setUint32(20, height)
  out[24] = bitDepth
  out[25] = colourType
  return out
}

describe('atlasPngProblem', () => {
  const PLAN = { width: 4096, height: 2048 }

  it('accepts an 8-bit grayscale PNG of the layout frame', () => {
    expect(atlasPngProblem(pngHeader(4096, 2048), PLAN)).toBeNull()
  })

  it('refuses a short read, a non-PNG and a PNG without IHDR first', () => {
    expect(atlasPngProblem(pngHeader(4096, 2048).subarray(0, 20), PLAN)).toBe('is not a PNG')
    const jpeg = pngHeader(4096, 2048)
    jpeg[0] = 0xff
    expect(atlasPngProblem(jpeg, PLAN)).toBe('is not a PNG')
    const noIhdr = pngHeader(4096, 2048)
    noIhdr.set([0x74, 0x45, 0x58, 0x74], 12)
    expect(atlasPngProblem(noIhdr, PLAN)).toBe('has no IHDR chunk first')
  })

  it('refuses a frame of another size, which the scaler would resample', () => {
    expect(atlasPngProblem(pngHeader(2048, 1024), PLAN)).toMatch(/2048x1024, not the layout's 4096x2048/)
  })

  it('refuses colour, alpha and 16-bit frames, whose luma the encoder would recompute', () => {
    expect(atlasPngProblem(pngHeader(4096, 2048, 8, 2), PLAN)).toMatch(/colour type 2/)
    expect(atlasPngProblem(pngHeader(4096, 2048, 8, 4), PLAN)).toMatch(/colour type 4/)
    expect(atlasPngProblem(pngHeader(4096, 2048, 16, 0), PLAN)).toMatch(/16 bits/)
    expect(atlasPngProblem(pngHeader(4096, 2048, 8, 3), PLAN)).toMatch(/colour type 3/)
  })

  it('reads a header that sits inside a larger buffer', () => {
    const big = new Uint8Array(64)
    big.set(pngHeader(4096, 2048), 10)
    expect(atlasPngProblem(big.subarray(10, 36), PLAN)).toBeNull()
  })
})

describe('atlasEncodeProblem', () => {
  // ffprobe's `pts,flags` lines on a 90 kHz timebase: 3000 ticks a
  // frame at 30 fps, from a non-zero start as the HLS muxer writes it.
  function packets(count: number, keyEvery: number | null, start = 132_000): string[] {
    return Array.from({ length: count }, (_, n) => {
      const key = n === 0 || (keyEvery != null && n % keyEvery === 0)
      return `${start + n * 3000},${key ? 'K__' : '___'}`
    })
  }

  it('accepts an encode that holds every atlas frame and keys every timestep', () => {
    // Six atlas frames, F=2 at 3 fps: each held 5, a timestep every 10.
    expect(atlasEncodeProblem(packets(30, 10), { heldCopies: 5, keyframeInterval: 10 }, 6)).toBeNull()
  })

  it('accepts extra keyframes, which only cost bits', () => {
    expect(atlasEncodeProblem(packets(30, 5), { heldCopies: 5, keyframeInterval: 10 }, 6)).toBeNull()
  })

  it('accepts packets in decode order, keyed by presentation time', () => {
    const lines = packets(30, 10)
    const swapped = [lines[0], lines[2], lines[1], ...lines.slice(3)]
    expect(atlasEncodeProblem(swapped, { heldCopies: 5, keyframeInterval: 10 }, 6)).toBeNull()
  })

  it('refuses an encode one frame short or long, which would drift from its companion', () => {
    expect(atlasEncodeProblem(packets(29, 10), { heldCopies: 5, keyframeInterval: 10 }, 6)).toMatch(
      /has 29 frames; 6 atlas frames held 5 each is 30/,
    )
    expect(atlasEncodeProblem(packets(31, 10), { heldCopies: 5, keyframeInterval: 10 }, 6)).toMatch(/has 31 frames/)
  })

  it('refuses an encode whose timestep starts are not keyframes', () => {
    expect(atlasEncodeProblem(packets(30, 12), { heldCopies: 5, keyframeInterval: 10 }, 6)).toBe(
      'output frame 10, the first of timestep 1, is not a keyframe',
    )
  })

  it('checks only the length when a timestep is one frame', () => {
    expect(atlasEncodeProblem(packets(30, null), { heldCopies: 15, keyframeInterval: null }, 2)).toBeNull()
  })

  it('reads an encode far longer than a call stack holds', () => {
    // 5000 atlas frames held 30 each: a spread of 150k pts into
    // Math.min would throw RangeError on Node's default stack.
    expect(atlasEncodeProblem(packets(150_000, 30), { heldCopies: 30, keyframeInterval: 30 }, 5000)).toBeNull()
  })

  it('skips the blank lines older ffprobe builds write between packets', () => {
    const lines = packets(30, 10).flatMap(l => [l, ''])
    expect(atlasEncodeProblem(lines, { heldCopies: 5, keyframeInterval: 10 }, 6)).toBeNull()
  })

  it('refuses an unreadable pts rather than counting past it', () => {
    expect(atlasEncodeProblem(['N/A,K__'], { heldCopies: 1, keyframeInterval: null }, 1)).toMatch(/unreadable pts/)
  })
})

describe('h264CodecFromAnnexB', () => {
  it("names the stream from its SPS's profile, constraint flags and level", () => {
    // An access unit delimiter, then a High 5.1 SPS (64 00 33), as x264 writes them.
    const bytes = new Uint8Array([0, 0, 0, 1, 0x09, 0xf0, 0, 0, 0, 1, 0x67, 0x64, 0x00, 0x33, 0xac, 0xd9])
    expect(h264CodecFromAnnexB(bytes)).toBe('avc1.640033')
  })

  it('answers null when there is no SPS', () => {
    expect(h264CodecFromAnnexB(new Uint8Array([0, 0, 1, 0x65, 0x88, 0x84, 0x00]))).toBeNull()
    expect(h264CodecFromAnnexB(new Uint8Array([0, 0, 1, 0x67, 0x64]))).toBeNull()
  })
})

describe('h264StartFromTs', () => {
  /** One 188-byte packet; a short payload is padded by adaptation-field stuffing. */
  function packet(pid: number, start: boolean, payload: number[]): number[] {
    const head = [0x47, (start ? 0x40 : 0) | (pid >> 8), pid & 0xff]
    if (payload.length >= 184) return [...head, 0x10, ...payload.slice(0, 184)]
    const stuffing = 183 - payload.length
    const adaptation = stuffing === 0 ? [0] : [stuffing, 0x00, ...new Array(stuffing - 1).fill(0xff)]
    return [...head, 0x30, ...adaptation, ...payload]
  }
  const CRC = [0, 0, 0, 0]
  // A pointer field of 2 (two filler bytes before the section), and a
  // program 0 entry (the network PID) before the program.
  const pat = [2, 0xff, 0xff, 0x00, 0xb0, 17, 0x00, 0x01, 0xc1, 0x00, 0x00,
    0x00, 0x00, 0xe0, 0x10, 0x00, 0x01, 0xf0, 0x00, ...CRC]
  // Three bytes of program descriptors, then an audio stream with two
  // bytes of its own before the one asked about.
  const pmt = (streamType: number) =>
    [0, 0x02, 0xb0, 28, 0x00, 0x01, 0xc1, 0x00, 0x00, 0xe1, 0x00, 0xf0, 0x03, 0x0a, 0x01, 0x00,
      0x0f, 0xe1, 0x01, 0xf0, 0x02, 0x0a, 0x00, streamType, 0xe1, 0x00, 0xf0, 0x00, ...CRC]
  const PES_HEADER = [0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 0x05, 0x21, 0, 1, 0, 1]
  const AUD = [0, 0, 0, 1, 0x09, 0xf0]
  // Filler so the SPS's start code ends one packet and its body begins the next.
  const SEI = [0, 0, 0, 1, 0x06, ...new Array(155).fill(0x55)]
  const SPS = [0, 0, 0, 1, 0x67, 0x64, 0x00, 0x33, 0xac, 0xd9]

  it('reads the first PES of the H.264 stream across packets, past its header', () => {
    const es = [...AUD, ...SEI, ...SPS]
    const pes = [...PES_HEADER, ...es]
    const ts = new Uint8Array([
      ...packet(0, true, pat),
      ...packet(0x1000, true, pmt(0x1b)),
      ...packet(0x100, true, pes.slice(0, 184)),
      ...packet(0x100, false, pes.slice(184)),
      ...packet(0x100, true, [...PES_HEADER, 0, 0, 0, 1, 0x67, 0x4d, 0x40, 0x0c]),
    ])
    expect(Array.from(h264StartFromTs(ts))).toEqual(es)
    expect(h264CodecFromAnnexB(h264StartFromTs(ts))).toBe('avc1.640033')
  })

  it('answers nothing for a segment with no H.264 stream', () => {
    const ts = new Uint8Array([
      ...packet(0, true, pat),
      ...packet(0x1000, true, pmt(0x0f)),
      ...packet(0x100, true, [...PES_HEADER, ...AUD, ...SPS]),
    ])
    expect(h264StartFromTs(ts)).toHaveLength(0)
    expect(h264StartFromTs(new Uint8Array(10))).toHaveLength(0)
  })
})

describe('atlasMasterPlaylist', () => {
  const variant = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXTINF:6.000000,',
    'segment_000.ts',
    '#EXTINF:2.000000,',
    'segment_001.ts',
    '#EXT-X-ENDLIST',
    '',
  ].join('\n')
  const sizes: Record<string, number> = { 'segment_000.ts': 3_000_000, 'segment_001.ts': 1_500_000 }

  it('lists the one rung with its peak segment rate, planned size and codec', () => {
    const master = atlasMasterPlaylist({
      variant,
      segmentBytes: uri => sizes[uri],
      width: 4096,
      height: 2048,
      codec: 'avc1.640033',
    })
    // Runs of 3 to 9 s (half to one and a half times the 6 s target):
    // the first segment alone is 4 Mbit/s and both together 4.5. The
    // short last one, 6 Mbit/s on its own, is no run by itself.
    expect(master).toBe([
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=4096x2048,CODECS="avc1.640033"',
      'stream_0/playlist.m3u8',
      '',
    ].join('\n'))
  })

  it('takes the whole as the run when it is shorter than half the target', () => {
    const short = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:1.000000,\nsegment_000.ts\n#EXT-X-ENDLIST\n'
    const master = atlasMasterPlaylist({
      variant: short,
      segmentBytes: () => 250_000,
      width: 4096,
      height: 2048,
      codec: 'avc1.640033',
    })
    expect(master).toContain('BANDWIDTH=2000000,')
  })

  it('refuses a variant with no segments, or a segment with no length or no bytes', () => {
    const args = { segmentBytes: () => 1, width: 4096, height: 2048, codec: 'avc1.640033' }
    expect(() => atlasMasterPlaylist({ ...args, variant: '#EXTM3U\n#EXT-X-ENDLIST\n' })).toThrow(/no segments/)
    expect(() => atlasMasterPlaylist({ ...args, variant: '#EXTM3U\n#EXTINF:0,\nsegment_000.ts\n' })).toThrow(
      /no usable length/,
    )
    expect(() =>
      atlasMasterPlaylist({ ...args, segmentBytes: () => Number.NaN, variant: '#EXTM3U\n#EXTINF:2,\nsegment_000.ts\n' }),
    ).toThrow(/no usable length or file/)
  })
})

// A real encode, when an ffmpeg is on hand: ffmpeg's own master lists
// no rendition for the atlas's uncapped, audio-less rung, which unit
// tests of the parsers alone could not show. `ATLAS_FFMPEG` points it at
// another build, such as the workflow runner's 4.4.
const atlasFfmpeg = process.env.ATLAS_FFMPEG ?? 'ffmpeg'
const haveFfmpeg = spawnSync(atlasFfmpeg, ['-version'], { stdio: 'ignore' }).status === 0

/** An 8-bit grayscale PNG, written here so the test needs no image tool. */
function grayPng(width: number, height: number, texel: (x: number, y: number) => number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (bytes: Buffer): number => {
    let c = 0xffffffff
    for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(crc(body), body.length + 4)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  const rows = Buffer.alloc((width + 1) * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rows[y * (width + 1) + 1 + x] = texel(x, y)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

describe.skipIf(!haveFfmpeg)('writeAtlasMaster, on a real encode', () => {
  it('writes a master that lists the one rung with its size, rate and codec', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'atlas-master-'))
    try {
      const frames = join(dir, 'frames')
      const out = join(dir, 'out')
      mkdirSync(frames)
      for (let f = 0; f < 6; f++) {
        writeFileSync(
          join(frames, `${String(f).padStart(5, '0')}.png`),
          grayPng(256, 128, (x, y) => (x * 7 + y * 3 + f * 40) & 0xff),
        )
      }
      const rendition = volumeAtlasRendition({ width: 256, height: 128 }, 10)
      await encodeHls({
        inputPath: join(frames, '%05d.png'),
        outputDir: out,
        ffmpegBin: atlasFfmpeg,
        inputArgs: ['-framerate', '30/5'],
        hasAudio: false,
        dataEncoded: true,
        segmentSeconds: segmentSecondsFor(rendition),
        renditions: [rendition],
      })
      const codec = writeAtlasMaster(out, { width: 256, height: 128 })
      // The encode asks for Main (`-profile:v main`).
      expect(codec).toMatch(/^avc1\.4d[0-9a-f]{4}$/)
      const streams = readFileSync(join(out, 'master.m3u8'), 'utf-8')
        .split('\n')
        .filter(line => line.startsWith('#EXT-X-STREAM-INF:'))
      expect(streams).toHaveLength(1)
      expect(streams[0]).toMatch(/^#EXT-X-STREAM-INF:BANDWIDTH=[1-9]\d*,RESOLUTION=256x128,CODECS="avc1\.4d[0-9a-f]{4}"$/)
      expect(streams[0]).toContain(`CODECS="${codec}"`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})

describe('ffprobeBeside', () => {
  it('probes with the build an --ffmpeg-bin override names', () => {
    expect(ffprobeBeside('/opt/ff44/bin/ffmpeg')).toBe('/opt/ff44/bin/ffprobe')
    // Still a path, so it is not looked up on PATH.
    expect(ffprobeBeside('./ffmpeg')).toBe('./ffprobe')
  })

  it('uses the one on PATH otherwise', () => {
    expect(ffprobeBeside(null)).toBe('ffprobe')
    expect(ffprobeBeside('ffmpeg')).toBe('ffprobe')
  })
})

describe('compareCopy', () => {
  it('counts errors over all texels and over smoke alone', () => {
    const source = Uint8Array.from([0, 0, 10, 20, 30])
    const decoded = Uint8Array.from([2, 0, 11, 23, 30])
    expect(compareCopy(decoded, source)).toEqual({
      sumAbs: 6,
      overOne: 2,
      overTwo: 1,
      smoke: 3,
      smokeOverOne: 1,
      maxError: 3,
    })
  })

  it('reports an exact copy as error-free', () => {
    const frame = Uint8Array.from([0, 5, 255])
    expect(compareCopy(frame, frame)).toEqual({ sumAbs: 0, overOne: 0, overTwo: 0, smoke: 2, smokeOverOne: 0, maxError: 0 })
  })
})

describe('sampledMae', () => {
  it('averages every stride-th texel', () => {
    const a = Uint8Array.from([0, 9, 0, 9])
    const b = Uint8Array.from([4, 0, 8, 0])
    expect(sampledMae(a, b, 2)).toBe(6)
    expect(sampledMae(a, b, 1)).toBe(7.5)
  })

  it('answers 0 for empty frames', () => {
    expect(sampledMae(new Uint8Array(0), new Uint8Array(0))).toBe(0)
  })
})

describe('readsAsNeighbour', () => {
  // A 64-texel frame, every texel `v`; sampled every 16th, four samples.
  const flat = (v: number) => new Uint8Array(64).fill(v)

  it('flags a copy that decodes as a clearly different neighbour', () => {
    expect(readsAsNeighbour(flat(40), flat(30), flat(40))).toBe(true)
    expect(readsAsNeighbour(flat(39), flat(30), flat(40))).toBe(true)
  })

  it('passes a copy nearer its own frame, or only a little nearer the neighbour', () => {
    expect(readsAsNeighbour(flat(31), flat(30), flat(40))).toBe(false)
    // 4 from its own frame and 6 from the neighbour's, then 6 and 4:
    // not under half its own distance either way.
    expect(readsAsNeighbour(flat(34), flat(30), flat(40))).toBe(false)
    expect(readsAsNeighbour(flat(36), flat(30), flat(40))).toBe(false)
  })

  it('does not judge frames under a code apart, which the codec may merge as noise', () => {
    // A slowly changing field: the copy reads exactly as its neighbour,
    // which is within a code of its own frame.
    const own = flat(30)
    const neighbour = Uint8Array.from(own, (v, i) => (i % 32 === 0 ? v + 1 : v))
    expect(readsAsNeighbour(neighbour, own, neighbour)).toBe(false)
  })
})

describe('postTranscodeFailed', () => {
  const ENV = { server: 'https://terraviz.example.org', accessClientId: 'id', accessClientSecret: 'secret' }
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("sends an atlas run's claim back, and no claim when it has none", async () => {
    const fetchSpy = vi.fn().mockImplementation(async () =>
      new Response(JSON.stringify({ dataset: { id: GOOD_DS } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    vi.stubGlobal('fetch', fetchSpy)
    await postTranscodeFailed(ENV, GOOD_DS, GOOD_UP, 'boom', '2026-12-18T19:05:17.123Z')
    await postTranscodeFailed(ENV, GOOD_DS, GOOD_UP, 'boom')
    const bodies = fetchSpy.mock.calls.map(c => JSON.parse(String((c as [string, RequestInit])[1].body)))
    expect(bodies[0]).toEqual({ upload_id: GOOD_UP, error_summary: 'boom', claimed_at: '2026-12-18T19:05:17.123Z' })
    expect(bodies[1]).toEqual({ upload_id: GOOD_UP, error_summary: 'boom' })
  })
})

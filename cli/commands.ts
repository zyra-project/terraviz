// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Command implementations for the `terraviz` CLI.
 *
 * Each command is an async function over a `CommandContext` —
 * client + parsed-args + IO streams — that returns a numeric exit
 * code. The main entry point in `terraviz.ts` dispatches to the
 * right one and writes the exit code; that keeps the entry point
 * itself a 30-line argv-routing function while testing happens
 * directly against these handlers with a stubbed fetch.
 */

import { createReadStream, readFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, extname } from 'node:path'
import type { TerravizClient } from './lib/client'
import { getNumber, getString, type ParsedArgs } from './lib/args'

export interface CommandContext {
  client: TerravizClient
  args: ParsedArgs
  /** Test-friendly stdout sink; defaults to process.stdout in main. */
  stdout: { write(chunk: string): boolean }
  /** Test-friendly stderr sink; defaults to process.stderr in main. */
  stderr: { write(chunk: string): boolean }
  /** Test-friendly fs reader; defaults to readFileSync. */
  readFile?: (path: string) => string
}

interface DatasetEnvelope {
  dataset: { id: string; slug: string; title: string; published_at: string | null }
}
interface DatasetListEnvelope {
  datasets: Array<DatasetEnvelope['dataset']>
  next_cursor: string | null
}
interface TourEnvelope {
  tour: { id: string; slug: string; title: string; published_at: string | null }
}
interface PreviewEnvelope {
  token: string
  url: string
  expires_in: number
}
interface MeEnvelope {
  id: string
  email: string
  display_name: string
  role: string
  is_admin: boolean
  status: string
}

function readBodyFile(ctx: CommandContext, path: string): Record<string, unknown> {
  const reader = ctx.readFile ?? ((p: string) => readFileSync(p, 'utf-8'))
  let raw: string
  try {
    raw = reader(path)
  } catch (e) {
    throw new Error(`Could not read ${path}: ${e instanceof Error ? e.message : e}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (e) {
    throw new Error(`${path} is not valid JSON: ${e instanceof Error ? e.message : e}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path} must contain a JSON object.`)
  }
  return parsed as Record<string, unknown>
}

function emitFailure(ctx: CommandContext, status: number, error: string, message?: string, errors?: Array<{ field: string; code: string; message: string }>): number {
  ctx.stderr.write(`Error (${status}): ${error}${message ? ` — ${message}` : ''}\n`)
  if (errors?.length) {
    for (const e of errors) {
      ctx.stderr.write(`  ${e.field}: ${e.code} — ${e.message}\n`)
    }
  }
  return 1
}

function jsonOut(ctx: CommandContext, value: unknown): void {
  ctx.stdout.write(JSON.stringify(value, null, 2) + '\n')
}

// --- me -----------------------------------------------------------

export async function runMe(ctx: CommandContext): Promise<number> {
  const result = await ctx.client.me<MeEnvelope>()
  if (!result.ok) return emitFailure(ctx, result.status, result.error, result.message)
  if (ctx.args.options.json === true) {
    jsonOut(ctx, result.body)
  } else {
    const m = result.body
    ctx.stdout.write(
      `${m.display_name} <${m.email}>\n` +
        `  id:       ${m.id}\n` +
        `  role:     ${m.role}${m.is_admin ? ' (admin)' : ''}\n` +
        `  status:   ${m.status}\n`,
    )
  }
  return 0
}

// --- list ---------------------------------------------------------

export async function runList(ctx: CommandContext): Promise<number> {
  const status = getString(ctx.args.options, 'status')
  if (status && !['draft', 'published', 'retracted'].includes(status)) {
    ctx.stderr.write(`--status must be one of draft|published|retracted (got "${status}").\n`)
    return 2
  }
  const limit = getNumber(ctx.args.options, 'limit')
  const cursor = getString(ctx.args.options, 'cursor')
  const result = await ctx.client.list<DatasetListEnvelope>({
    status: status as 'draft' | 'published' | 'retracted' | undefined,
    limit,
    cursor,
  })
  if (!result.ok) return emitFailure(ctx, result.status, result.error, result.message)

  if (ctx.args.options.json === true) {
    jsonOut(ctx, result.body)
    return 0
  }
  const rows = result.body.datasets
  if (rows.length === 0) {
    ctx.stdout.write('(no datasets)\n')
    return 0
  }
  for (const r of rows) {
    const state = r.published_at ? 'published' : 'draft'
    ctx.stdout.write(`${r.id}  ${state.padEnd(9)} ${r.slug.padEnd(40)} ${r.title}\n`)
  }
  if (result.body.next_cursor) {
    ctx.stdout.write(`-- more — pass --cursor=${result.body.next_cursor}\n`)
  }
  return 0
}

// --- get ----------------------------------------------------------

export async function runGet(ctx: CommandContext): Promise<number> {
  const id = ctx.args.positional[0]
  if (!id) {
    ctx.stderr.write('Usage: terraviz get <id>\n')
    return 2
  }
  const result = await ctx.client.get<DatasetEnvelope>(id)
  if (!result.ok) return emitFailure(ctx, result.status, result.error, result.message)
  jsonOut(ctx, result.body.dataset)
  return 0
}

// --- frames (Phase 3pg/E) -----------------------------------------

/**
 * Dispatch `terraviz frames <sub> ...`. Subcommands are `list` and
 * `get`; everything else surfaces as the usage line. Kept as a
 * sibling of the top-level dispatcher (rather than a flat command)
 * because the two operations share enough scaffolding — argument
 * shape, the public-endpoint base path, the streaming-JSON
 * output pipeline — that grouping reads more naturally than
 * `terraviz frames-list` / `terraviz frames-get`.
 */
export async function runFrames(ctx: CommandContext): Promise<number> {
  const sub = ctx.args.positional[0]
  if (!sub) {
    ctx.stderr.write('Usage: terraviz frames <list|get> ...\n')
    return 2
  }
  const subCtx: CommandContext = {
    ...ctx,
    args: {
      positional: ctx.args.positional.slice(1),
      options: ctx.args.options,
    },
  }
  switch (sub) {
    case 'list':
      return runFramesList(subCtx)
    case 'get':
      return runFramesGet(subCtx)
    default:
      ctx.stderr.write(`Unknown frames subcommand: ${sub}\nUsage: terraviz frames <list|get> ...\n`)
      return 2
  }
}

async function runFramesList(ctx: CommandContext): Promise<number> {
  const id = ctx.args.positional[0]
  if (!id) {
    ctx.stderr.write('Usage: terraviz frames list <id> [--limit=N] [--cursor=X] [--at=ISO] [--from=ISO --to=ISO]\n')
    return 2
  }
  // `--from` + `--to` come as a pair — surface the partial-supply
  // case here so the server's 400 doesn't surprise an operator
  // who typo'd one of the flags.
  const from = getString(ctx.args.options, 'from')
  const to = getString(ctx.args.options, 'to')
  if ((from && !to) || (!from && to)) {
    ctx.stderr.write('--from and --to must be supplied together.\n')
    return 2
  }
  const result = await ctx.client.framesList(id, {
    limit: getNumber(ctx.args.options, 'limit'),
    cursor: getString(ctx.args.options, 'cursor'),
    at: getString(ctx.args.options, 'at'),
    from,
    to,
  })
  if (!result.ok) return emitFailure(ctx, result.status, result.error, result.message)
  jsonOut(ctx, result.body)
  return 0
}

async function runFramesGet(ctx: CommandContext): Promise<number> {
  const id = ctx.args.positional[0]
  const indexRaw = ctx.args.positional[1]
  if (!id || indexRaw == null) {
    ctx.stderr.write('Usage: terraviz frames get <id> <index>\n')
    return 2
  }
  // The server already validates digit-only base-10 strictly via
  // `/^\d+$/`. We mirror the same rule client-side so a typo'd
  // `frames get DS 3e2` fails with a usage error rather than an
  // opaque 400 from the wire.
  if (!/^\d+$/.test(indexRaw)) {
    ctx.stderr.write('index must be a non-negative base-10 integer.\n')
    return 2
  }
  const index = parseInt(indexRaw, 10)
  const result = await ctx.client.framesGet(id, index)
  if (!result.ok) return emitFailure(ctx, result.status, result.error, result.message)
  // Write the URL on stdout followed by a newline so the typical
  // pipeline (`xargs -n1 curl -O`) sees one URL per line. The
  // RFC 9530 Content-Digest is informational only — emit it on
  // stderr so it doesn't pollute the pipe but stays visible to a
  // human watching the terminal.
  ctx.stdout.write(`${result.body.url}\n`)
  if (result.body.contentDigest) {
    ctx.stderr.write(`Content-Digest: ${result.body.contentDigest}\n`)
  }
  return 0
}

// --- publish (create + flip to published) -------------------------

export async function runPublish(ctx: CommandContext): Promise<number> {
  const path = ctx.args.positional[0]
  if (!path) {
    ctx.stderr.write('Usage: terraviz publish <metadata.json>\n')
    return 2
  }
  let body: Record<string, unknown>
  try {
    body = readBodyFile(ctx, path)
  } catch (e) {
    ctx.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`)
    return 2
  }
  const created = await ctx.client.createDataset<DatasetEnvelope>(body)
  if (!created.ok) {
    return emitFailure(ctx, created.status, created.error, created.message, created.errors)
  }
  const id = created.body.dataset.id
  ctx.stdout.write(`Created draft ${id} (${created.body.dataset.slug}).\n`)

  if (ctx.args.options['draft-only'] === true) {
    return 0
  }

  const flipped = await ctx.client.publishDataset<DatasetEnvelope>(id)
  if (!flipped.ok) {
    ctx.stderr.write(
      `Created the draft, but the publish step failed. The draft is at\n` +
        `  ${ctx.client.serverUrl}/api/v1/publish/datasets/${id}\n`,
    )
    return emitFailure(ctx, flipped.status, flipped.error, flipped.message, flipped.errors)
  }
  ctx.stdout.write(`Published ${id} (${flipped.body.dataset.published_at}).\n`)
  return 0
}

// --- update -------------------------------------------------------

export async function runUpdate(ctx: CommandContext): Promise<number> {
  const id = ctx.args.positional[0]
  const path = ctx.args.positional[1]
  if (!id || !path) {
    ctx.stderr.write('Usage: terraviz update <id> <metadata.json>\n')
    return 2
  }
  let body: Record<string, unknown>
  try {
    body = readBodyFile(ctx, path)
  } catch (e) {
    ctx.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`)
    return 2
  }
  const result = await ctx.client.updateDataset<DatasetEnvelope>(id, body)
  if (!result.ok) {
    return emitFailure(ctx, result.status, result.error, result.message, result.errors)
  }
  ctx.stdout.write(`Updated ${id}.\n`)
  return 0
}

// --- retract ------------------------------------------------------

export async function runRetract(ctx: CommandContext): Promise<number> {
  const id = ctx.args.positional[0]
  if (!id) {
    ctx.stderr.write('Usage: terraviz retract <id>\n')
    return 2
  }
  const result = await ctx.client.retractDataset<DatasetEnvelope>(id)
  if (!result.ok) return emitFailure(ctx, result.status, result.error, result.message)
  ctx.stdout.write(`Retracted ${id}.\n`)
  return 0
}

// --- preview ------------------------------------------------------

export async function runPreview(ctx: CommandContext): Promise<number> {
  const id = ctx.args.positional[0]
  if (!id) {
    ctx.stderr.write('Usage: terraviz preview <id> [--ttl=<seconds>]\n')
    return 2
  }
  const ttlSeconds = getNumber(ctx.args.options, 'ttl')
  const result = await ctx.client.previewDataset<PreviewEnvelope>(id, {
    ttl_seconds: ttlSeconds,
  })
  if (!result.ok) return emitFailure(ctx, result.status, result.error, result.message)
  if (ctx.args.options.json === true) {
    jsonOut(ctx, result.body)
  } else {
    ctx.stdout.write(`${ctx.client.serverUrl}${result.body.url}\n`)
    ctx.stdout.write(`(expires in ${result.body.expires_in}s)\n`)
  }
  return 0
}

// --- upload (Phase 1b) --------------------------------------------

const UPLOAD_KINDS = new Set([
  'data',
  'thumbnail',
  'legend',
  'caption',
  'sphere_thumbnail',
])

const MIME_BY_EXT: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.vtt': 'text/vtt',
  '.json': 'application/json',
}

function detectMime(path: string, override: string | undefined): string | null {
  if (override) return override
  const ext = extname(path).toLowerCase()
  return MIME_BY_EXT[ext] ?? null
}

interface InitAssetEnvelope {
  upload_id: string
  kind: string
  target: 'r2' | 'stream'
  stream?: { upload_url: string; stream_uid: string }
  r2?: {
    method: 'PUT'
    url: string
    headers: Record<string, string>
    key: string
  }
  expires_at: string
  /**
   * `true` when the server is running with `MOCK_R2=true` /
   * `MOCK_STREAM=true` for this target — no real bytes need to
   * be transferred (the mint URL is unreachable). The CLI honors
   * this flag by skipping the byte upload entirely; `/complete`
   * trusts the publisher's claimed digest as ground truth on the
   * server side. Optional for backwards compatibility with
   * pre-1b/I servers.
   */
  mock?: boolean
}

interface CompleteEnvelope {
  dataset?: { id: string }
  upload?: { id: string; status: string }
  verified_digest?: string
  idempotent?: boolean
}

const TRANSCODE_RETRY_MAX = 30 // ~ 5 minutes total at 10 s spacing
const TRANSCODE_RETRY_DELAY_MS = 10_000

/**
 * Hard cap on what the CLI will read into memory for the upload
 * body. Server-side validation allows up to 10 GB for `data`
 * videos; pulling 10 GB into memory in a Node process is asking
 * for OOMs and unbounded latency. The first cut of the CLI
 * (Phase 1b) buffers; streaming / TUS-resumable uploads are a
 * Phase 3 / Phase 4 follow-on. Until that ships we fail fast at a
 * size where a bog-standard host has comfortable headroom.
 */
const CLI_INMEMORY_UPLOAD_LIMIT = 256 * 1024 * 1024 // 256 MB

function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(0)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`
  return `${n} B`
}

/**
 * Stream-hash a file via `fs.createReadStream` + `crypto.createHash`.
 * Memory footprint is one chunk (~64 KB) regardless of file size, so
 * it's safe even for the multi-GB video assets we cap above.
 */
function streamingHash(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    stream.on('error', reject)
    stream.on('data', chunk => hash.update(chunk as Buffer))
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

export async function runUpload(ctx: CommandContext): Promise<number> {
  const datasetId = ctx.args.positional[0]
  const kind = ctx.args.positional[1]
  const path = ctx.args.positional[2]
  if (!datasetId || !kind || !path) {
    ctx.stderr.write(
      'Usage: terraviz upload <dataset_id> <kind> <path> [--mime=<type>]\n' +
        '  kind ∈ data | thumbnail | legend | caption | sphere_thumbnail\n',
    )
    return 2
  }
  if (!UPLOAD_KINDS.has(kind)) {
    ctx.stderr.write(
      `Unknown kind "${kind}". Allowed: data | thumbnail | legend | caption | sphere_thumbnail\n`,
    )
    return 2
  }

  const mimeOverride = getString(ctx.args.options, 'mime')
  const mime = detectMime(path, mimeOverride)
  if (!mime) {
    ctx.stderr.write(
      `Could not infer mime from extension "${extname(path)}". Pass --mime=<type> explicitly.\n`,
    )
    return 2
  }

  // Hash via streaming SHA-256 so a multi-GB video doesn't load into
  // memory just to be hashed. The upload body still buffers (see
  // CLI_INMEMORY_UPLOAD_LIMIT below) — TUS-resumable streaming
  // uploads are a Phase 3 publisher-portal / Phase 4 federation
  // concern. Until then, fail fast with a clear message before
  // OOM-ing the host.
  let bytes: Uint8Array
  let size: number
  let digest: string
  if (ctx.readFile) {
    // Test mode — readFile returns a string. Hash the materialised
    // bytes the same way to keep the test surface small.
    bytes = new TextEncoder().encode(ctx.readFile(path))
    size = bytes.byteLength
    digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex')
  } else {
    let stat
    try {
      stat = statSync(path)
    } catch (e) {
      ctx.stderr.write(`Could not stat ${path}: ${e instanceof Error ? e.message : e}\n`)
      return 2
    }
    if (stat.size > CLI_INMEMORY_UPLOAD_LIMIT) {
      ctx.stderr.write(
        `${path} is ${formatBytes(stat.size)}; the CLI currently uploads via an in-memory ` +
          `buffer capped at ${formatBytes(CLI_INMEMORY_UPLOAD_LIMIT)}. ` +
          `Streaming / TUS-resumable uploads are a future-phase follow-on; until then, please ` +
          `upload large assets via the publisher portal (Phase 3) or split the asset.\n`,
      )
      return 5
    }
    // Stream-hash first so we never need to hold the whole file
    // twice (once as Buffer, once as the hash input). Then read
    // into memory for the upload body — within the cap above.
    try {
      digest = 'sha256:' + (await streamingHash(path))
    } catch (e) {
      ctx.stderr.write(`Could not hash ${path}: ${e instanceof Error ? e.message : e}\n`)
      return 2
    }
    try {
      bytes = readFileSync(path) as unknown as Uint8Array
    } catch (e) {
      ctx.stderr.write(`Could not read ${path}: ${e instanceof Error ? e.message : e}\n`)
      return 2
    }
    size = bytes.byteLength
  }

  ctx.stdout.write(
    `Uploading ${path} (${size} bytes) → ${datasetId} as ${kind}.\n` +
      `  digest: ${digest}\n`,
  )

  // `kind` was validated against `UPLOAD_KINDS` above, so it's
  // safe to widen the string into the AssetKind union the client
  // method expects.
  const init = await ctx.client.initAssetUpload<InitAssetEnvelope>(datasetId, {
    kind: kind as 'data' | 'thumbnail' | 'legend' | 'caption' | 'sphere_thumbnail',
    mime,
    size,
    content_digest: digest,
  })
  if (!init.ok) return emitFailure(ctx, init.status, init.error, init.message, init.errors)

  const env = init.body
  ctx.stdout.write(`  upload_id: ${env.upload_id} (target: ${env.target})\n`)

  const target = env.target
  let url: string
  let headers: Record<string, string> = {}
  if (target === 'stream' && env.stream) {
    url = env.stream.upload_url
  } else if (target === 'r2' && env.r2) {
    url = env.r2.url
    headers = env.r2.headers
  } else {
    ctx.stderr.write(`Server returned an unrecognised init envelope shape.\n`)
    return 1
  }

  if (env.mock) {
    // Server is in MOCK_R2 / MOCK_STREAM mode — the mint URL is a
    // stub (mock-r2.localhost / mock-stream.localhost) that doesn't
    // accept real bytes. Skip the PUT/POST entirely; `/complete`
    // will trust our claimed digest as ground truth.
    ctx.stdout.write(`  mock mode — skipping byte upload.\n`)
  } else {
    const upload = await ctx.client.uploadBytes(target, url, headers, bytes, mime, basename(path))
    if (!upload.ok) {
      ctx.stderr.write(
        `Upload failed (${upload.status})${upload.message ? `: ${upload.message}` : ''}\n`,
      )
      return 1
    }
    ctx.stdout.write(`  bytes uploaded.\n`)
  }

  // Poll /complete. Stream returns 202 transcode_in_progress while
  // the asset is transcoding; everything else is a one-shot.
  const maxAttempts = target === 'stream' ? TRANSCODE_RETRY_MAX : 1
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const completed = await ctx.client.completeAssetUpload<CompleteEnvelope>(datasetId, env.upload_id)
    if (completed.ok) {
      ctx.stdout.write(
        `  completed${completed.body.idempotent ? ' (idempotent retry)' : ''}.\n` +
          (completed.body.verified_digest
            ? `  verified_digest: ${completed.body.verified_digest}\n`
            : ''),
      )
      return 0
    }
    if (completed.status === 202) {
      // Transcode still running — wait + retry.
      ctx.stdout.write(`  transcode in progress, retrying in ${TRANSCODE_RETRY_DELAY_MS / 1000}s…\n`)
      await sleep(TRANSCODE_RETRY_DELAY_MS)
      continue
    }
    return emitFailure(ctx, completed.status, completed.error, completed.message, completed.errors)
  }
  ctx.stderr.write(
    `Stream transcode did not finish within ${(maxAttempts * TRANSCODE_RETRY_DELAY_MS) / 1000}s. ` +
      `Re-run \`terraviz upload\` later — the same upload_id remains valid until /complete succeeds.\n`,
  )
  return 1
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

// --- tour subcommands ---------------------------------------------

export async function runTour(ctx: CommandContext): Promise<number> {
  const sub = ctx.args.positional[0]
  if (!sub) {
    ctx.stderr.write('Usage: terraviz tour <publish|update|preview> ...\n')
    return 2
  }
  // Re-shape the parsed args: the first positional was the subcommand,
  // pass the rest forward as positionals.
  const subArgs: ParsedArgs = {
    positional: ctx.args.positional.slice(1),
    options: ctx.args.options,
  }
  const subCtx: CommandContext = { ...ctx, args: subArgs }
  switch (sub) {
    case 'publish':
      return runTourPublish(subCtx)
    case 'update':
      return runTourUpdate(subCtx)
    case 'preview':
      return runTourPreview(subCtx)
    default:
      ctx.stderr.write(`Unknown tour subcommand: ${sub}\n`)
      return 2
  }
}

async function runTourPublish(ctx: CommandContext): Promise<number> {
  const path = ctx.args.positional[0]
  if (!path) {
    ctx.stderr.write('Usage: terraviz tour publish <metadata.json>\n')
    return 2
  }
  let body: Record<string, unknown>
  try {
    body = readBodyFile(ctx, path)
  } catch (e) {
    ctx.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`)
    return 2
  }
  const result = await ctx.client.createTour<TourEnvelope>(body)
  if (!result.ok) {
    return emitFailure(ctx, result.status, result.error, result.message, result.errors)
  }
  ctx.stdout.write(`Created tour ${result.body.tour.id} (${result.body.tour.slug}).\n`)
  return 0
}

async function runTourUpdate(ctx: CommandContext): Promise<number> {
  const id = ctx.args.positional[0]
  const path = ctx.args.positional[1]
  if (!id || !path) {
    ctx.stderr.write('Usage: terraviz tour update <id> <metadata.json>\n')
    return 2
  }
  let body: Record<string, unknown>
  try {
    body = readBodyFile(ctx, path)
  } catch (e) {
    ctx.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`)
    return 2
  }
  const result = await ctx.client.updateTour<TourEnvelope>(id, body)
  if (!result.ok) {
    return emitFailure(ctx, result.status, result.error, result.message, result.errors)
  }
  ctx.stdout.write(`Updated tour ${id}.\n`)
  return 0
}

async function runTourPreview(ctx: CommandContext): Promise<number> {
  const id = ctx.args.positional[0]
  if (!id) {
    ctx.stderr.write('Usage: terraviz tour preview <id>\n')
    return 2
  }
  const ttlSeconds = getNumber(ctx.args.options, 'ttl')
  const result = await ctx.client.previewTour<PreviewEnvelope>(id, { ttl_seconds: ttlSeconds })
  if (!result.ok) return emitFailure(ctx, result.status, result.error, result.message)
  ctx.stdout.write(`${ctx.client.serverUrl}${result.body.url}\n`)
  ctx.stdout.write(`(expires in ${result.body.expires_in}s)\n`)
  return 0
}

// --- help ---------------------------------------------------------

export const HELP_TEXT = `terraviz — Terraviz catalog publishing CLI

Usage:
  terraviz <command> [args] [flags]

Commands:
  me                                  Show your publisher profile
  list [--status=draft|published|retracted] [--limit=N] [--cursor=X]
                                      List your datasets
  get <id>                            Print a dataset as JSON
  publish <metadata.json> [--draft-only]
                                      Create a draft and (unless --draft-only)
                                      flip it to published
  update <id> <metadata.json>         Patch dataset metadata. In a metadata
                                      file, "data_notice_id": "none" marks
                                      the dataset No notice. A new legend_ref
                                      clears legend_description unless you
                                      send that too, as does a new legend upload
  retract <id>                        Retract a dataset
  preview <id> [--ttl=<seconds>]      Mint a short-lived preview URL

  upload <id> <kind> <path> [--mime=<type>]
                                      Upload an asset and finalise it.
                                      kind ∈ data | thumbnail | legend |
                                              caption | sphere_thumbnail.
                                      Mime sniffed from extension; --mime
                                      overrides. Polls Stream transcode for
                                      "data" kind videos before completing.

  tour publish <metadata.json>        Create a tour (does not auto-publish)
  tour update <id> <metadata.json>    Patch tour metadata
  tour preview <id> [--ttl=<seconds>] Mint a short-lived preview URL

  init-node --display-name=<name> --base-url=<url> [--contact=<email>]
            [--description=<text> | --clear-description] [--clear-contact]
            [--public-key=<ed25519:...> | --public-key-file=<path>]
                                      Provision (or update) this node's identity
                                      row on the deploy. Run ONCE before
                                      import-snapshot / publishing — a fresh
                                      remote deploy has an empty node_identity
                                      table, which 503s /.well-known and fails
                                      every publish on origin_node. Reads
                                      node-public-key.txt (from gen-node-key) by
                                      default; the key is required on first
                                      provision. Needs an admin or service-token
                                      auth (the same token import-snapshot uses).
                                      --description is intended public metadata
                                      for the future STAC Catalog (max 2048 chars).
                                      No secrets or internal prose. This release
                                      does not publish it; review existing values
                                      before upgrading to one that does.
                                      Omitting --description or --contact preserves
                                      stored values. Use --clear-description or
                                      --clear-contact to clear explicitly.
                                      Upgrade the server first; see SELF_HOSTING Phase 9.1.

  metadata-audit <catalog-export.json> [--strict]
                                      Offline JSON readiness census of canonical
                                      enriched D1 rows (not public WireDataset).
                                      Join workflow ownership and persisted item
                                      identities in the export when applicable.
                                      No credentials, database, or network reads.
                                      Candidates only, not STAC validation.
                                      --strict exits 1 for excluded/unresolved;
                                      invalid input exits 2. Always prints JSON.
  metadata-audit --snapshot [--list=<path>] [--enriched=<path>]
                 [--crosswalk=<path>] [--strict]
                                      Map local committed SOS JSON + crosswalk.
                                      No invented D1 identity; not a deployed
                                      catalog census. Defaults: public/assets.

  import-snapshot [--list=<path>] [--enriched=<path>] [--crosswalk=<path>]
                  [--data-notice=<id|none>] [--dry-run]
                                      One-shot bulk import of the legacy SOS
                                      catalog snapshot. Idempotent — re-running
                                      skips rows whose legacy_id is already
                                      published. Always run with --dry-run
                                      first to see the plan.
                                      --data-notice gives every row it creates
                                      that data notice, or No notice with
                                      "none". A node with notices refuses to
                                      publish undecided rows unless it shows
                                      a default it can read on them, so
                                      without the flag such a run is refused
                                      before any row is created, and the
                                      node's notices are listed. While the
                                      node shows its default on undecided
                                      rows, a service token (how this
                                      command signs in) can't take it off or
                                      replace it, so "none" or any notice
                                      but the default is refused before any
                                      row is created. Run without the flag
                                      and have an admin assign the notice
                                      you wanted afterwards.
                                      --crosswalk defaults to the committed
                                      public/assets/sos-enrichment-crosswalk.json
                                      stable-ID mapping; no title fallback.
  import-snapshot --reindex [--dry-run]
                                      Walk every published dataset and re-enqueue
                                      its embed job. Use after wiring up
                                      Vectorize on a catalog that was already
                                      populated, or for a model-version bump.

  import-events [--source-url=<url>] [--file=<path>] [--pace-ms=N]
                [--dry-run]
                                      Ingest current events from NASA EONET into
                                      the catalog as proposed events, running the
                                      matcher to propose dataset links. Idempotent
                                      on (feed_id, external_id) — re-runs refresh
                                      open events instead of duplicating. --file
                                      reads a local EONET JSON instead of fetching;
                                      --dry-run prints the plan. Typically run on a
                                      schedule with a service token.

  verify-deploy [--skip-publish-checks]
                                      Run the post-deploy smoke-test checklist
                                      from CATALOG_BACKEND_DEVELOPMENT.md against
                                      the configured --server. Public-only when
                                      no service token is configured; full audit
                                      when a token is set. --skip-publish-checks
                                      forces public-only.

  migrate-r2-hls [--dry-run] [--limit=N] [--id=<id>] [--pace-ms=N]
                 [--workdir=<path>] [--keep-workdir]
                 [--ffmpeg-bin=<path>] [--proxy-base=<url>]
                                      Operator pump that migrates legacy
                                      vimeo:<id> data_refs to r2:<key> by
                                      FFmpeg-encoding each source MP4 into a
                                      4K + 1080p + 720p HLS bundle (2:1 aspect,
                                      6 s segments) and uploading to R2 via the
                                      S3 API. Requires ffmpeg on PATH (or
                                      --ffmpeg-bin) and R2_S3_ENDPOINT /
                                      R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY
                                      in the environment. Idempotent — re-running
                                      skips rows already on r2:. Always run
                                      --dry-run first. See
                                      CATALOG_BACKEND_DEVELOPMENT.md "Migrating
                                      legacy Vimeo data refs to R2/HLS".

  rollback-r2-hls <id> --to-vimeo=<vimeo_id> [--dry-run]
                                      Roll a single migrated dataset back from
                                      r2:videos/<id>/master.m3u8 to vimeo:<id>.
                                      PATCHes data_ref first (commit point),
                                      then deletes the R2 bundle (cleanup;
                                      non-fatal). Use to back out a botched
                                      migration or to re-encode at different
                                      rendition settings. Requires the same R2
                                      credentials as migrate-r2-hls for the
                                      bundle deletion.

  rollback-r2-hls --from-stdin [--dry-run]
                                      Bulk rollback mode. Reads NDJSON from
                                      stdin (one { "dataset_id", "vimeo_id" }
                                      per line — the shape that
                                      list-realtime-r2 emits) and runs the
                                      per-row pipeline above sequentially.
                                      Continues past per-row failures and
                                      prints an aggregate summary. Mutually
                                      exclusive with the positional dataset id
                                      and --to-vimeo. Example:
                                        terraviz list-realtime-r2 \\
                                          | terraviz rollback-r2-hls --from-stdin

  list-realtime-r2 [--human] [--snapshot=<path>]
                                      Find migrated rows whose Vimeo source is
                                      on a daily re-upload cadence (title
                                      matches /real[-\s]?time/i) and recover
                                      the original vimeo_id for each from the
                                      SOS snapshot. Default output is NDJSON
                                      designed for piping into rollback-r2-hls
                                      --from-stdin; --human prints a readable
                                      table. Read-only — no mutations.

  migrate-r2-assets [--dry-run] [--limit=N] [--id=<id>]
                    [--types=t1,t2,...] [--pace-ms=N]
                                      Migrate per-row auxiliary asset URLs
                                      (thumbnail, legend, caption, color_table)
                                      from NOAA CloudFront to R2 under
                                      datasets/<id>/<asset>.<ext>. Idempotent —
                                      assets already on r2: skip. Captions
                                      auto-convert SRT → VTT inline. Requires
                                      the same R2 credentials as migrate-r2-hls.
                                      Use --types to do one class at a time
                                      (default: all four). See
                                      CATALOG_BACKEND_DEVELOPMENT.md
                                      "Migrating auxiliary asset URLs to R2".

  rollback-r2-assets <id> [--types=t1,t2,...]
                          [--to-url=<url>] [--dry-run]
                                      Roll a row's auxiliary asset columns
                                      back from r2: to the original NOAA URLs.
                                      Original URL recovered from the SOS
                                      snapshot by legacy_id; --to-url=<url>
                                      overrides for non-SOS catalogs
                                      (requires --types=<single-type>).
                                      PATCHes the column first (commit point),
                                      then deletes the R2 object (cleanup;
                                      non-fatal).

  rollback-r2-assets --from-stdin [--dry-run]
                                      Bulk rollback. Reads NDJSON from stdin
                                      (one { "dataset_id", "asset_type" } per
                                      line) and runs the per-asset pipeline
                                      sequentially. Continues past failures
                                      and prints an aggregate summary. Pipe
                                      a filtered slice of the migration's
                                      Grafana telemetry to roll back a
                                      specific subset.

  migrate-r2-tours [--dry-run] [--limit=N] [--id=<id>]
                   [--pace-ms=N]
                                      Migrate per-row SOS tour.json files (and
                                      their sibling overlay / audio / 360-pano
                                      assets) from NOAA CloudFront to R2 under
                                      tours/<id>/tour.json + sibling paths.
                                      Per-row atomic — a row's tour.json is
                                      only PATCHed after every sibling has
                                      uploaded successfully. Idempotent —
                                      rows already on r2: skip. External URLs
                                      (YouTube embeds, Vimeo, popup web links)
                                      are left verbatim. Requires the same R2
                                      credentials as migrate-r2-hls /
                                      migrate-r2-assets. See
                                      CATALOG_BACKEND_DEVELOPMENT.md
                                      "Migrating tour.json files to R2".

  rollback-r2-tours <id> [--to-url=<url>] [--dry-run]
                                      Roll a row's run_tour_on_load back from
                                      r2: to the original NOAA URL. Original
                                      URL recovered from the SOS snapshot by
                                      legacy_id; --to-url=<url> overrides for
                                      non-SOS catalogs. PATCHes the column
                                      first (commit point), then deletes the
                                      R2 prefix tours/<id>/ (every uploaded
                                      tour.json + sibling at once;
                                      non-fatal — leaves orphans on failure
                                      with the catalog still correct).

  rollback-r2-tours --from-stdin [--dry-run]
                                      Bulk rollback. Reads NDJSON from stdin
                                      (one { "dataset_id" } per line) and
                                      runs the per-row pipeline sequentially.
                                      Continues past failures and prints an
                                      aggregate summary. Pipe a filtered
                                      slice of the migration's Grafana
                                      telemetry to roll back a specific
                                      subset.

  frames list <id> [--limit=N] [--cursor=X] [--at=ISO]
              [--from=ISO --to=ISO]
                                      List the frames of an image-sequence
                                      dataset. Streams the public-API JSON
                                      response (count + per-frame rows with
                                      index / displayName / originalFilename /
                                      timestamp / contentDigest / url + an
                                      optional cursor). Pipe into
                                      \`jq -r '.frames[].url' | xargs -n1 curl -O\`
                                      for a bulk fetch. \`--at\` returns the
                                      single closest frame and wins over
                                      \`--from\`/\`--to\`.

  frames get <id> <index>             Print the per-frame R2 URL for one
                                      frame of an image-sequence dataset.
                                      Uses the 302 redirect from
                                      /api/v1/datasets/{id}/frames/{index}
                                      under the hood; stdout is just the
                                      Location target so the typical
                                      pipeline is
                                      \`terraviz frames get DS 47 | xargs curl -O\`.

Global flags:
  --server <url>                      Server base URL (default https://terraviz.app)
  --insecure-local                    Skip Access auth (use for localhost dev)
  --client-id <id>                    Cloudflare Access service-token client id
  --client-secret <secret>            Cloudflare Access service-token client secret
  --json                              Print full JSON output for me / list / preview

Environment variables:
  TERRAVIZ_SERVER, TERRAVIZ_INSECURE_LOCAL,
  TERRAVIZ_ACCESS_CLIENT_ID, TERRAVIZ_ACCESS_CLIENT_SECRET
`

export function runHelp(ctx: CommandContext): number {
  ctx.stdout.write(HELP_TEXT)
  return 0
}

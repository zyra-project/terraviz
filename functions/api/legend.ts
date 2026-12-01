// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Cloudflare Pages Function — /api/legend
 *
 * Proxies legend image fetches from external origins (e.g. NOAA's
 * CloudFront) so the browser avoids CORS restrictions when encoding
 * images as base64 for LLM vision context. Its one caller is Orbit's
 * background legend description (`src/services/docentService.ts`),
 * which treats any non-OK answer as "no legend" and carries on.
 *
 * GET /api/legend?url=<encoded-image-url>
 *
 * **Whatever this returns is served from the node's own origin**, so
 * every rule here is about what may be put there:
 *
 * - **Destinations are an allow-list, not a blocklist.** The hosts the
 *   catalog's legends live on, the node's own R2 public base, and any
 *   exact hostname the operator adds in `LEGEND_PROXY_HOSTS`. An open
 *   proxy let anyone put any image on the node's origin, and let any
 *   website use the node to fetch for it.
 * - **Redirects are refused**, since a check on the first URL says
 *   nothing about where a redirect goes. Every catalog legend host
 *   answers directly.
 * - **Raster types only.** An SVG opened as a page runs its script on
 *   the origin that served it, with the visitor's session. Only PNG,
 *   JPEG, WebP and GIF pass, and the response carries the type chosen
 *   here, never upstream's string.
 * - **Every response is inert as a document**: `nosniff`, a sandboxing
 *   CSP that allows nothing, and an attachment disposition. Belt and
 *   braces, so a later change that admitted a scriptable type still
 *   could not run it. The caller reads the body with `fetch()`, which
 *   none of the three affects.
 * - **Bounded size**, checked against `Content-Length` and counted
 *   while reading.
 * - **No reflected CORS.** The caller is same-origin and needs none;
 *   only this node and the local dev servers get the header.
 */

export interface LegendEnv {
  /** Public origin of the node's R2 assets (`r2-public-url.ts`). An
   *  `r2:` legend resolves under it, so its host is always allowed. */
  R2_PUBLIC_BASE?: string
  /** Extra hosts a node's legends live on: comma-separated exact
   *  hostnames, no wildcards. For a catalog whose `legend_ref` values
   *  point somewhere other than the defaults. */
  LEGEND_PROXY_HOSTS?: string
}

interface LegendSource {
  host: string
  /** Required path prefix, for a host shared by many owners. */
  pathPrefix?: string
}

/** Where the catalog's legends live. Every one of the 90 legends in the
 *  bundled SOS list is on one of these, as PNG or JPEG. `s3.amazonaws.com`
 *  is shared by every bucket on it, so it is held to the one bucket. */
const DEFAULT_SOURCES: readonly LegendSource[] = [
  { host: 'd3sik7mbbzunjo.cloudfront.net' },
  { host: 's3.amazonaws.com', pathPrefix: '/metadata.sosexplorer.gov/' },
]

const ALLOWED_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/** Largest legend served. Colour bars are tens of kilobytes. */
export const MAX_LEGEND_BYTES = 5 * 1024 * 1024

const DEV_ORIGINS: ReadonlySet<string> = new Set(['http://localhost:5173', 'http://localhost:4173'])

/** A hostname as an operator would write one: labels of letters,
 *  digits and hyphens. Anything else in `LEGEND_PROXY_HOSTS` is
 *  ignored rather than trusted. */
const HOSTNAME_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

function sourcesFor(env: LegendEnv): LegendSource[] {
  const sources: LegendSource[] = [...DEFAULT_SOURCES]
  const base = env.R2_PUBLIC_BASE?.trim()
  if (base) {
    try {
      const u = new URL(base)
      if (u.protocol === 'https:') {
        const path = u.pathname.replace(/\/+$/, '')
        sources.push({ host: u.hostname, pathPrefix: path ? `${path}/` : undefined })
      }
    } catch { /* an unparseable base adds nothing */ }
  }
  for (const raw of (env.LEGEND_PROXY_HOSTS ?? '').split(',')) {
    const host = raw.trim().toLowerCase()
    if (HOSTNAME_RE.test(host)) sources.push({ host })
  }
  return sources
}

/** Is this a URL the proxy may fetch? HTTPS on the default port, no
 *  credentials, and an exact host (and path prefix, where one is set)
 *  from the allow-list. The URL parser has already resolved `..`
 *  segments, encoded or not, so a prefix check cannot be walked out of. */
export function isAllowedLegendUrl(urlStr: string, env: LegendEnv): boolean {
  let url: URL
  try {
    url = new URL(urlStr)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false
  const host = url.hostname.toLowerCase()
  return sourcesFor(env).some(s => s.host === host && (!s.pathPrefix || url.pathname.startsWith(s.pathPrefix)))
}

/** The media type alone, lowercased, or null when there is none. */
export function mediaType(contentType: string | null): string | null {
  if (!contentType) return null
  const type = contentType.split(';')[0].trim().toLowerCase()
  return type || null
}

function allowedOrigin(origin: string | null, requestUrl: string): string | null {
  if (!origin) return null
  if (DEV_ORIGINS.has(origin)) return origin
  try {
    return origin === new URL(requestUrl).origin ? origin : null
  } catch {
    return null
  }
}

/** Headers every answer carries, success or not. */
function baseHeaders(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Vary': 'Origin',
  }
  if (origin) headers['Access-Control-Allow-Origin'] = origin
  return headers
}

function refuse(message: string, status: number, origin: string | null): Response {
  return new Response(message, {
    status,
    headers: { ...baseHeaders(origin), 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

/** Read a body up to `limit` bytes; null if it runs past. */
async function readBounded(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!body) return new Uint8Array(new ArrayBuffer(0))
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel().catch(() => {})
      return null
    }
    chunks.push(value)
  }
  const out = new Uint8Array(new ArrayBuffer(total))
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export const onRequestGet: PagesFunction<LegendEnv> = async (context) => {
  const origin = allowedOrigin(context.request.headers.get('Origin'), context.request.url)
  const target = new URL(context.request.url).searchParams.get('url')

  if (!target) return refuse('Missing url parameter', 400, origin)
  if (!isAllowedLegendUrl(target, context.env)) return refuse('URL not allowed', 403, origin)

  let upstream: Response
  try {
    upstream = await fetch(target, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SOS-Docent-LegendProxy/1.0)' },
      redirect: 'manual',
    })
  } catch {
    return refuse('Failed to fetch upstream image', 502, origin)
  }

  if (upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel().catch(() => {})
    return refuse('Upstream redirected', 502, origin)
  }
  if (!upstream.ok) {
    await upstream.body?.cancel().catch(() => {})
    return refuse(`Upstream returned ${upstream.status}`, 502, origin)
  }

  const type = mediaType(upstream.headers.get('Content-Type'))
  if (!type || !ALLOWED_TYPES.has(type)) {
    await upstream.body?.cancel().catch(() => {})
    return refuse('Upstream response is not a supported image type', 415, origin)
  }

  const declared = Number(upstream.headers.get('Content-Length'))
  if (Number.isFinite(declared) && declared > MAX_LEGEND_BYTES) {
    await upstream.body?.cancel().catch(() => {})
    return refuse('Legend too large', 413, origin)
  }
  const body = await readBounded(upstream.body, MAX_LEGEND_BYTES)
  if (!body) return refuse('Legend too large', 413, origin)

  return new Response(body, {
    headers: {
      ...baseHeaders(origin),
      'Content-Type': type,
      'Content-Disposition': 'attachment; filename="legend"',
      'Cache-Control': 'public, max-age=3600',
    },
  })
}

export const onRequestOptions: PagesFunction<LegendEnv> = async (context) => {
  const origin = allowedOrigin(context.request.headers.get('Origin'), context.request.url)
  if (!origin) return new Response(null, { status: 403, headers: { 'Vary': 'Origin' } })
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Vary': 'Origin',
    },
  })
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * GET/HEAD /api/v1/media/video-proxy?url=<mp4> — a CORS-adding,
 * Range-passing stream proxy for direct video files from registered
 * video sources (task: video-sitemap media source, decision #4).
 *
 * Why it exists: a companion tour plays a picked event video with a
 * native `<video>`. In 2D that works against any host, but the immersive
 * (VR/AR) path wraps the element in a `THREE.VideoTexture`, and WebGL
 * refuses a cross-origin upload unless the response carries
 * `Access-Control-Allow-Origin`. Agency CDNs (NOAA's included) send none.
 * This same-origin proxy adds ACAO and forwards Range requests so
 * seeking still works, letting VR play the video the 2D path already can.
 *
 * NOT an open proxy: the requested URL's host must be on the allowlist
 * derived from ENABLED video sources' indexed content
 * (`allowlistedContentHosts`) — a host earns trust only by an operator
 * registering a source that serves it. A non-http(s) URL, an
 * unrecognised host, or a missing DB is refused before any upstream
 * fetch. Public (unauthenticated) by design — it serves approved-event
 * tours on the public site — but bounded by that allowlist.
 */

import type { CatalogEnv } from '../_lib/env'
import { allowlistedContentHosts } from '../_lib/video-index-store'

/** Upstream request timeout. Video is streamed, so this bounds the
 *  time-to-first-byte, not the whole transfer. */
const UPSTREAM_TIMEOUT_MS = 15_000

/** How long a resolved allowlist is reused before re-reading D1. A
 *  single `<video>` fires many GET/HEAD Range requests, so re-querying
 *  the allowlist on every one adds needless D1 latency/cost to the
 *  streaming path. The set only changes when sources are (re)indexed or
 *  toggled, so a short staleness window is fine — a just-removed host
 *  stays proxyable for at most this long. */
const ALLOWLIST_TTL_MS = 30_000

/** Per-D1-binding TTL cache. Keyed by the binding object (a WeakMap) so
 *  it caches across requests within one Worker isolate in production,
 *  while staying isolated per test (each test uses a distinct DB). */
const allowlistCache = new WeakMap<object, { hosts: Set<string>; expires: number }>()

async function cachedAllowlistedHosts(db: D1Database): Promise<Set<string>> {
  const now = Date.now()
  const cached = allowlistCache.get(db as object)
  if (cached && cached.expires > now) return cached.hosts
  const hosts = await allowlistedContentHosts(db)
  allowlistCache.set(db as object, { hosts, expires: now + ALLOWLIST_TTL_MS })
  return hosts
}

/** Response headers copied from upstream when present — everything a
 *  media element needs to play + seek. `content-type` is handled
 *  separately (restricted to a media allowlist), NOT blindly forwarded. */
const FORWARD_HEADERS = [
  'content-length',
  'content-range',
  'accept-ranges',
  'last-modified',
  'etag',
  'cache-control',
]

/** Content types this proxy will pass through verbatim. Anything else
 *  (notably `text/html`) is neutralized to `application/octet-stream` so
 *  an upstream — reached directly or via a redirect — can never have its
 *  body executed as HTML/script on THIS app's origin. Matched on the
 *  media type only (parameters like `; charset` are ignored). */
const ALLOWED_CONTENT_TYPE_RE = /^(?:video\/|audio\/|image\/|application\/(?:vnd\.apple\.mpegurl|x-mpegurl|dash\+xml|octet-stream)\b)/i

/** The content-type to advertise: the upstream's media type, parsed and
 *  re-emitted alone, when it is a media type; else a non-renderable
 *  default. Never upstream's string: `video/mp4, text/html` matches the
 *  prefix rule, and a browser takes the last type in a list. SVG is
 *  the exception among `image/` types: opened as a page it is a
 *  document that runs script, on this app's origin. */
function safeContentType(upstream: string | null): string {
  const type = upstream?.split(';')[0].trim().toLowerCase() ?? ''
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(type)) return 'application/octet-stream'
  // Any `+xml` type is rendered as an XML document when opened, where
  // XHTML script runs (SVG among them); only the DASH manifest is media.
  if (!ALLOWED_CONTENT_TYPE_RE.test(type) || (type.endsWith('+xml') && type !== 'application/dash+xml')) {
    return 'application/octet-stream'
  }
  return type
}

/** Off-list redirect pairs already logged by this isolate, so a video
 *  that redirects is logged once rather than on every Range request. */
const loggedRedirects = new Set<string>()

/** On every answer, so nothing this proxy serves can run as a document
 *  on the app's origin, whatever its type: browsers render any `+xml`
 *  type (a DASH manifest included) as an XML document, where XHTML
 *  script runs. A CSP on a response a `<video>` or hls.js consumes has
 *  no effect on playback; it applies only when the response is opened
 *  as a page. */
const INERT_DOCUMENT_HEADERS: Record<string, string> = {
  // `media-src` / `img-src 'self'` so a video or image opened directly
  // still shows in the browser's own media page; `sandbox` blocks
  // script there whatever else is allowed.
  'Content-Security-Policy': "default-src 'none'; media-src 'self'; img-src 'self'; sandbox",
  'X-Content-Type-Options': 'nosniff',
}

function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
  }
}

function refuse(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders(), ...INERT_DOCUMENT_HEADERS },
  })
}

export const onRequestOptions: PagesFunction<CatalogEnv> = async () =>
  new Response(null, { status: 204, headers: corsHeaders() })

async function handle(context: Parameters<PagesFunction<CatalogEnv>>[0], method: 'GET' | 'HEAD'): Promise<Response> {
  if (!context.env.CATALOG_DB) return refuse(503, 'CATALOG_DB is not configured.')

  const raw = new URL(context.request.url).searchParams.get('url')
  if (!raw) return refuse(400, 'A `url` query parameter is required.')
  let target: URL
  try {
    target = new URL(raw)
  } catch {
    return refuse(400, 'Malformed `url`.')
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return refuse(400, '`url` must be http(s).')
  }

  // Only proxy hosts a registered, enabled source actually serves.
  const allowed = await cachedAllowlistedHosts(context.env.CATALOG_DB)
  if (!allowed.has(target.hostname.toLowerCase())) {
    return refuse(403, 'This host is not a registered video source.')
  }

  // Forward the client's Range so partial-content seeking works.
  const upstreamHeaders: Record<string, string> = {}
  const range = context.request.headers.get('Range')
  if (range) upstreamHeaders['Range'] = range

  let upstream: Response
  try {
    upstream = await fetch(target.toString(), {
      method,
      headers: upstreamHeaders,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      redirect: 'follow',
    })
  } catch {
    return refuse(502, 'Could not reach the upstream video.')
  }

  // Redirects are followed, wherever they land: agency CDNs move video
  // to another host (Ocean Today's videos all 301 from
  // oceantoday.noaa.gov to cdn.oceanservice.noaa.gov), and the index
  // records only the host a sitemap names. Refusing an off-list landing
  // broke every such video. What keeps this safe is that nothing it
  // serves can run as a document (`INERT_DOCUMENT_HEADERS`,
  // `safeContentType`). An off-list landing is logged so an operator
  // can see where a source's video actually comes from; holding
  // redirects to vouched hosts needs the final host recorded at index
  // time.
  if (upstream.url) {
    let finalHost = ''
    try {
      finalHost = new URL(upstream.url).hostname.toLowerCase()
    } catch { /* logged below as an unparseable host */ }
    const pair = `${target.hostname} -> ${finalHost || '(unparseable)'}`
    if (finalHost !== target.hostname.toLowerCase() && !allowed.has(finalHost) && !loggedRedirects.has(pair)) {
      if (loggedRedirects.size >= 256) loggedRedirects.clear()
      loggedRedirects.add(pair)
      console.warn(`[video-proxy] ${target.hostname} redirected to unregistered host ${finalHost || '(unparseable)'}`)
    }
  }

  const headers = new Headers(corsHeaders())
  for (const name of FORWARD_HEADERS) {
    const value = upstream.headers.get(name)
    if (value) headers.set(name, value)
  }
  // Restrict content-type to media + forbid MIME sniffing, so a body
  // served through this same-origin proxy can never execute as HTML on
  // the app's origin (the upstream, or a redirect target, is untrusted).
  headers.set('Content-Type', safeContentType(upstream.headers.get('content-type')))
  for (const [name, value] of Object.entries(INERT_DOCUMENT_HEADERS)) headers.set(name, value)
  // A HEAD has no body; a GET streams the upstream body straight through.
  return new Response(method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  })
}

export const onRequestGet: PagesFunction<CatalogEnv> = context => handle(context, 'GET')
export const onRequestHead: PagesFunction<CatalogEnv> = context => handle(context, 'HEAD')

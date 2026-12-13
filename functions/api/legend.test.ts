// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * /api/legend serves what it fetches from the node's own origin, so
 * these pin the rules that keep that safe: an allow-list of hosts, no
 * redirects, raster types only, headers that make every answer inert
 * as a document, a size bound, and no reflected CORS.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_LEGEND_BYTES, isAllowedLegendUrl, mediaType, onRequestGet, onRequestOptions, type LegendEnv } from './legend'

const NODE = 'https://node.example.org'
const CDN_LEGEND = 'https://d3sik7mbbzunjo.cloudfront.net/land/drought_2015-2020/colorbar-drought.png'
const S3_LEGEND = 'https://s3.amazonaws.com/metadata.sosexplorer.gov/extras/migration_2015/colorbar.png'
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

afterEach(() => vi.unstubAllGlobals())

/** A request stub: happy-dom strips `Origin` from a real Request. */
function ctx(target: string | null, opts: { origin?: string | null; env?: LegendEnv } = {}) {
  const url = target === null ? `${NODE}/api/legend` : `${NODE}/api/legend?url=${encodeURIComponent(target)}`
  const origin = opts.origin === undefined ? null : opts.origin
  const request = {
    url,
    method: 'GET',
    headers: { get: (name: string) => (name.toLowerCase() === 'origin' ? origin : null) },
  } as unknown as Request
  return {
    request,
    env: opts.env ?? {},
    params: {},
    data: {},
    waitUntil: () => {},
    passThroughOnException: () => {},
    next: async () => new Response(null),
    functionPath: '/api/legend',
  } as unknown as Parameters<typeof onRequestGet>[0]
}

/** Stub upstream with one response; returns the spy. */
function upstream(body: BodyInit | null, init: ResponseInit) {
  const fetchFn = vi.fn(async (_url: string, _init?: RequestInit) => new Response(body, init))
  vi.stubGlobal('fetch', fetchFn)
  return fetchFn
}

describe('isAllowedLegendUrl', () => {
  it('allows the catalog legend hosts', () => {
    expect(isAllowedLegendUrl(CDN_LEGEND, {})).toBe(true)
    expect(isAllowedLegendUrl(S3_LEGEND, {})).toBe(true)
  })

  it('holds the shared S3 endpoint to the one bucket, after path normalisation', () => {
    expect(isAllowedLegendUrl('https://s3.amazonaws.com/attacker-bucket/x.png', {})).toBe(false)
    expect(isAllowedLegendUrl('https://s3.amazonaws.com/metadata.sosexplorer.gov/../attacker/x.png', {})).toBe(false)
    expect(isAllowedLegendUrl('https://s3.amazonaws.com/metadata.sosexplorer.gov/%2e%2e/attacker/x.png', {})).toBe(false)
    expect(isAllowedLegendUrl('https://s3.amazonaws.com/metadata.sosexplorer.gov.attacker/x.png', {})).toBe(false)
  })

  it('refuses any other host, scheme, port or credentials', () => {
    expect(isAllowedLegendUrl('https://attacker.example/x.svg', {})).toBe(false)
    expect(isAllowedLegendUrl('https://d3sik7mbbzunjo.cloudfront.net.attacker.example/x.png', {})).toBe(false)
    expect(isAllowedLegendUrl('http://d3sik7mbbzunjo.cloudfront.net/x.png', {})).toBe(false)
    expect(isAllowedLegendUrl('https://d3sik7mbbzunjo.cloudfront.net:8443/x.png', {})).toBe(false)
    expect(isAllowedLegendUrl('https://user:pw@d3sik7mbbzunjo.cloudfront.net/x.png', {})).toBe(false)
    expect(isAllowedLegendUrl('not a url', {})).toBe(false)
  })

  it('allows the R2 public base host, under its path when it has one', () => {
    expect(isAllowedLegendUrl('https://assets.example.org/legends/a.png', { R2_PUBLIC_BASE: 'https://assets.example.org' })).toBe(true)
    const withPath = { R2_PUBLIC_BASE: 'https://cdn.example.org/terraviz/' }
    expect(isAllowedLegendUrl('https://cdn.example.org/terraviz/a.png', withPath)).toBe(true)
    expect(isAllowedLegendUrl('https://cdn.example.org/other/a.png', withPath)).toBe(false)
    expect(isAllowedLegendUrl('https://assets.example.org/a.png', { R2_PUBLIC_BASE: 'http://assets.example.org' })).toBe(false)
  })

  it('adds the operator hosts as exact names and ignores anything else in the list', () => {
    const env = { LEGEND_PROXY_HOSTS: ' Legends.Example.org , *.example.net, https://x.example.com, ' }
    expect(isAllowedLegendUrl('https://legends.example.org/a.png', env)).toBe(true)
    expect(isAllowedLegendUrl('https://sub.legends.example.org/a.png', env)).toBe(false)
    expect(isAllowedLegendUrl('https://a.example.net/a.png', env)).toBe(false)
    expect(isAllowedLegendUrl('https://x.example.com/a.png', env)).toBe(false)
  })
})

describe('mediaType', () => {
  it('drops parameters and case', () => {
    expect(mediaType('IMAGE/SVG+XML; charset=utf-8')).toBe('image/svg+xml')
    expect(mediaType('image/png')).toBe('image/png')
    expect(mediaType(null)).toBeNull()
    expect(mediaType('  ')).toBeNull()
  })
})

describe('GET /api/legend', () => {
  it('serves an allowed PNG with the type it chose and inert-document headers', async () => {
    const fetchFn = upstream(PNG, { status: 200, headers: { 'Content-Type': 'image/png; charset=binary' } })
    const res = await onRequestGet(ctx(CDN_LEGEND))
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('image/png')
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(res.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox")
    expect(res.headers.get('Content-Disposition')).toMatch(/^attachment/)
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG)
    expect(fetchFn.mock.calls[0][1]?.redirect).toBe('manual')
  })

  it('refuses SVG however it is spelled', async () => {
    for (const type of ['image/svg+xml', 'IMAGE/SVG+XML; charset=utf-8', 'image/svg+xml;foo=bar']) {
      upstream('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', { status: 200, headers: { 'Content-Type': type } })
      const res = await onRequestGet(ctx(CDN_LEGEND))
      expect(res.status, type).toBe(415)
      expect(res.headers.get('Content-Type')).toMatch(/^text\/plain/)
      expect(res.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox")
    }
  })

  it('refuses a response with no type, or a non-image one', async () => {
    upstream(PNG, { status: 200 })
    expect((await onRequestGet(ctx(CDN_LEGEND))).status).toBe(415)
    upstream('<html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } })
    expect((await onRequestGet(ctx(CDN_LEGEND))).status).toBe(415)
  })

  it('refuses a redirect rather than following it', async () => {
    upstream(null, { status: 302, headers: { Location: 'https://attacker.example/x.svg' } })
    const res = await onRequestGet(ctx(CDN_LEGEND))
    expect(res.status).toBe(502)
  })

  it('never fetches a destination off the allow-list', async () => {
    const fetchFn = upstream(PNG, { status: 200, headers: { 'Content-Type': 'image/png' } })
    const res = await onRequestGet(ctx('https://attacker.example/x.png'))
    expect(res.status).toBe(403)
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('answers 400 with no url', async () => {
    expect((await onRequestGet(ctx(null))).status).toBe(400)
  })

  it('maps an upstream error to 502', async () => {
    upstream('nope', { status: 404, headers: { 'Content-Type': 'text/plain' } })
    expect((await onRequestGet(ctx(CDN_LEGEND))).status).toBe(502)
  })

  it('refuses an oversize legend by its declared length', async () => {
    upstream(PNG, { status: 200, headers: { 'Content-Type': 'image/png', 'Content-Length': String(MAX_LEGEND_BYTES + 1) } })
    expect((await onRequestGet(ctx(CDN_LEGEND))).status).toBe(413)
  })

  it('refuses an oversize legend that declares no length', async () => {
    const chunk = new Uint8Array(1024 * 1024)
    let sent = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent > MAX_LEGEND_BYTES) return controller.close()
        sent += chunk.byteLength
        controller.enqueue(chunk)
      },
    })
    upstream(stream, { status: 200, headers: { 'Content-Type': 'image/png' } })
    expect((await onRequestGet(ctx(CDN_LEGEND))).status).toBe(413)
  })

  it('sends CORS only to this node and the dev servers', async () => {
    upstream(PNG, { status: 200, headers: { 'Content-Type': 'image/png' } })
    expect((await onRequestGet(ctx(CDN_LEGEND, { origin: 'https://attacker.example' }))).headers.get('Access-Control-Allow-Origin')).toBeNull()
    upstream(PNG, { status: 200, headers: { 'Content-Type': 'image/png' } })
    expect((await onRequestGet(ctx(CDN_LEGEND, { origin: NODE }))).headers.get('Access-Control-Allow-Origin')).toBe(NODE)
    upstream(PNG, { status: 200, headers: { 'Content-Type': 'image/png' } })
    expect((await onRequestGet(ctx(CDN_LEGEND))).headers.get('Access-Control-Allow-Origin')).toBeNull()
  })
})

describe('OPTIONS /api/legend', () => {
  it('refuses a foreign origin and allows this node', async () => {
    expect((await onRequestOptions(ctx(null, { origin: 'https://attacker.example' }))).status).toBe(403)
    const res = await onRequestOptions(ctx(null, { origin: NODE }))
    expect(res.status).toBe(204)
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(NODE)
  })
})

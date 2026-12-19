// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Thin HTTP client wrapping fetch + the Access auth headers.
 *
 * Each method returns either `{ ok: true, status, body }` or
 * `{ ok: false, status, error, errors? }` so command handlers don't
 * need to throw — the CLI's exit-code mapping is "0 if ok, 1 if
 * not". A refusal naming fields (a 400, and the 403 or 409 a data
 * notice choice can draw) comes back with a populated `errors` array
 * and `error: "http_error"`; everything else carries a single `error`
 * string. Branch on `errors[].code` rather than the status: a create
 * answers 409 both for a `legacy_id` already imported, which is final,
 * and for `concurrent_update`, which is safe to send again.
 *
 * The client is generic over the response body type; commands cast
 * to the shape they expect. Cloudflare Pages Functions always emit
 * JSON for these endpoints, so a body that is not JSON, whatever its
 * status, collapses to a synthetic `error: "non_json_response"`
 * envelope with the real status. That includes a 2xx: a path no
 * function serves gets the app's own page, which is how
 * `import-snapshot` recognises a node too old to have a route.
 */

import { authHeaders, type CliConfig } from './config'

export type Result<T> =
  | { ok: true; status: number; body: T }
  | {
      ok: false
      status: number
      error: string
      message?: string
      errors?: Array<{ field: string; code: string; message: string }>
      /** The error envelope as the server sent it, for the members a
       *  route adds beside `error` and `message` (an atlas upload's
       *  `volume_atlas_state`). Absent when the body was not JSON. */
      envelope?: Record<string, unknown>
    }

export interface ClientOptions {
  /** Test-friendly override for the global fetch. */
  fetchImpl?: typeof fetch
}

export class TerravizClient {
  private readonly config: CliConfig
  private readonly fetchImpl: typeof fetch

  constructor(config: CliConfig, options: ClientOptions = {}) {
    this.config = config
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  get serverUrl(): string {
    return this.config.server
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Result<T>> {
    const headers: Record<string, string> = {
      ...authHeaders(this.config),
      Accept: 'application/json',
    }
    const init: RequestInit = { method, headers }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const url = `${this.config.server}${path}`
    let res: Response
    try {
      res = await this.fetchImpl(url, init)
    } catch (e) {
      return { ok: false, status: 0, error: 'network_error', message: String(e) }
    }

    const text = await res.text()
    let parsed: unknown
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      return {
        ok: false,
        status: res.status,
        error: 'non_json_response',
        message: text.slice(0, 200),
      }
    }

    if (res.status >= 200 && res.status < 300) {
      return { ok: true, status: res.status, body: parsed as T }
    }
    const env = (parsed ?? {}) as {
      error?: string
      message?: string
      errors?: Result<unknown> extends { errors: infer E } ? E : never
    }
    return {
      ok: false,
      status: res.status,
      error: env.error ?? 'http_error',
      message: env.message,
      errors: (env as { errors?: Array<{ field: string; code: string; message: string }> })
        .errors,
      envelope:
        typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : undefined,
    }
  }

  // --- Read endpoints ---------------------------------------------

  me<T = unknown>(): Promise<Result<T>> {
    return this.request<T>('GET', '/api/v1/publish/me')
  }

  /** Read this node's identity row (or `{ identity: null }` on a
   *  fresh deploy). Backs `terraviz init-node`'s idempotency check. */
  getNodeIdentity<T = unknown>(): Promise<Result<T>> {
    return this.request<T>('GET', '/api/v1/publish/node-identity')
  }

  /** Provision / update this node's identity row. Backs
   *  `terraviz init-node`. */
  setNodeIdentity<T = unknown>(body: {
    display_name: string
    base_url: string
    description?: string | null
    contact_email?: string | null
    public_key?: string
  }): Promise<Result<T>> {
    return this.request<T>('PUT', '/api/v1/publish/node-identity', body)
  }

  /** The node's data-notice library (`{ notices, undecidedDatasets }`),
   *  readable by any publisher. 503 `migration_missing` without 0062; a
   *  build from before data notices has no such route (a 404, or the
   *  app's page as `non_json_response`). */
  listDataNotices<T = unknown>(): Promise<Result<T>> {
    return this.request<T>('GET', '/api/v1/publish/data-notices')
  }

  /** The node's settings, of which the CLI reads `dataNotices`. */
  getNodeSettings<T = unknown>(): Promise<Result<T>> {
    return this.request<T>('GET', '/api/v1/publish/node-settings')
  }

  list<T = unknown>(query: {
    status?: 'draft' | 'published' | 'retracted'
    limit?: number
    cursor?: string
  } = {}): Promise<Result<T>> {
    const params = new URLSearchParams()
    if (query.status) params.set('status', query.status)
    if (query.limit !== undefined) params.set('limit', String(query.limit))
    if (query.cursor) params.set('cursor', query.cursor)
    const qs = params.toString()
    return this.request<T>('GET', `/api/v1/publish/datasets${qs ? `?${qs}` : ''}`)
  }

  get<T = unknown>(id: string): Promise<Result<T>> {
    return this.request<T>('GET', `/api/v1/publish/datasets/${encodeURIComponent(id)}`)
  }

  /**
   * Phase 3pg/E — list the frames of an image-sequence dataset via
   * the public `/api/v1/datasets/{id}/frames` endpoint. Authenticated
   * publisher endpoints aren't used here because the frame surface
   * inherits the dataset's visibility, and the CLI's typical
   * consumer is an operator or federated-peer appliance that
   * already has read access to whatever the public API exposes.
   *
   * Query parameters mirror the endpoint surface:
   *   - `limit` / `cursor` — pagination
   *   - `from` + `to` (ISO 8601) — inclusive time window; both
   *     must be supplied together
   *   - `at` (ISO 8601) — single closest-frame query; wins over
   *     `from`/`to` when both are present
   *
   * Returns the parsed response body the endpoint emits:
   *   `{ datasetId, count, frames: [...], cursor: string|null }`.
   */
  framesList<T = unknown>(
    id: string,
    query: {
      limit?: number
      cursor?: string
      from?: string
      to?: string
      at?: string
    } = {},
  ): Promise<Result<T>> {
    const params = new URLSearchParams()
    if (query.limit !== undefined) params.set('limit', String(query.limit))
    if (query.cursor !== undefined) params.set('cursor', query.cursor)
    if (query.from !== undefined) params.set('from', query.from)
    if (query.to !== undefined) params.set('to', query.to)
    if (query.at !== undefined) params.set('at', query.at)
    const qs = params.toString()
    return this.request<T>(
      'GET',
      `/api/v1/datasets/${encodeURIComponent(id)}/frames${qs ? `?${qs}` : ''}`,
    )
  }

  /**
   * Phase 3pg/E — fetch the per-frame redirect target via the
   * `/api/v1/datasets/{id}/frames/{index}` endpoint. The endpoint
   * responds with a 302 to the public R2 URL; this method uses
   * `redirect: 'manual'` so we can return the resolved URL plus
   * the RFC 9530 `Content-Digest` without actually downloading
   * the bytes. The operator typically pipes this into `curl -o`.
   *
   * Returns `{ url, contentDigest? }` on the redirect path; an
   * error envelope on 4xx/5xx (404 frame-out-of-range, 503
   * misconfig, etc.).
   */
  async framesGet(
    id: string,
    index: number,
  ): Promise<Result<{ url: string; contentDigest?: string }>> {
    const url = `${this.config.server}/api/v1/datasets/${encodeURIComponent(id)}/frames/${index}`
    let res: Response
    try {
      res = await this.fetchImpl(url, {
        method: 'GET',
        headers: { ...authHeaders(this.config), Accept: 'application/json' },
        redirect: 'manual',
      })
    } catch (e) {
      return { ok: false, status: 0, error: 'network_error', message: String(e) }
    }
    if (res.status === 302) {
      const location = res.headers.get('location')
      if (!location) {
        return {
          ok: false,
          status: res.status,
          error: 'invalid_response',
          message: '302 without a Location header.',
        }
      }
      const contentDigest = res.headers.get('content-digest') ?? undefined
      return { ok: true, status: 302, body: { url: location, contentDigest } }
    }
    // 4xx / 5xx — the endpoint returns the standard JSON error envelope.
    const text = await res.text()
    let parsed: unknown
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      return {
        ok: false,
        status: res.status,
        error: 'non_json_response',
        message: text.slice(0, 200),
      }
    }
    const env = (parsed ?? {}) as { error?: string; message?: string }
    return {
      ok: false,
      status: res.status,
      error: env.error ?? 'http_error',
      message: env.message,
    }
  }

  // --- Write endpoints --------------------------------------------

  createDataset<T = unknown>(body: Record<string, unknown>): Promise<Result<T>> {
    return this.request<T>('POST', '/api/v1/publish/datasets', body)
  }

  updateDataset<T = unknown>(
    id: string,
    body: Record<string, unknown>,
  ): Promise<Result<T>> {
    return this.request<T>(
      'PUT',
      `/api/v1/publish/datasets/${encodeURIComponent(id)}`,
      body,
    )
  }

  publishDataset<T = unknown>(id: string): Promise<Result<T>> {
    return this.request<T>(
      'POST',
      `/api/v1/publish/datasets/${encodeURIComponent(id)}/publish`,
    )
  }

  retractDataset<T = unknown>(id: string): Promise<Result<T>> {
    return this.request<T>(
      'POST',
      `/api/v1/publish/datasets/${encodeURIComponent(id)}/retract`,
    )
  }

  /**
   * Re-enqueue the embed job for an already-published dataset. Used
   * by `terraviz import-snapshot --reindex` (Phase 1d/D) to backfill
   * the Vectorize index after an operator wires up the bindings, or
   * to roll out a future model-version bump as a one-off pass.
   */
  reindexDataset<T = unknown>(id: string): Promise<Result<T>> {
    return this.request<T>(
      'POST',
      `/api/v1/publish/datasets/${encodeURIComponent(id)}/reindex`,
    )
  }

  previewDataset<T = unknown>(
    id: string,
    options: { ttl_seconds?: number } = {},
  ): Promise<Result<T>> {
    return this.request<T>(
      'POST',
      `/api/v1/publish/datasets/${encodeURIComponent(id)}/preview`,
      options.ttl_seconds ? { ttl_seconds: options.ttl_seconds } : {},
    )
  }

  createTour<T = unknown>(body: Record<string, unknown>): Promise<Result<T>> {
    return this.request<T>('POST', '/api/v1/publish/tours', body)
  }

  /**
   * Create / ingest a current event (`terraviz import-events`). The
   * endpoint is idempotent on `(feed_id, external_id)`, so re-runs
   * refresh rather than duplicate, and runs the matcher to propose
   * dataset links. Returns `{ created, event, links }`.
   */
  createEvent<T = unknown>(body: Record<string, unknown>): Promise<Result<T>> {
    return this.request<T>('POST', '/api/v1/publish/events', body)
  }

  /**
   * Server-side registry-driven ingestion pull
   * (`terraviz import-events`, the default mode): the backend iterates
   * its **enabled feed connectors** (EONET + any operator-added RSS
   * feeds), fetches each feed itself, and runs the shared upsert +
   * match (+ slice-C AI enrichment) path. One call ingests everything
   * the node is configured for.
   */
  refreshEvents<T = unknown>(): Promise<Result<T>> {
    return this.request<T>('POST', '/api/v1/publish/events/refresh', {})
  }

  updateTour<T = unknown>(
    id: string,
    body: Record<string, unknown>,
  ): Promise<Result<T>> {
    return this.request<T>(
      'PUT',
      `/api/v1/publish/tours/${encodeURIComponent(id)}`,
      body,
    )
  }

  previewTour<T = unknown>(
    id: string,
    options: { ttl_seconds?: number } = {},
  ): Promise<Result<T>> {
    return this.request<T>(
      'POST',
      `/api/v1/publish/tours/${encodeURIComponent(id)}/preview`,
      options.ttl_seconds ? { ttl_seconds: options.ttl_seconds } : {},
    )
  }

  // --- Zyra workflow endpoints (Phase Z1) --------------------------

  /** Fetch a workflow definition — what the GHA runner executes. */
  getWorkflow<T = unknown>(id: string): Promise<Result<T>> {
    return this.request<T>('GET', `/api/v1/publish/workflows/${encodeURIComponent(id)}`)
  }

  /** Runner lifecycle callback (running / succeeded / failed / canceled). */
  postWorkflowRunStatus<T = unknown>(
    workflowId: string,
    runId: string,
    body: {
      status: 'running' | 'succeeded' | 'failed' | 'canceled'
      gha_run_id?: string | null
      upload_id?: string | null
      error_summary?: string | null
    },
  ): Promise<Result<T>> {
    return this.request<T>(
      'POST',
      `/api/v1/publish/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/status`,
      body,
    )
  }

  // --- Asset upload endpoints (Phase 1b) --------------------------

  /** Initiate an asset upload — mints a Stream direct-upload URL or R2 presigned PUT. */
  initAssetUpload<T = unknown>(
    datasetId: string,
    body: {
      kind: 'data' | 'thumbnail' | 'legend' | 'caption' | 'sphere_thumbnail'
      mime: string
      size: number
      content_digest: string
    },
  ): Promise<Result<T>> {
    return this.request<T>(
      'POST',
      `/api/v1/publish/datasets/${encodeURIComponent(datasetId)}/asset`,
      body,
    )
  }

  /**
   * Initiate an image-sequence upload — the same `POST .../asset`
   * endpoint, routed into the sequence path by the presence of a
   * `frames` array. Mints one presigned PUT per frame + one for the
   * source-filenames JSON blob (`ImageSequenceInitResponse`). The
   * runner re-hashes that blob against `source_filenames_digest`
   * before encoding.
   */
  initImageSequenceUpload<T = unknown>(
    datasetId: string,
    body: {
      kind: 'data' | 'volume'
      mime: string
      size: number
      frames: Array<{ filename: string; digest: string; size: number }>
      source_filenames_digest: string
    },
  ): Promise<Result<T>> {
    return this.request<T>(
      'POST',
      `/api/v1/publish/datasets/${encodeURIComponent(datasetId)}/asset`,
      body,
    )
  }

  /** Finalise an asset upload — server verifies the digest and flips the row. */
  completeAssetUpload<T = unknown>(
    datasetId: string,
    uploadId: string,
  ): Promise<Result<T>> {
    return this.request<T>(
      'POST',
      `/api/v1/publish/datasets/${encodeURIComponent(datasetId)}/asset/${encodeURIComponent(uploadId)}/complete`,
    )
  }

  /**
   * PUT bytes to a presigned R2 URL or POST bytes to a Stream
   * direct-upload URL. Used by the upload command after `initAssetUpload`.
   *
   * For R2: a regular PUT with `Content-Type` matching the SigV4
   * signature.
   * For Stream: multipart/form-data with `file` field — Stream's
   * direct-upload endpoint accepts both raw and multipart; the
   * multipart form is what the dashboard / browser flows use.
   */
  async uploadBytes(
    target: 'r2' | 'stream',
    url: string,
    headers: Record<string, string>,
    body: Uint8Array,
    mime: string,
    filename: string,
  ): Promise<{ ok: boolean; status: number; message?: string }> {
    // The DOM `BodyInit` and `BlobPart` types resolved against
    // `ArrayBuffer` (not `ArrayBufferLike`) — Uint8Array views over
    // a shared buffer fail the structural check. Round-trip through
    // a fresh ArrayBuffer to land on the strictly-typed branch.
    const buffer = body.buffer.slice(
      body.byteOffset,
      body.byteOffset + body.byteLength,
    ) as ArrayBuffer
    let res: Response
    try {
      if (target === 'r2') {
        res = await this.fetchImpl(url, {
          method: 'PUT',
          headers: { ...headers, 'Content-Length': String(body.byteLength) },
          body: buffer,
        })
      } else {
        const form = new FormData()
        form.append('file', new Blob([buffer], { type: mime }), filename)
        res = await this.fetchImpl(url, { method: 'POST', body: form })
      }
    } catch (e) {
      return { ok: false, status: 0, message: String(e) }
    }
    if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status }
    const text = await res.text().catch(() => '')
    return { ok: false, status: res.status, message: text.slice(0, 200) }
  }
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Wire types for portal-bound publisher API responses.
 *
 * Mirrors a subset of the server-side `DatasetRow` and related
 * shapes the portal actually reads — kept here rather than imported
 * from `functions/api/v1/_lib/catalog-store.ts` so the portal
 * doesn't pull server-side types (and their transitive
 * dependencies) into the lazy chunk. The subset is intentionally
 * narrow; we expand it as later sub-phases consume more fields.
 *
 * Fields are documented to match the server-side definitions. A
 * structural drift between portal and server is caught at runtime
 * (the portal renders missing fields as empty / undefined gracefully)
 * rather than at build time, which matches how the rest of the
 * SPA's wire types work.
 */

/** Lifecycle status derived from published_at / retracted_at. */
export type DatasetLifecycle = 'draft' | 'published' | 'retracted'

/**
 * Subset of `DatasetRow` the portal list / detail surfaces
 * consume. The server returns the full row; we cast through this
 * interface to make portal call sites declare which fields they
 * read.
 *
 * The list-view subset is intentionally narrower than the
 * detail-view subset (`PublisherDatasetDetail` below) — the
 * list endpoint serializes every column, but the list page only
 * reads the few it renders.
 */
export interface PublisherDataset {
  id: string
  slug: string
  title: string
  abstract: string | null
  organization: string | null
  format: string
  visibility: string
  created_at: string
  updated_at: string
  published_at: string | null
  retracted_at: string | null
  publisher_id: string | null
  legacy_id: string | null
  /** The row's `thumbnail_ref` resolved to a publicly-readable URL,
   *  for a thumbnail cell in the list table. Null/absent when there's
   *  no thumbnail or it can't be resolved (no R2 public base bound). */
  thumbnail_url?: string | null
  /** Whether the current caller may mutate this row (edit / retract /
   *  delete). The whole catalog is visible to every publisher, but
   *  writes stay owner-scoped, so the portal only shows the mutation
   *  controls when this is true. Absent on older payloads / fixtures,
   *  which the UI treats as editable (`can_edit !== false`) since the
   *  server is the authoritative gate regardless of what the UI
   *  shows. */
  can_edit?: boolean
  /** Whether the caller may publish/retract this row (author-own or
   *  editor/admin-any). Distinct from `can_edit`: a contributor edits
   *  its own draft but can't publish it. Absent → treated as allowed. */
  can_publish?: boolean
  /** The data notice the dataset is assigned (a library entry's id),
   *  or null. Null means either *No notice* or undecided:
   *  `data_notice_decided_at` tells them apart. Absent on a node
   *  without migration 0062 (`docs/DATA_DISCLAIMER_PLAN.md`). */
  data_notice_id?: string | null
  /** When someone last chose this dataset's notice, or null while
   *  nobody has (undecided). */
  data_notice_decided_at?: string | null
  /** The publisher id that made that choice. */
  data_notice_decided_by?: string | null
}

/** A dataset's data-notice choice, as the portal reads it from the
 *  columns: an entry's id, `none` for *No notice*, `undecided` when
 *  nobody has chosen, or null on a node without 0062. The same rule
 *  as the server's `dataNoticeChoice` (`catalog-store.ts`). */
export function dataNoticeChoiceOf(d: PublisherDataset): string | null {
  if (d.data_notice_id === undefined && d.data_notice_decided_at === undefined) return null
  if (d.data_notice_id) return d.data_notice_id
  return d.data_notice_decided_at ? 'none' : 'undecided'
}

/**
 * Full dataset shape the detail page reads. Extends the list-view
 * subset with the auxiliary refs (thumbnail / legend / caption),
 * licensing, attribution, and time-range fields the detail card
 * surfaces.
 */
export interface PublisherDatasetDetail extends PublisherDataset {
  data_ref: string
  thumbnail_ref: string | null
  legend_ref: string | null
  /** What the legend picture says. Absent before migration 0066. */
  legend_description?: string | null
  caption_ref: string | null
  // Render hints (Phase 3d typed metadata) — used by the globe-
  // thumbnail generator to render the dataset the way the live globe
  // does (regional data clips to its bbox, flipped data isn't
  // upside-down, dateline-centered data is oriented right). Optional
  // so older payloads / fixtures without them still type-check;
  // `overlayFromRow` treats absent the same as null.
  bbox_n?: number | null
  bbox_s?: number | null
  bbox_w?: number | null
  bbox_e?: number | null
  lon_origin?: number | null
  is_flipped_in_y?: number | null
  /** Source frames per second for an image-sequence encode. Null /
   *  absent means the catalog default (30). */
  playback_fps?: number | null
  /** `'data-luma'` when the frames encode values rather than colour. */
  render_encoding?: string | null
  /** JSON sidecar (palette + scale) paired with `render_encoding`. */
  color_scale?: string | null
  celestial_body?: string | null
  radius_mi?: number | null
  website_link: string | null
  start_time: string | null
  end_time: string | null
  period: string | null
  run_tour_on_load: string | null
  license_spdx: string | null
  license_url: string | null
  license_statement: string | null
  attribution_text: string | null
  rights_holder: string | null
  doi: string | null
  citation_text: string | null
  /** 1 while a video transcode is in flight (Phase 3pd); NULL/0
   *  otherwise. The detail page polls every 5 s while this is
   *  set and stops once it clears. */
  transcoding?: number | null
  /** ULID of the asset_uploads row whose GHA workflow currently
   *  owns the row's transcoding stamp. Used server-side to
   *  reject overlapping dispatches and to verify /transcode-
   *  complete callbacks; the UI doesn't render it but receives
   *  it so debugging from devtools is straightforward.
   *  Migration 0012. */
  active_transcode_upload_id?: string | null
  /** The 3D volume's four columns as stored (migration 0063; absent on
   *  a node without it): the atlas ref (`r2:` or `url:`), its RFC 6381
   *  codec, and the layout and the volume's own colour scale, both
   *  JSON text. The form sends each back only when it changed, since an
   *  edit that moves `volume_ref` or changes `volume_layout` stops any
   *  atlas encode still running (`docs/VOLUMETRIC_PHASE4_PLAN.md`). */
  volume_ref?: string | null
  volume_codec?: string | null
  volume_layout?: string | null
  volume_color_scale?: string | null
}

export interface ListDatasetsResponse {
  datasets: PublisherDataset[]
  next_cursor: string | null
}

export interface DatasetDetailResponse {
  dataset: PublisherDatasetDetail
  /** The dataset's raw `data_ref` resolved to a publicly-readable
   *  URL (an `r2:` ref → its public origin, a bare URL → itself).
   *  Null when it can't be resolved (no R2 public base bound). The
   *  edit form uses it to offer the globe-thumbnail generator's
   *  "Generate from this dataset's data" one-click path for already-
   *  uploaded image datasets. */
  data_url?: string | null
  /** The dataset's `thumbnail_ref` / `legend_ref` resolved to
   *  publicly-readable URLs, so the edit form can render an actual
   *  image preview of each (not just the `r2:` ref text). Null/absent
   *  when unset or unresolvable. */
  thumbnail_url?: string | null
  legend_url?: string | null
  /** The link the catalog would give the volume's atlas, or null when
   *  it has none; whether the catalog serves the volume at all is
   *  `volume_errors`. */
  volume_url?: string | null
  /** Every reason a publish would refuse the volume as stored, in the
   *  write errors' shape: empty when it would publish, null when the
   *  dataset has no volume (or the node has no volume columns, which
   *  `volume_layout` missing from `dataset` tells apart). */
  volume_errors?: ReadonlyArray<{ field: string; code: string; message: string }> | null
  /** What a publish would let through but the publisher should fix (an
   *  atlas this node encoded that no longer matches the layout or the
   *  2D video), in the same shape; null as `volume_errors` is. */
  volume_warnings?: ReadonlyArray<{ field: string; code: string; message: string }> | null
  /** Decoration arrays sit alongside the row rather than inline
   *  because the server stores them in separate join tables; the
   *  edit form prefills its chip inputs from these. */
  keywords: string[]
  tags: string[]
}

/**
 * Compute the lifecycle status from the timestamp pair the server
 * returns. The server applies the same logic when interpreting
 * `?status=` filters; this client-side derivation lets the portal
 * tag a row with its current lifecycle without an extra API call.
 */
export function lifecycleOf(d: PublisherDataset): DatasetLifecycle {
  if (d.retracted_at) return 'retracted'
  if (d.published_at) return 'published'
  return 'draft'
}

/** Account status on the publishers table. */
export type PublisherStatus = 'pending' | 'active' | 'suspended'

/**
 * Subset of the server-side `publishers` row the admin Users tab
 * reads. The PATCH endpoint accepts `role ∈ admin|publisher|readonly`
 * (service is reserved for machine tokens and not hand-assignable).
 */
export interface PublisherSummary {
  id: string
  email: string
  display_name: string
  affiliation: string | null
  role: string
  is_admin: number
  status: PublisherStatus
  created_at: string
}

export interface ListPublishersResponse {
  publishers: PublisherSummary[]
  next_cursor: string | null
}

/** PATCH body for `/api/v1/publish/publishers/{id}`. */
export interface UpdatePublisherPayload {
  role?: string
  // Only active|suspended are PATCH-able — `pending` is the
  // provisioning default and is rejected by the route.
  status?: 'active' | 'suspended'
  display_name?: string
  affiliation?: string | null
}

/** Why the embedding policy a node enforces differs from what was
 *  saved (`functions/api/v1/publish/node-settings.ts`). */
export type EmbedPolicyProblem = 'unreadable' | 'refused'

/** GET / PUT `/api/v1/publish/node-settings`. `embedding` is absent on
 *  a node whose database predates migration 0057, and on a deploy from
 *  before the setting existed; the portal hides the Embedding card
 *  then. `updatedBy` / `updatedAt` describe whichever section was
 *  saved last. */
export interface NodeSettingsResponse {
  features: Record<string, boolean>
  embedding?: { mode: 'any' | 'list' | 'self'; origins: string[] }
  embeddingProblem?: EmbedPolicyProblem
  /** Absent on a database without migration 0062. */
  dataNotices?: DataNoticeOptions
  updatedBy: string | null
  updatedAt: string | null
}

/** A data-notice library entry as `GET /api/v1/publish/data-notices`
 *  returns it (`functions/api/v1/_lib/data-notice-store.ts`). `icon` is
 *  a string, not `DataNoticeIcon`: a later build's icon reads as
 *  `problem: 'unknown-icon'` and is drawn with the default. */
export interface DataNoticeEntry {
  id: string
  label: string
  text: string
  lang: string
  icon: string
  isDefault: boolean
  /** Datasets assigned this entry, drafts included. Blocks a delete. */
  usage: number
  createdBy: string
  createdAt: string
  updatedBy: string
  updatedAt: string
  /** `unreadable` (shows visitors nothing; may not be assigned),
   *  `unknown-icon` (drawn with the default icon), or a value this
   *  build does not know, which the portal shows as a warning. */
  problem?: string
}

export interface DataNoticesResponse {
  notices: DataNoticeEntry[]
  /** Datasets nobody has decided a notice for. */
  undecidedDatasets: number
}

/** The body of `POST /data-notices` and `PUT /data-notices/:id`. */
export interface DataNoticeInput {
  label: string
  text: string
  lang?: string
  icon?: string
  isDefault?: boolean
}

/** The node's data-notice options (`node-settings.ts`): what an
 *  undecided dataset shows, and whether the output page shows a
 *  dataset that carries a notice (read from 1d). */
export interface DataNoticeOptions {
  undecided: 'none' | 'default'
  output: 'allow' | 'refuse'
}

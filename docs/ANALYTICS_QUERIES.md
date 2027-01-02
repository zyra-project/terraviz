# Analytics queries — schema + sample SQL

Reference for querying the Cloudflare Workers Analytics Engine
dataset (`terraviz_events`) populated by `functions/api/ingest.ts`.
Use these patterns when wiring Grafana panels (`grafana/dashboards/*.json`),
ad-hoc spelunking via `wrangler analytics-engine sql`, or building
a notebook against the AE SQL HTTP API.

For event-shape details (which fields each event carries) see the
`TelemetryEvent` union in [`src/types/index.ts`](../src/types/index.ts)
and the catalog table in [`ANALYTICS_IMPLEMENTATION_PLAN.md`](ANALYTICS_IMPLEMENTATION_PLAN.md).
For the privacy posture see [`PRIVACY.md`](PRIVACY.md).

---

## Dataset name + connection

| Setting | Value |
|---|---|
| Dataset name | `terraviz_events` |
| Binding (in Pages function) | `ANALYTICS` |
| Wrangler config | `wrangler.toml` `[[analytics_engine_datasets]]` |
| SQL API endpoint | `https://api.cloudflare.com/client/v4/accounts/{account_id}/analytics_engine/sql` |

Authentication: a Cloudflare API token with **Account Analytics
Read** permission. Token in `Authorization: Bearer <token>` header
on every request.

---

## Universal column layout

Every datapoint written by `toDataPoint()` lands with the same
positional schema. The first four `blobs[]` are server-stamped
(client cannot influence); event-specific fields follow in
**alphabetical order** of the field name.

| Position | Field | Type | Notes |
|---|---|---|---|
| `index1` | `session_id` | string | Sampling key. Random UUID per launch, never persisted |
| `blob1` | `event_type` | enum | One of the 30+ event types — see catalog below |
| `blob2` | `environment` | enum | `production` / `preview` / `local` (set from `CF_PAGES_BRANCH`) |
| `blob3` | `country` | string | 2-letter ISO from `CF-IPCountry`; `XX` when unknown / Tor |
| `blob4` | `internal` | string | `true` / `false` — Cloudflare Access staff identity present |
| `blob5+` | event-specific strings | string | Alphabetical by field name |
| `double1+` | event-specific numbers | float | Alphabetical by field name; includes `client_offset_ms` when stamped |
| `timestamp` | server-stamped | DateTime | When AE received the datapoint |

> **Important:** because event-specific blobs and doubles are
> alphabetical by field name, adding a new field shifts blob/double
> indexes. Pin queries to a known layout (i.e. write
> `WHERE blob1 = 'layer_loaded'` first, then read positionally
> within that filter) so a future schema addition doesn't silently
> change column meaning.

> **Two direct consumers of these layouts.** The positions below are
> read by (1) Grafana panels and human spelunking, and (2) the
> **nightly export job**, which decodes AE rows back into named fields
> before archiving them to R2 and aggregating them into the D1 rollups
> (`functions/api/v1/_lib/analytics-layouts.ts` — a typed mirror of
> this table, drift-checked against the `TelemetryEvent` union and
> round-tripped through the real encoder in CI). The in-app
> `/publish/analytics` tab is an *indirect* consumer: it reads those
> D1 rollups, not AE positions. When you add or reorder an event
> field, update that registry in the same change, or the archive's
> decoded field names go stale. See
> [`ANALYTICS_STORAGE_AND_ADMIN_PLAN.md`](ANALYTICS_STORAGE_AND_ADMIN_PLAN.md)
> Phase A.

> **Null on the wire is forbidden.** Clients emit `''` for empty
> strings and `0` for empty numbers; the ingest function rejects
> events containing `null` field values with 400. Otherwise a
> skipped field would shift every subsequent field up one position
> within the same `event_type`, so dashboards that pin to specific
> blob/double indexes would see column meanings flip depending on
> which optional fields a particular event populated.

---

## Boilerplate

### Default filters

Every public-facing query should default to `production` traffic
and exclude internal staff dogfood:

```sql
SELECT count() FROM terraviz_events
WHERE blob2 = 'production'
  AND blob4 = 'false'
  AND timestamp > NOW() - INTERVAL '7' DAY
```

### Sampling

AE samples at write time. The `_sample_interval` column tells you
the sample weight. Multiply when summing:

```sql
SELECT sum(_sample_interval) AS estimated_events
FROM terraviz_events
WHERE blob2 = 'production'
```

Use `count()` for cardinality-style questions ("how many distinct
sessions"); use `sum(_sample_interval)` for volume-style questions
("how many events fired").

### Recommended Grafana variables

| Variable | Type | Query |
|---|---|---|
| `$environment` | dropdown | `SELECT DISTINCT blob2 FROM terraviz_events` (default `production`) |
| `$internal` | dropdown | `SELECT DISTINCT blob4 FROM terraviz_events` (default `false`) |
| `$country` | dropdown | `SELECT DISTINCT blob3 FROM terraviz_events ORDER BY blob3` (default `All`) |
| `$range` | time range | Built-in Grafana time range |

---

## Event catalog — blob / double positions

Each section lists the field at each `blob` / `double` index after
the four server-stamped blobs. Order is alphabetical by field name
(matches `toDataPoint()`'s sort).

### `session_start` (Tier A)

| Position | Field |
|---|---|
| `blob5` | `app_version` |
| `blob6` | `aspect_class` |
| `blob7` | `build_channel` |
| `blob8` | `locale` |
| `blob9` | `os` |
| `blob10` | `platform` |
| `blob11` | `resumed` (when present, `'true'`/`'false'`) |
| `blob12` | `schema_version` |
| `blob13` | `screen_class` |
| `blob14` | `viewport_class` |
| `blob15` | `vr_capable` |
| `blob16` | `window_context` — `top` / `top-embed` / `framed` / `framed-embed` |
| `double1` | `client_offset_ms` |

> The `resumed` slot is optional — when absent, fields shift up by
> one. No client sets it today (`initSession` runs once per page),
> so every row so far has `window_context` at `blob15`; filter on
> its presence rather than its position.
> `resumed`'s own slot reads `'true'`/`'false'` only when it is
> there, so a query can tell the two layouts apart. The Product
> Health panel keeps to comparisons in `WHERE` and leaves rows that
> carry `resumed` out (none exist):
>
> ```sql
> SELECT blob15 AS window_context, count(DISTINCT index1) AS sessions
> FROM terraviz_events
> WHERE blob1 = 'session_start'
>   AND blob11 != 'true' AND blob11 != 'false' AND blob15 != ''
> GROUP BY window_context
> ```
>
> A query that must count those rows too reads `blob16` for them,
> e.g. `if(blob11 = 'true', blob16, if(blob11 = 'false', blob16,
> blob15))`; check it on the AE SQL API first, since no panel here
> uses `if()` as a grouping key yet.
>
> `window_context` was appended on 2026-11-06 and sorts after every
> other field, so no existing position moved. Rows from older
> clients have it empty: count it over sessions that report it, not
> over all sessions. The first half says whether the app had its
> own window (`top`) or sat in another page's frame (`framed`); the
> second whether the address carried `?embed=1`. It never names the
> framing page. Read it with three caveats (`PRIVACY_ANALYSIS.md` §9l):
> `framed` also counts the project's own poster, same-origin frames and
> `file:` kiosk pages; in a framed session `viewport_class` and
> `aspect_class` describe the frame, not the visitor's window; and a
> framed session's `session_end` times measure how long the *host* page
> was open, since visibility follows the host page's tab. A page that
> opts out (`telemetry=0`, or Global Privacy Control, on any page)
> sends no `session_start` at all, so every count here is a floor, and
> a share computed from them can be off in either direction.

### `session_end` (Tier A)

| Position | Field |
|---|---|
| `blob5` | `exit_reason` (`pagehide` / `visibilitychange` / `clean`) |
| `double1` | `client_offset_ms` |
| `double2` | `duration_ms` |
| `double3` | `event_count` |
| `double4` | `visible_ms` (page-visible wall clock — idle-tab-aware view time; 0 on rows from clients predating the field) |

### `layer_loaded` (Tier A)

| Position | Field |
|---|---|
| `blob5` | `layer_id` |
| `blob6` | `layer_source` (`network` / `cache` / `hls` / `image`) |
| `blob7` | `slot_index` |
| `blob8` | `trigger` (`browse` / `orbit` / `tour` / `url` / `default` / `output`, the last a dataset an output page's address named, on a globe in web mode, reported only in that page's first minute; a globe sends no `session_start`, so count its visitors as `count(DISTINCT index1)` over these rows) |
| `double1` | `client_offset_ms` |
| `double2` | `load_ms` |

### `layer_unloaded` (Tier A)

| Position | Field |
|---|---|
| `blob5` | `layer_id` |
| `blob6` | `reason` (`replaced` / `home` / `tour` / `manual`) |
| `blob7` | `slot_index` |
| `double1` | `client_offset_ms` |
| `double2` | `dwell_ms` |

Only for a layer that loaded. Before late December 2026 three things were
wrong: leaving a dataset whose load had failed sent one too, and so did a
tour's first load into an empty globe, both with a `dwell_ms` of 0; a
`tour` row carried the `layer_id` of the dataset that came next, with the
dwell of the one that left; and a dataset a tour unloaded without loading
another sent its row only at the next load there, if there was one.

### `camera_settled` (Tier A)

| Position | Field |
|---|---|
| `blob5` | `layer_id` (empty string `''` when no dataset loaded — never null) |
| `blob6` | `projection` (`globe` / `mercator` / `vr` / `ar`) |
| `blob7` | `slot_index` |
| `double1` | `bearing` (degrees, integer-rounded) |
| `double2` | `center_lat` (3 decimals) |
| `double3` | `center_lon` (3 decimals) |
| `double4` | `client_offset_ms` |
| `double5` | `pitch` (degrees) |
| `double6` | `zoom` (2 decimals) |

Emitted on `moveend` (drag release, wheel stop, `flyTo`/`easeTo`
completion). **Auto-rotate moves are excluded** — the 2D globe's
auto-rotate sweeps the centre longitude on a timer, and emitting
those completions would paint a spurious latitude-wide band across
the spatial heatmap, so `mapRenderer` skips the emit while
auto-rotate is driving the camera (it stops on user interaction, so
genuine settles still emit). Interaction means a press, a touch, and
from December 2026 a keyboard or wheel move, whose settles were
dropped before then while auto-rotate was on. Also from December
2026, `mercator` rows (the catalog's Map view, which can no longer be
turned or tilted) always carry `bearing` and `pitch` 0. **Until
December 2026 the exclusion held only in a single-globe layout**;
see below.

"December 2026" here means when each node deployed the change, and on
desktop the first release carrying it: `app_version` on
`session_start` separates desktop builds, while web rows can only be
split by the node's deploy date.

**From December 2026: one row per settle, in every layout.** Three
kinds of row stop:

- **Multi-globe layouts: the moves that keep panels in step.** The
  panels follow the moving one by `jumpTo` on every frame of its
  motion, and each `jumpTo` ended with a `moveend`. Moving one of N
  globes emitted N−1 rows per animation frame, from the other
  panels' `slot_index` values, and auto-rotate's sweep was emitted
  from every panel it reached by sync, for as long as it ran (the
  Tools toggle, or a tour's `setGlobeRotationRate`): exactly the
  latitude band the exclusion above exists to keep out. The client's
  budget let 30 a minute through, so that much reached Analytics
  Engine, and the moved panel's own settle was often among what it
  dropped. Now only the panel moved reports.
- **Every layout: the ease a press cuts off.** A press on a spinning
  globe cancels auto-rotate's ease, which ends with a `moveend` where
  the spin was, not where anyone looked. That row stops, so a press
  that stops the spin and moves nothing reports no settle; the
  camera's next settle does. A press that is a click still sends
  `map_click`.
- **Every layout, single globe included: a move that changed
  nothing** since the camera last rested. The largest source is a
  resize: MapLibre ends every `resize()` with a `moveend` at the same
  camera, and the page resizes a globe whenever its box changes, so
  each frame of a window being resized, devtools opening, a phone
  turning, and every panel on a layout change sent a row. Smaller
  ones: `+` at the zoom limit (MapLibre still runs it, and ends it as
  an ease), and a tour step or reset flight that lands where the
  camera already is, so counts per tour step can drop. A return to
  an earlier position still reports.

**Reading rows from before the change.** `slot_index` alone cannot
separate the synced rows: slot `'0'` rows were emitted too whenever
another panel moved, including the auto-rotate band. Drop whole
sessions instead, by `index1`: those with a `layout_changed` to a
multi-panel layout, or any `camera_settled` row whose `slot_index`
is not `'0'` (which catches a session opened in a multi-panel layout
by address). The other two kinds cannot be told apart from a real
settle after the fact. A cut-off ease is one row per press. A move
that changed nothing is a row per no-op key, but resizes come in
bursts, one row a frame while a window is dragged, up to the 30-a-
minute budget: a run of rows from one session at one camera within a
few seconds is most likely a resize, not attention held there.

**VR and AR rows (`blob6` `vr` / `ar`) across the Phase 3c deploy**
(`docs/VOLUMETRIC_DATA_PLAN.md`, the VR globe growing away from the
viewer past 1×). From that deploy `center_lat` / `center_lon` are the
point under the gaze. Before it the gaze was cast against a sphere
twice the globe's size, and the longitude was read on the wrong axis:

- **`center_lon` was 90° minus the true longitude.** For those rows,
  `90 - double3`, brought back into (−180, 180], is the longitude.
- **A row whose `zoom` (`double6`) is 4 or more read the far side of
  the globe**, since at that zoom the head was inside the doubled
  sphere and the cast found its exit. Drop them:
  `NOT (blob6 IN ('vr', 'ar') AND double6 >= 4)`. Below 4 the point is
  near the true one for a gaze at the globe's middle, off by more
  toward its edge, and **for a gaze past the edge not on the globe at
  all**: from the default pose at 1× the drawn globe spans 18.9° from
  its centre and the doubled sphere 40.5°, so a gaze at the space
  beside the globe still made a row. No filter removes those.
- **VR and AR row counts fall at the deploy** with no change in use:
  a gaze off the drawn globe, and every gaze once the head was inside
  the doubled sphere, made a row before it and makes none after
  (`gazeOnGlobe` finds no point). This reaches the Spatial attention
  dashboard's "Total camera_settled events" and "2D vs VR/AR" panels.
- **Which side of the deploy a row is on.** By the node's deploy date
  (on desktop, the first release carrying it), but a headset tab
  loaded before the deploy keeps the old reading until it reloads, so
  classify each session by when it began, its `session_start` row's
  timestamp (or its first row's, `min(timestamp)` per `index1`),
  rather than each row by its own. A page served from a cache just
  after the deploy can still run the old code, so a few sessions there
  may be misread.
  `TELEMETRY_SCHEMA_VERSION` is unchanged (the maintainer's call; a bump
  would split sessions exactly through `session_start`'s
  `schema_version`).

The `zoom` itself is unchanged in code, `log2(scale / distance to the
globe's centre) + 4`, but past 1× the centre now recedes as the globe
grows, so the same scale reads lower, and it never reaches 5:

| Globe scale | `zoom` before | `zoom` after |
|---|---|---|
| 1× | 3.38 | 3.38 |
| 2× | 4.38 | 3.97 |
| 2.5× (the old limit) | 4.70 | 4.13 |
| 10× | n/a | 4.73 |
| 20× (the new limit) | n/a | 4.86 |

(From the default standing pose, 1.54 m from the globe's centre.) So
the Spatial attention dashboard's `zoom_bucket` puts every VR and AR
row in Wide or Mid, a 20× view of a single state included; it was
never MapLibre's zoom, and a better proxy (the distance to the
surface) is a telemetry change for its own pull request. Before the
deploy VR zoom already stopped at 4.70 (2.5×), so no VR row was ever
Close.

### `map_click` (Tier A)

| Position | Field |
|---|---|
| `blob5` | `hit_id` (empty string `''` for bare-surface clicks — never null) |
| `blob6` | `hit_kind` (`surface` / `marker` / `feature` / `region`) |
| `blob7` | `slot_index` |
| `double1` | `client_offset_ms` |
| `double2` | `lat` (3 decimals) |
| `double3` | `lon` (3 decimals) |
| `double4` | `zoom` |

### `viewport_focus` / `layout_changed` (Tier A)

| Position | Field (viewport_focus) | Field (layout_changed) |
|---|---|---|
| `blob5` | `layout` | `layout` |
| `blob6` | `slot_index` | `trigger` (`tools` / `tour` / `orbit`) |
| `double1` | `client_offset_ms` | `client_offset_ms` |

### `playback_action` (Tier A)

| Position | Field |
|---|---|
| `blob5` | `action` (`play` / `pause` / `seek` / `rate`) |
| `blob6` | `layer_id` |
| `double1` | `client_offset_ms` |
| `double2` | `playback_rate` |
| `double3` | `playback_time_s` |

### `settings_changed` (Tier A)

| Position | Field |
|---|---|
| `blob5` | `key` |
| `blob6` | `value_class` |
| `double1` | `client_offset_ms` |

### `browse_opened` / `browse_filter` (Tier A)

| Position | Field (browse_opened) | Field (browse_filter) |
|---|---|---|
| `blob5` | `source` | `category` |
| `blob6` | — | `result_count_bucket` |
| `double1` | `client_offset_ms` | `client_offset_ms` |

### `catalog_view_mode_changed` (Tier A)

Fires every time the user toggles between Cards / Graph / (later)
Timeline / Map. `from` carries the previous view-mode so a dashboard
can read pivot direction (Cards → Graph vs. Graph → Cards) without
window-functioning over a series.

Positional layout — blobs are sorted alphabetically by field name
(see `toDataPoint` in `functions/api/ingest.ts`).

| Position | Field |
|---|---|
| `blob5` | `from` (`cards` / `graph` / `timeline` / `map`) |
| `blob6` | `result_count_bucket` |
| `blob7` | `view_mode` (the destination mode) |
| `double1` | `client_offset_ms` |

### `catalog_graph_node_clicked` (Tier B)

Fires on Graph view node clicks (Phase 4 §6.7). Throttled to ≤30/min
per session (same budget pattern as `camera_settled`). `value_hash` is
the SHA-256 12-hex of the lowercased node value — counts unique
distinct clicks without exposing the value itself, mirroring
`browse_search.query_hash`.

Positional layout — alphabetical.

| Position | Field |
|---|---|
| `blob5` | `facet` (facet name for facet-value nodes; `'keyword'` for keyword nodes; `''` for dataset nodes) |
| `blob6` | `node_kind` (`facet-value` / `keyword` / `dataset`) |
| `blob7` | `value_hash` |
| `double1` | `client_offset_ms` |

### `catalog_timeline_brush_applied` (Tier B)

Fires on Timeline view brush gestures (Phase 4 §6.8). The user has
dragged on the time axis to commit a `dataCoverageYear` range
filter. Throttled to ≤30/min per session (same budget shape as
`camera_settled` and `catalog_graph_node_clicked`). Payload is
integer years only — the brush carries no free-text, so no hash
field is needed.

Positional layout — fields sorted alphabetically (per `toDataPoint`):
all three are numeric, so they fill `double1` / `double2` / `double3`
in alphabetical order of the field name.

| Position | Field |
|---|---|
| `double1` | `client_offset_ms` |
| `double2` | `end_year` |
| `double3` | `start_year` |

### `catalog_map_region_drawn` (Tier B)

Fires on Map view draw-rectangle gestures (Phase 4 §6.9). The user
has dragged a rectangle on the mercator canvas to commit a
`geographicRegion` bbox filter. Throttled to ≤30/min per session
(same budget shape as `camera_settled`,
`catalog_graph_node_clicked`, and `catalog_timeline_brush_applied`).
Bounds round to 3 decimals (~111 m at the equator) — same precision
`camera.ts` uses for lat/lon. Payload is numeric only — the gesture
carries no free-text, so no hash field is needed.

Positional layout — fields sorted alphabetically (per `toDataPoint`):
all five are numeric, so they fill `double1` … `double5` in
alphabetical order of the field name.

| Position | Field |
|---|---|
| `double1` | `client_offset_ms` |
| `double2` | `east` |
| `double3` | `north` |
| `double4` | `south` |
| `double5` | `west` |

### `tour_started` (Tier A)

| Position | Field |
|---|---|
| `blob5` | `source` (`browse` / `orbit` / `deeplink` / `auto`) |
| `blob6` | `tour_id` |
| `blob7` | `tour_title` |
| `double1` | `client_offset_ms` |
| `double2` | `task_count` |

`source = 'auto'` marks tours auto-started by `dataset.runTourOnLoad`
(no user intent). The export job rolls the source mix into the
`tour_start` dimension and excludes `auto` tours from the completion
funnel — see `tour_ended.was_auto` below.

### `tour_task_fired` (Tier A)

| Position | Field |
|---|---|
| `blob5` | `task_type` |
| `blob6` | `tour_id` |
| `double1` | `client_offset_ms` |
| `double2` | `task_dwell_ms` |
| `double3` | `task_index` |

### `tour_paused` / `tour_resumed` / `tour_ended` (Tier A)

Position | Paused | Resumed | Ended
---|---|---|---
`blob5` | `reason` | `tour_id` | `outcome`
`blob6` | `tour_id` | — | `tour_id`
`blob7` | — | — | `was_auto` (`true` / `false`)
`double1` | `client_offset_ms` | `client_offset_ms` | `client_offset_ms`
`double2` | `task_index` | `pause_ms` | `duration_ms`
`double3` | — | `task_index` | `task_index`

`tour_ended.was_auto` is `true` when the matching `tour_started`
was `source: 'auto'`. The completion-rate rollup excludes
`was_auto = true` rows so the funnel reflects user-started tours
only; the example query below filters them out.

### `vr_session_started` / `vr_session_ended` (Tier A)

Position | Started | Ended
---|---|---
`blob5` | `device_class` | `exit_reason`
`blob6` | `layer_id` | `layer_id`
`blob7` | `mode` | `mode`
`double1` | `client_offset_ms` | `client_offset_ms`
`double2` | `entry_load_ms` | `duration_ms`
`double3` | — | `mean_fps` (`0` when the session was too short for a meaningful sample; arithmetic mean over the whole session)

`device_class` is a closed enum stamped client-side by
`classifyXrDevice()` in `src/utils/vrCapability.ts`. Current
buckets: `quest`, `quest-pro`, `pico`, `vision-pro`, `hololens`,
`magic-leap`, `android-ar`, `pcvr`, `unknown`. `android-ar` is
mode-gated — only emitted when the session is `immersive-ar`
(an Android UA in `immersive-vr` is almost always a tethered
PCVR session and buckets as `pcvr`).

### `vr_placement` (Tier A)

| Position | Field |
|---|---|
| `blob5` | `layer_id` (empty string `''` when no dataset loaded — never null) |
| `blob6` | `persisted` (`true` / `false`) |
| `double1` | `client_offset_ms` |

### `perf_sample` (Tier A)

| Position | Field |
|---|---|
| `blob5` | `surface` (`map` / `vr`) |
| `blob6` | `webgl_renderer_hash` (8 hex chars or `unknown`) |
| `double1` | `client_offset_ms` |
| `double2` | `fps_median_10s` |
| `double3` | `frame_time_p95_ms` |
| `double4` | `jsheap_mb` (`0` on non-Chromium engines where `performance.memory` is unavailable; filter `double4 > 0` to scope to supported browsers) |

### `error` (Tier A) / `error_detail` (Tier B)

| Position | Field |
|---|---|
| `blob5` | `category` |
| `blob6` | `code` |
| `blob7` | `message_class` (sanitized, ≤ 80 chars) |
| `blob8` | `source` |
| `double1` | `client_offset_ms` |
| `double2` | `count_in_batch` |

`error_detail` adds a `stack` blob at `blob9` (sanitized stack
frame list).

`category = 'output'` is the output page in web mode, kept apart from
`hls` so a globe's visitors do not count against the app's stream
health. Its `code` is bounded: `not_found` / `not_playable` /
`bad_response` / `http` / `network` / `media` for a dataset that would
not show, and `stream` for every fatal stream error the player
reports: hls.js's, recovered or not, and a native-HLS stream or single
file that dies after it loaded (its `message_class` is hls.js's own
error names, or `native: nativeHlsError` / `progressive:
mp4ErrorAfterLoad`). An hls.js stream that will not load appears
under both, its `stream` rows and then one `media` row; a native-HLS
or single-file one appears only as the `media` row, since those paths
report a stream only once it has loaded, so a query pairing the two
reads Safari globes as clean streams. The app's own `category = 'hls'`
rows carry the same `message_class` values. `native: nativeHlsError` is
new there in October 2026, on Safari and iOS, and `progressive:
mp4ErrorAfterLoad` dropped at the same time, since disposing a stream
can fire its element's `error` listener and that no longer reports.
Only globes whose address says `telemetry=1`
report at all, and only in the first minute after the page loads,
with nothing sent after about 66 s. Their errors carry no stack, so no `error_detail` follows.
Desktop output windows never emit an
`error`: a stream that dies there arrives as `output_failure` with
`kind = 'hls-stalled'`, below.

`code = 'no_frame'`, under `category = 'hls'`, is the app's own and new
in December 2026: a video that never showed a frame, one row per try, up
to three alike in one page load.
Its `message_class` is words in a fixed order, `stuck mse arrived try1
ready1 buf0 hidden bufferAppendError NotAllowedError`:

- `stuck` (the browser's player had its turn and did nothing), `refused`
  (the same, after the browser would not play the video without a tap or a
  click; for `native` and `file`, which cannot say what arrived, any wait
  that failed after that) or `slow` (no video data arrived in time);
- what was playing it: `mse` (hls.js), `native` (the browser's own HLS)
  or `file`;
- for `mse`, how far it got: `closed` (the browser never opened the
  player, so no video was asked for), `open` (no video asked for yet:
  the manifest or a playlist was still owed), `asked`, `held` (the
  browser told hls.js to stop downloading, which only the iPhone's
  ManagedMediaSource does) or `arrived`;
- the try, the element's `readyState`, and whether it had anything
  buffered;
- then, where there is one, `hidden` if the page was out of sight during
  the wait, hls.js's latest error, and the name `play()` was refused
  with (`AbortError` is an interruption, such as hls.js reattaching the
  element, not a refusal).

A `refused try1` row is a request, not a fault: the visitor was asked to
press "Load video". A `layer_loaded` later in the session is usually that
working, with its `load_ms` counted from the press and the first load's
`trigger`; leave out `trigger = 'tour'`, since a tour asks nothing and goes
on to its next dataset. A `refused try2` follows a `stuck try1`, whose error
is what the visitor saw. Until the release that added the word (later in
December 2026) the same case is a `stuck` row that ends in
`NotAllowedError`, twice per load for `mse`.

Only a `stuck mse` first try is tried again, so a rescue is a `stuck mse
try1` row followed in the same session, with no `try2` row between, by a
`layer_loaded` whose `load_ms` is over 8000, since it includes the first
wait. Without the `load_ms` a visitor who gave up and opened another
dataset counts too, and even with it the match is approximate, because
the row has no dataset id. Rescued loads count as errors, so errors per
session rise with this code.
A load the visitor had already left is not reported. The operating
system is only on `session_start`, which a deep-linked load holds back
until it ends, so a visitor who leaves during the wait can send these
rows without one. In Research an `error_detail` follows.

From the same release a manifest that will not load, other than for a 4xx
answer, is asked for up to four times, so it sends up to three `hls` rows
(`networkError: manifestLoadError`), or `stream` rows from the output
page, where it sent one.

### `output_added` / `output_removed` / `output_failure` (Tier A)

Multi-monitor output windows
(`docs/MULTI_MONITOR_PLAN.md` §3, rung 13). All three fire from the
**control window** — an output window emits nothing, ever, because §3.6
keeps it capture-clean. Categorical fields only: no free text to hash,
no coordinates to round, no device string. The one field that could
identify hardware is `monitor_index`, an index into the enumeration,
never the OS-reported display name.

| Position | Field (output_added) | Field (output_removed) | Field (output_failure) |
|---|---|---|---|
| `blob5` | `framebuffer_bucket` (`1k` / `2k` / `4k` / `8k` / `native`) | `mode` | `kind` |
| `blob6` | `mode` (`sos-equirect` / `projector-warp`) | `reason` | `recovered` (`true` / `false`) |
| `double1` | `client_offset_ms` | `client_offset_ms` | `client_offset_ms` |
| `double2` | `monitor_index` | — | `retries` |

`framebuffer_bucket` is `native` for a `projector-warp` output
(rung 16): that window draws projector rasters rather than an
equirect frame, so no rung on the ladder describes it, and bucketing
its stored width would name a 2:1 frame it does not draw. Its real,
spanned display size is deliberately not reported — that would
fingerprint a rig.

`output_removed.reason` is one of `operator-close`, `crash`,
`monitor-gone`, `gpu-loss-timeout`, `rejected-by-storm-guard`.
`operator-close` covers both halves of a deliberate close (the Outputs
panel's Remove and the window's own close button) — the manager keeps
those apart internally, but the interesting split for a dashboard is
deliberate-versus-not. `rejected-by-storm-guard` is a **configured**
output that never came back, so it has no paired `output_added`.

`output_failure.kind` is one of `crash`, `hls-stalled`, `ipc-silence`,
`gpu-loss`, `monitor-unplug`. A crash emits **both** an
`output_removed` (reason `crash`) and an `output_failure` (kind
`crash`) — the first answers "how many outputs stopped and why", the
second "how healthy is this installation".

> **Landed so far:** four `kind`s have detectors — `crash`,
> `ipc-silence` (case 6's boot scan; `recovered` says whether the
> orphan answered the poke), `gpu-loss` (case 5) and `hls-stalled`: an
> output's stream would not load while still the dataset asked for, or
> died after loading once hls.js had spent its retries. At most one row
> per output per published dataset, with `retries: 0` (the app's attempts; hls.js's
> own inside the output are not counted) and `recovered: false`, since
> nothing rebuilds the stream yet (case 2's rebuild). `monitor-unplug` arrives with case 4. Of the `reason`s, only
> `gpu-loss-timeout` is still without a detector — `monitor-gone` got
> one with case 6. The enums were complete from the start, so a
> dashboard pinned to them has not had to change as these landed.
>
> **`gpu-loss` is the one kind that emits a pair**, and a query that
> counts incidents needs to know it: the loss emits
> `retries=0, recovered=false` and a recovery emits
> `retries=1, recovered=true`. So **incidents = the `recovered=false`
> rows** and recoveries are the rest; an incident that never comes back
> has only its opening row. One row per incident was the first shape
> and was wrong — `recovered` is defined as whether the output carried
> on afterwards, and a never-updated `false` reported every recovered
> installation as unrecovered. The `retries=1` credits the browser and
> Three's `initGLContext()`, which is the only thing that retries;
> nothing in this repo does.

A framebuffer width that is not a rung on the ladder reports the rung
**below** it, matching what `outputScene` actually renders — so a
`4k` bucket never means a window running 8K.

### Tier B catalog (research mode only)

Tier B events (`dwell`, `orbit_*`, `browse_search`, `vr_interaction`,
`tour_question_answered`, `error_detail`) follow the same
alphabetical layout. Per-event positions:

#### `dwell`

| Position | Field |
|---|---|
| `blob5` | `view_target` (`chat` / `info` / `browse` / `tools` / `dataset:<id>`) |
| `double1` | `client_offset_ms` |
| `double2` | `duration_ms` |

#### `vr_interaction`

| Position | Field |
|---|---|
| `blob5` | `gesture` (`drag` / `pinch` / `thumbstick_zoom` / `flick_spin` / `hud_tap` / `notice_tap`). `hud_tap` counts presses on the HUD's buttons, and from 2026-12-15 (`docs/VOLUMETRIC_DATA_PLAN.md` Phase 3b, #596's deploy) on the 3D volume strip's Heights and Opacity buttons above it too, which nothing in a row tells apart from the others; the thumbstick's steps on that strip emit nothing. Between the deploys of #587 (merged 2026-12-14 06:25 UTC; `docs/DATA_DISCLAIMER_PLAN.md` Phase 3b) and of #591 (the Phase 3 follow-ups) it also counted presses on the data notice's bar and text panel, and nothing in a row tells the two apart, so a rise in `hud_tap` in that window can be notice presses rather than more use of the buttons; a page or headset session loaded before #591's deploy keeps counting them as `hud_tap` until it reloads. From that deploy a notice press is `notice_tap`, with its own 30-a-minute throttle, as every gesture has. It counts presses, not reads: the panel opens by itself the first time a wording is met in VR, so a first sight usually takes one press fewer. A press on the HUD while the loading scene hides it is no longer taken, so it counts as neither. A new value in the same position: no column moves, and `TELEMETRY_SCHEMA_VERSION` is unchanged (the maintainer, 2026-12-14), so this note is the only way to tell the two meanings of `hud_tap` apart |
| `double1` | `client_offset_ms` |
| `double2` | `magnitude` (rad/s for rotation, log2 for zoom, 1 for hud_tap and notice_tap). From the deploy of `docs/VOLUMETRIC_DATA_PLAN.md` Phase 3c the VR globe zooms from 0.3× to 20× rather than to 2.5×, so a `thumbstick_zoom` reaches about ±6.1 rather than ±3.1, and a two-hand twist turns a globe past 1× less in proportion to its size, so a `pinch` released there reads fewer rad/s for the same hand movement. A one-hand `drag` past 1× reads more rad/s than at the same scale before, since the surface now stays about a metre off rather than closing on the head, so the same sweep of the ray covers more of it; `flick_spin`, a drag released fast enough, shifts with it. The mix of gestures shifts too, with zooming past 2.5× newly possible and a regional volume now flown to (and zoomed) on load. Nothing in a row says which side of that deploy it came from |

#### `browse_search`

| Position | Field |
|---|---|
| `blob5` | `query_hash` (12 hex chars of SHA-256) |
| `blob6` | `result_count_bucket` (`0` / `1-10` / `11-50` / `50+`) |
| `double1` | `client_offset_ms` |
| `double2` | `query_length` |

#### `orbit_interaction`

> `duration_ms` / `input_tokens` / `output_tokens` use `0` as the
> "not measured / not reported" sentinel — positions are always
> populated. Filter `> 0` in queries to scope to interactions that
> actually carry timing or billable token counts.

| Position | Field |
|---|---|
| `blob5` | `interaction` (`message_sent` / `response_complete` / `action_executed` / `settings_changed`) |
| `blob6` | `model` |
| `blob7` | `subtype` |
| `double1` | `client_offset_ms` |
| `double2` | `duration_ms` (when present) |
| `double3` | `input_tokens` (when present) |
| `double4` | `output_tokens` (when present) |

#### `orbit_turn`

| Position | Field |
|---|---|
| `blob5` | `finish_reason` (`stop` / `length` / `tool_calls` / `error`). `error` means the turn did not complete on the client: an exception, or Orbit withdrawn mid-turn because the node turned it off |
| `blob6` | `model` |
| `blob7` | `reading_level` |
| `blob8` | `turn_role` (`user` / `assistant`) |
| `double1` | `client_offset_ms` |
| `double2` | `content_length` |
| `double3` | `duration_ms` |
| `double4` | `input_tokens` (when present) |
| `double5` | `output_tokens` (when present) |
| `double6` | `turn_index` |
| `double7` | `turn_rounds` (1 = direct reply, ≥2 = tool-calling turn; Phase 1d/Y). 0 on the user-side turn, on a turn the local engine answered, one that ended in a client exception, one cut off by an Orbit withdrawal, and from pre-1d/Y clients |

#### `orbit_tool_call`

| Position | Field |
|---|---|
| `blob5` | `result` (`ok` / `rejected` / `error`) |
| `blob6` | `tool` |
| `double1` | `client_offset_ms` |
| `double2` | `position_in_turn` |
| `double3` | `turn_index` |

#### `orbit_load_followed`

| Position | Field |
|---|---|
| `blob5` | `dataset_id` |
| `blob6` | `path` (`marker` / `tool_call` / `button_click`) |
| `double1` | `client_offset_ms` |
| `double2` | `latency_ms` |

#### `orbit_correction`

| Position | Field |
|---|---|
| `blob5` | `signal` (`thumbs_down` / `rephrased_same_turn` / `abandoned_turn`) |
| `double1` | `client_offset_ms` |
| `double2` | `turn_index` |

#### `tour_question_answered`

| Position | Field |
|---|---|
| `blob5` | `question_id` |
| `blob6` | `tour_id` |
| `blob7` | `was_correct` (`true` / `false`) |
| `double1` | `choice_count` |
| `double2` | `chosen_index` |
| `double3` | `client_offset_ms` |
| `double4` | `correct_index` |
| `double5` | `response_ms` |
| `double6` | `task_index` |

#### `voice_interaction`

Fields sort alphabetically (after the 4 server-stamped blobs, and
excluding `event_type`): `client_offset_ms` (num), `duration_ms`
(num), `interrupted` (bool → str, **optional**), `lang` (str),
`mode` (str), `provider` (str), `success` (bool → str),
`trigger` (str).

`interrupted` is the **optional blob**: present only on a TTS
barge-in (`interrupted = 'true'`). When present it sorts first and
sits at `blob5`, shifting the rest up one; when absent (the common
case — every STT turn and every non-interrupted reply) the positions
below hold. Detect a barge-in row by `blob5 = 'true'` (a normal
row's `blob5` is the `lang` enum, never `true`).

| Position (no barge-in) | Field |
|---|---|
| `blob5` | `lang` (BCP-47 base, e.g. `en`) |
| `blob6` | `mode` (`stt` / `tts`) |
| `blob7` | `provider` (`cloud` / `local` / `browser`) |
| `blob8` | `success` (`true` / `false`) |
| `blob9` | `trigger` (`mic` / `autospeak` / `replay` / `open-mic` / `push-to-talk` / `wake-word`) |
| `double1` | `client_offset_ms` |
| `double2` | `duration_ms` |

**Hands-free turns** carry `trigger = 'open-mic'`, `'push-to-talk'` or
`'wake-word'` — the §10.4 numbers for the open-mic-vs-button-vs-wake
exhibit decision. **Barge-in frequency** = count of rows with
`blob5 = 'true'`. Exclude those from the turn breakdown with
`AND blob5 != 'true'`. **Wake-word false-fire rate** = share of
`trigger = 'wake-word'` STT rows (`blob6 = 'stt'`) with
`success = 'false'` (`blob8`) — a wake that armed a turn but heard no
speech; raise the wake threshold if it climbs.

---

## Product Health queries

### Sessions per day

```sql
SELECT
  toStartOfDay(timestamp) AS day,
  count(DISTINCT index1) AS sessions
FROM terraviz_events
WHERE blob1 = 'session_start'
  AND blob2 = $environment
  AND blob4 = 'false'
  AND timestamp > NOW() - INTERVAL '30' DAY
GROUP BY day
ORDER BY day
```

### Platform breakdown

```sql
SELECT
  blob10 AS platform,
  blob9 AS os,
  count(DISTINCT index1) AS sessions
FROM terraviz_events
WHERE blob1 = 'session_start'
  AND blob2 = 'production'
GROUP BY platform, os
ORDER BY sessions DESC
```

### Layer load p95 by dataset

```sql
SELECT
  blob5 AS layer_id,
  quantile(0.50)(double2) AS p50_ms,
  quantile(0.95)(double2) AS p95_ms,
  count() AS load_count
FROM terraviz_events
WHERE blob1 = 'layer_loaded'
  AND blob2 = 'production'
  AND blob6 != 'cache'  -- exclude local-cache hits
  AND timestamp > NOW() - INTERVAL '7' DAY
GROUP BY layer_id
HAVING load_count > 10
ORDER BY p95_ms DESC
LIMIT 25
```

### Layer load source mix (network vs cache vs hls vs image)

```sql
SELECT
  blob6 AS source,
  count() AS loads,
  quantile(0.50)(double2) AS p50_ms
FROM terraviz_events
WHERE blob1 = 'layer_loaded'
  AND blob2 = 'production'
GROUP BY source
ORDER BY loads DESC
```

### Error rate per session

```sql
WITH sessions AS (
  SELECT count(DISTINCT index1) AS n
  FROM terraviz_events
  WHERE blob1 = 'session_start' AND blob2 = 'production'
    AND timestamp > NOW() - INTERVAL '1' DAY
),
errors AS (
  SELECT count() AS n
  FROM terraviz_events
  WHERE blob1 = 'error' AND blob2 = 'production'
    AND timestamp > NOW() - INTERVAL '1' DAY
)
SELECT errors.n / sessions.n AS errors_per_session
FROM sessions, errors
```

### Errors by category

```sql
SELECT
  blob5 AS category,
  blob8 AS source,
  count() AS occurrences
FROM terraviz_events
WHERE blob1 = 'error'
  AND blob2 = 'production'
  AND timestamp > NOW() - INTERVAL '7' DAY
GROUP BY category, source
ORDER BY occurrences DESC
```

### Median FPS over time (2D map surface)

```sql
SELECT
  toStartOfHour(timestamp) AS hour,
  blob6 AS gpu_bucket,
  quantile(0.50)(double2) AS median_fps
FROM terraviz_events
WHERE blob1 = 'perf_sample'
  AND blob5 = 'map'
  AND blob2 = 'production'
GROUP BY hour, gpu_bucket
ORDER BY hour
```

### VR session funnel + mean FPS at session end

> `vr_session_ended.mean_fps` is the arithmetic mean of FPS over
> the whole session. Use it for end-of-session comparisons; for
> in-session medians, query `perf_sample` instead.

```sql
SELECT
  blob6 AS device_class,
  blob7 AS mode,
  count() AS sessions,
  avg(double2) AS avg_entry_load_ms,
  quantile(0.50)(double3) AS p50_session_mean_fps
FROM terraviz_events
WHERE blob1 = 'vr_session_ended'
  AND blob2 = 'production'
  AND timestamp > NOW() - INTERVAL '30' DAY
GROUP BY device_class, mode
ORDER BY sessions DESC
```

### Tour completion rate

`runTourOnLoad` auto-tours (`tour_started.source = 'auto'` /
`tour_ended.was_auto = 'true'`) auto-play to completion and would
inflate the rate, so both legs exclude them.

```sql
WITH starts AS (
  SELECT blob6 AS tour_id, count() AS n
  FROM terraviz_events
  WHERE blob1 = 'tour_started' AND blob2 = 'production' AND blob5 != 'auto'
  GROUP BY tour_id
),
completes AS (
  SELECT blob6 AS tour_id, count() AS n
  FROM terraviz_events
  WHERE blob1 = 'tour_ended' AND blob5 = 'completed' AND blob2 = 'production'
    AND blob7 != 'true'
  GROUP BY tour_id
)
SELECT
  starts.tour_id,
  starts.n AS starts,
  COALESCE(completes.n, 0) AS completes,
  COALESCE(completes.n, 0) / starts.n AS completion_rate
FROM starts
LEFT JOIN completes ON starts.tour_id = completes.tour_id
ORDER BY starts DESC
```

### Country breakdown (top 20)

```sql
SELECT
  blob3 AS country,
  count(DISTINCT index1) AS sessions
FROM terraviz_events
WHERE blob1 = 'session_start'
  AND blob2 = 'production'
  AND blob3 != 'XX'
GROUP BY country
ORDER BY sessions DESC
LIMIT 20
```

---

## Spatial Attention queries

### `camera_settled` heatmap (lat/lon hex bins)

Coordinates are pre-rounded to 3 decimals (~110 m). For coarser
hex bins:

```sql
SELECT
  round(double3, 1) AS lon_bin,   -- 0.1° ≈ 11 km
  round(double2, 1) AS lat_bin,
  count() AS settles
FROM terraviz_events
WHERE blob1 = 'camera_settled'
  AND blob6 = 'globe'             -- 2D globe only
  AND blob2 = 'production'
  AND timestamp > NOW() - INTERVAL '7' DAY
GROUP BY lat_bin, lon_bin
HAVING settles > 5
ORDER BY settles DESC
LIMIT 1000
```

### `camera_settled` heatmap, scoped to a single dataset

```sql
SELECT
  round(double3, 1) AS lon_bin,
  round(double2, 1) AS lat_bin,
  count() AS settles
FROM terraviz_events
WHERE blob1 = 'camera_settled'
  AND blob5 = 'INTERNAL_SOS_HURRICANE_KATRINA'
  AND blob2 = 'production'
GROUP BY lat_bin, lon_bin
ORDER BY settles DESC
```

### Map clicks split by hit kind

```sql
SELECT
  blob6 AS hit_kind,
  count() AS clicks
FROM terraviz_events
WHERE blob1 = 'map_click'
  AND blob2 = 'production'
GROUP BY hit_kind
ORDER BY clicks DESC
```

### VR vs 2D viewing — same dataset

```sql
SELECT
  blob6 AS projection,
  blob5 AS layer_id,
  count() AS settles
FROM terraviz_events
WHERE blob1 = 'camera_settled'
  AND blob5 != ''                 -- only when a dataset is loaded
  AND blob2 = 'production'
GROUP BY projection, layer_id
ORDER BY settles DESC
LIMIT 50
```

### Top viewed regions per dataset (camera + click joint)

```sql
SELECT
  blob5 AS layer_id,
  round(double3, 1) AS lon_bin,
  round(double2, 1) AS lat_bin,
  count() AS attention_events
FROM terraviz_events
WHERE blob1 IN ('camera_settled', 'map_click')
  AND blob2 = 'production'
  AND blob5 != ''
GROUP BY layer_id, lat_bin, lon_bin
HAVING attention_events > 10
ORDER BY attention_events DESC
LIMIT 200
```

---

## Tier B Research queries

These return data only from sessions where the user opted into
Research mode under Tools → Privacy.

### Tour quiz correctness rates

```sql
SELECT
  blob6 AS tour_id,
  blob5 AS question_id,
  count() AS attempts,
  sum(if(blob7 = 'true', 1, 0)) / count() AS correctness_rate,
  avg(double5) AS avg_response_ms
FROM terraviz_events
WHERE blob1 = 'tour_question_answered'
  AND blob2 = 'production'
GROUP BY tour_id, question_id
HAVING attempts > 5
ORDER BY correctness_rate ASC   -- worst-answered first
LIMIT 50
```

### Browse search top hashed queries

```sql
SELECT
  blob5 AS query_hash,
  count() AS searches,
  -- result_count_bucket is a string (`0` / `1-10` / `11-50` / `50+`),
  -- so we surface the most common bucket per query rather than an
  -- average.
  any(blob6) AS result_bucket,
  avg(double2) AS avg_query_length
FROM terraviz_events
WHERE blob1 = 'browse_search'
  AND blob2 = 'production'
GROUP BY query_hash
ORDER BY searches DESC
LIMIT 50
```

### Searches that return zero results

> Useful for finding gaps in the catalog — what people search for
> that we don't ship.

```sql
SELECT
  blob5 AS query_hash,
  count() AS searches
FROM terraviz_events
WHERE blob1 = 'browse_search'
  AND blob2 = 'production'
  AND blob6 = '0'
GROUP BY query_hash
ORDER BY searches DESC
LIMIT 50
```

### Panel dwell time distribution

```sql
SELECT
  blob5 AS view_target,
  quantile(0.50)(double2) AS p50_ms,
  quantile(0.95)(double2) AS p95_ms,
  count() AS samples
FROM terraviz_events
WHERE blob1 = 'dwell'
  AND blob2 = 'production'
GROUP BY view_target
ORDER BY samples DESC
```

### VR interaction mix per gesture

```sql
SELECT
  blob5 AS gesture,
  count() AS gestures,
  avg(double2) AS avg_magnitude,
  quantile(0.95)(double2) AS p95_magnitude
FROM terraviz_events
WHERE blob1 = 'vr_interaction'
  AND blob2 = 'production'
GROUP BY gesture
ORDER BY gestures DESC
```

### Orbit follow-through latency

> How long between Orbit recommending a dataset and the user
> actually loading it. p50 / p95.

```sql
SELECT
  blob6 AS path,
  quantile(0.50)(double2) AS p50_latency_ms,
  quantile(0.95)(double2) AS p95_latency_ms,
  count() AS loads
FROM terraviz_events
WHERE blob1 = 'orbit_load_followed'
  AND blob2 = 'production'
GROUP BY path
ORDER BY loads DESC
```

### Orbit correction signal mix

```sql
SELECT
  blob5 AS signal,
  count() AS occurrences
FROM terraviz_events
WHERE blob1 = 'orbit_correction'
  AND blob2 = 'production'
GROUP BY signal
ORDER BY occurrences DESC
```

### Orbit response timing per model

> `duration_ms` carries `0` on `orbit_interaction` rows that have
> no measurable timing (e.g. synchronous `action_executed`).
> Filter `double2 > 0` so the average doesn't include those.
> `blob7 = 'stop'` keeps it to replies that completed: an `error`
> response stopped early — an exception, or Orbit withdrawn
> mid-turn — and its duration measures that, not the model.
> Local-engine fallback answers are still `stop` and still counted,
> under the configured model, with any failed LLM attempt in their
> duration; `orbit_interaction` has no field to separate them.
> Since January 2027 the built-in AI is always `llama-4-scout`, whatever
> model a visitor had saved, so that name's count rises then with no
> change in use.

```sql
SELECT
  blob6 AS model,
  count() AS responses,
  quantile(0.50)(double2) AS p50_response_ms,
  quantile(0.95)(double2) AS p95_response_ms
FROM terraviz_events
WHERE blob1 = 'orbit_interaction'
  AND blob5 = 'response_complete'
  AND blob7 = 'stop'
  AND blob2 = 'production'
  AND double2 > 0
GROUP BY model
ORDER BY responses DESC
```

---

## Maintenance + caveats

- **Eventual consistency.** AE has a multi-second ingestion lag
  before rows are queryable. Set Grafana refresh intervals to ≥ 60 s
  to stay above the lag window.
- **Sampling.** AE samples writes when volume spikes; multiply
  `count()` by `_sample_interval` (or `sum(_sample_interval)`)
  for volume questions. Use `count(DISTINCT index1)` for unique-
  session counts — sampling preserves index1 semantics.
- **Schema additions shift positions.** Adding a field that sorts
  alphabetically before an existing one shifts all later positions
  by one. The catalog above is current as of Commit 11; check for
  schema changes when queries return unexpected types.
- **Server-side blobs are immutable.** `blob1..blob4`
  (`event_type` / `environment` / `country` / `internal`) are
  stamped by the Pages function and clients cannot influence them.
  Filter on these for trustworthy slicing.
- **Country `XX`.** Treat as missing data (Tor, unknown geo, local
  dev). Excluded from production country dashboards by default.

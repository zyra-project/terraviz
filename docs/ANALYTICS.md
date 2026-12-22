# Analytics

End-to-end reference for the Terraviz analytics pipeline. Read this if
you need to understand the data we collect, add a new event, query
production data, or audit the privacy posture.

> Companion docs:
> - [`PRIVACY.md`](PRIVACY.md) — the user-facing privacy policy. Single
>   source of truth for what we promise; everything in this file must
>   match it.
> - [`PRIVACY_ANALYSIS.md`](PRIVACY_ANALYSIS.md) — quantitative
>   reviewer-facing analysis. For the entropy budget and
>   quasi-identifier analysis behind the privacy posture, see this file.
> - [`ANALYTICS_QUERIES.md`](ANALYTICS_QUERIES.md) — the full schema
>   reference (per-event blob/double positions) plus a library of
>   sample SQL for Grafana panels.
> - [`ANALYTICS_CONTRIBUTING.md`](ANALYTICS_CONTRIBUTING.md) — the
>   "I want to add a new event" walkthrough plus the privacy review
>   checklist. **Required reading before opening a PR that touches
>   `src/analytics/**` or any `emit({ event_type: ... })` call site.**
> - [`SELF_HOSTING.md`](SELF_HOSTING.md) — for forks deploying their
>   own Terraviz instance on Cloudflare Pages.
> - [`ANALYTICS_IMPLEMENTATION_PLAN.md`](ANALYTICS_IMPLEMENTATION_PLAN.md)
>   — the design history (14-commit rollout). Useful as historical
>   context; not authoritative for the current schema — that role
>   belongs to this file plus the type union in `src/types/index.ts`.
> - [`ANALYTICS_STORAGE_AND_ADMIN_PLAN.md`](ANALYTICS_STORAGE_AND_ADMIN_PLAN.md)
>   — the read-side plan: long-term storage beyond Analytics Engine's
>   30–90 day retention (nightly export → R2 raw archive + D1
>   rollups) and the in-app `/publish/analytics` + `/publish/feedback`
>   admin tabs that demote Grafana to an optional extra.

## Two-tier consent model

Telemetry is gated by a single user-controlled setting under
**Tools → Privacy**:

| Tier | Default | Emits |
|---|---|---|
| `off` | — | Nothing. Queue is drained and discarded. |
| `essential` | ✅ web + desktop | Tier A only — operational + product-health signals (sessions, layer loads, FPS samples, errors, tour funnel, VR/AR session lifecycle). |
| `research` | opt-in | Tier A + Tier B — additionally captures dwell, Orbit chat instrumentation, hashed search queries, per-gesture VR interaction, scrubbed error stacks, and tour-quiz outcomes. |

The tier value lives in `localStorage` under `sos-telemetry-config`.
The `TIER_B_EVENT_TYPES` tuple in `src/types/index.ts` is the
authoritative list of which events require Research mode; the runtime
gate in `src/analytics/emitter.ts:tierGate()` reads it as a Set and
short-circuits before queueing.

**A page load can cap the tier at Off** (`src/analytics/pageOptOut.ts`),
for an embedded view, which has no notice and no Privacy panel, and
whose stored setting a browser partitions per site. `telemetry=` in
the address with any value but `1`/`true` does it on any page (the
switch a host's embed code carries, `docs/EMBED_URL_GRAMMAR.md`), and
Global Privacy Control does it on every page. `main.ts` latches it
into the emitter (`optOutForPage`) at module evaluation; from then the
emitter drops every event ahead of `tierGate`, sends nothing on flush
or unload, and does not hydrate a persisted queue. Nothing is stored,
so the stored tier is untouched (`docs/PRIVACY_ANALYSIS.md` §9l). An
opted-out page sends no events at all, `session_start` included, so
every count is a floor. Shares and mixes computed from those counts are
not bounded in either direction: GPC applies on every page, and some
browsers and extensions send it by default, so the pages left out are
not a random sample, and the OS, locale, viewport and performance
mixes lean away from those browsers' users. Session counts step down
on the day a node deploys this, which is not lost traffic.

## Where the data goes

```
client (src/analytics/) ──POST batch──▶ Cloudflare Pages Function
                                        functions/api/ingest.ts
                                            │
                                            │  toDataPoint() — alphabetical
                                            ▼  blob/double layout
                                        Workers Analytics Engine
                                          dataset: terraviz_events
                                          (hot store, 30–90 day retention)
                                            │
                  ┌─────────────────────────┴─────────────────────────┐
                  │ nightly export (GHA cron)                          │ live AE SQL API
                  ▼                                                    ▼
   R2 archive  +  D1 rollup tables                               Grafana dashboards
   events/v1/   analytics_*_daily                                grafana/dashboards/*.json
   *.ndjson.gz  (indefinite)                                     (optional, self-host)
                  │
                  │ rollups (complete days through yesterday)
                  ▼
          /publish/analytics tab
          (primary, in-app, privilege-gated)
```

The **`/publish/analytics`** tab is the primary read surface: it
reads the D1 rollups (complete UTC days through yesterday — there is
no live-AE overlay in v1; "today so far" is deferred), all inside the
authenticated portal. **Grafana is now optional** — it is the only
surface that queries the live AE stream directly, useful for ad-hoc
AE SQL exploration, but not required. The export pipeline (R2 archive
+ D1 rollups) is the durable record that outlives AE retention and
the source the tab reads; full design in
[`ANALYTICS_STORAGE_AND_ADMIN_PLAN.md`](ANALYTICS_STORAGE_AND_ADMIN_PLAN.md).

- **Transport.** `src/analytics/transport.ts` — `fetch()` for live
  batches, `navigator.sendBeacon()` on `pagehide`. Tauri uses the
  HTTP plugin to bypass webview CORS.
- **Endpoint.** `/api/ingest` (Cloudflare Pages Function). Server-side
  it stamps `event_type`, `environment`, `country` (from
  `CF-IPCountry`) and `internal` (Cloudflare Access presence check)
  into `blob1..blob4`. Clients cannot influence these positions.
- **Storage.** Workers Analytics Engine — a columnar time-series
  store. Schema is positional (`blob1..blob20`, `double1..double20`,
  `index1` = session id) and clients place fields by alphabetical
  sort of the event payload keys. See
  [`ANALYTICS_QUERIES.md`](ANALYTICS_QUERIES.md) for per-event
  positions.
- **Querying.** Primary: the in-app **`/publish/analytics`** tab
  (`functions/api/v1/publish/analytics.ts`) over the D1 rollups —
  complete days through yesterday; v1 has no live-AE overlay.
  Optional: Grafana with the Yesoreyeram Infinity datasource pointed
  at the AE SQL API for live, ad-hoc queries — dashboard JSON in
  `grafana/dashboards/` is the source of truth for that path (polish
  in-Grafana, then export and re-commit).
- **Long-term storage.** A nightly GitHub Actions cron
  (`analytics-export.yml`) drains complete UTC days from AE into an
  R2 NDJSON archive (full fidelity, indefinite) and D1 daily rollup
  tables (`analytics_*_daily`) that back the dashboard's history.
  Authoritative design:
  [`ANALYTICS_STORAGE_AND_ADMIN_PLAN.md`](ANALYTICS_STORAGE_AND_ADMIN_PLAN.md).

## Privacy posture (summary)

The hard rules — enforced at the emit boundary, the ingest function,
or both:

- **No IPs stored.** `CF-Connecting-IP` is read for rate-limiting and
  immediately discarded. Country comes from Cloudflare's GeoIP
  (`CF-IPCountry`) so we never see the raw address.
- **No User-Agent stored.** OS and viewport are bucketed at the
  client (`src/analytics/session.ts`) into ≤6-value enums.
- **Free text is hashed or never sent.** Search queries → 12-hex
  SHA-256 prefix (`src/analytics/hash.ts`). Error messages →
  sanitized `message_class` only (URLs, emails, UUIDs, digit runs,
  file paths stripped at `src/analytics/errorCapture.ts`).
- **Lat/lon rounded to 3 decimals.** Camera-settled events
  (`src/analytics/camera.ts`) round before emit. ~111 m precision —
  enough for "what region was the user looking at", not enough to
  geolocate anyone.
- **Session id is in-memory only.** Generated at boot, rotated every
  app launch, never persisted. Tier-A telemetry consent does not
  imply persistent identification.
- **Kill switch.** `/api/ingest` reads the key `telemetry_enabled`
  in the `TELEMETRY_KILL_SWITCH` KV namespace on every request. Set
  to `disabled`, `false`, `off` or `0`, the function returns 410 with
  `Retry-After: 300` and the client cools down for the rest of the
  session; clearing the key reaches only new sessions, since a client
  that got a 410 stays silent until it reloads. Turn it on with `wrangler kv key put telemetry_enabled
  disabled --namespace-id=<id> --remote` and off with `wrangler kv
  key delete telemetry_enabled --namespace-id=<id> --remote`; Wrangler
  4 writes to local storage unless told `--remote`. It takes up to
  about a minute to reach every location (`SELF_HOSTING.md` has a
  check). If the binding is missing or the read fails, ingestion
  carries on (fails open). There
  is no `KILL_TELEMETRY` environment variable; nothing reads one.
- **Where a batch goes.** Relative `/api/ingest` on the web — the
  Pages Function answering it belongs to the deploy that served
  the page, so a fork reports to its own node with no
  configuration. On **desktop** the webview origin is
  `tauri://localhost`, so the path is resolved against
  `getApiOrigin()` (`src/config/endpoints.ts`), the same origin
  `/api/v1/*` uses, overridable with `VITE_API_ORIGIN`. An
  un-configured fork's desktop build therefore reports upstream;
  `docs/SELF_HOSTING.md` §15.3 is where that is spelled out.

`PRIVACY.md` is the user-facing version of this list. If anything in
this doc drifts from `PRIVACY.md`, **`PRIVACY.md` wins** and this doc
must be corrected.

## Event catalog (overview)

| Event | Tier | Where it fires |
|---|---|---|
| `session_start` / `session_end` | A | `src/analytics/session.ts`. The output page in web mode (a globe's texture, such as a Second Life prim) sends **neither**: a session start would put a visitor's locale, OS and screen beside the moment they arrived, which a land owner's log of avatar arrivals could be matched against, and a session's length on a globe is how long a passer-by stood near it. A globe's visitors are counted instead as the distinct session ids on its `layer_loaded` rows (the maintainer's decision, 24 October 2026). `session_start.window_context` says whether the app had its own window or sat in another page's frame, and whether the address carried `?embed=1` — how embedded views (a StoryMap, a Hub page, a WordPress post) are counted. It never names the framing page: neither `document.referrer` nor `location.ancestorOrigins` is read. |
| `layer_loaded` / `layer_unloaded` | A | `src/services/datasetLoader.ts`. The output page in web mode emits `layer_loaded` alone, with `trigger: 'output'`, when its address's dataset reaches the glass (`src/output/webTelemetry.ts`). It reports **only in the first minute after the page loads** (page time, so a late `#telemetry=1` reports nothing), at most 30 times, and sends nothing after about 66 s even on a retry, with no leave-time beacon, and only when the globe's address says `telemetry=1` and the browser does not set Global Privacy Control: later events would show how long a visitor stood near the globe, and who stood there together. It sends no `layer_unloaded` |
| `camera_settled` | A | `src/services/mapRenderer.ts` (2D) + `src/services/vrInteraction.ts` (VR/AR) |
| `map_click` | A | `src/services/mapRenderer.ts` |
| `viewport_focus` / `layout_changed` | A | `src/services/viewportManager.ts` |
| `playback_action` | A | `src/ui/playbackController.ts` |
| `settings_changed` | A | `src/ui/toolsMenuUI.ts`, `src/ui/privacyUI.ts` |
| `browse_opened` / `browse_filter` / `catalog_view_mode_changed` | A | `src/ui/browseUI.ts` |
| `tour_started` / `tour_task_fired` / `tour_paused` / `tour_resumed` / `tour_ended` | A | `src/services/tourEngine.ts` |
| `vr_session_started` / `vr_session_ended` / `vr_placement` | A | `src/services/vrSession.ts`, `src/services/vrPlacement.ts` |
| `perf_sample` | A | `src/analytics/perfSampler.ts` |
| `error` | A | `src/analytics/errorCapture.ts`. The output page in web mode reports under `category: 'output'` (`src/output/webTelemetry.ts`), in the same first minute and under the same switch as its `layer_loaded`, with `code` one of `not_found` / `not_playable` / `bad_response` / `http` / `network` / `media` for a dataset that would not show (its first failure, not each retry) and `stream` for every fatal stream error the player reports: hls.js's, recovered or not, and a native-HLS stream or single file that dies after it loaded. The message is fixed per code, or for `stream` the player's own error name (hls.js's `type: details`, `native: nativeHlsError` or `progressive: mp4ErrorAfterLoad`), so the address's text never reaches the wire, and the stack is dropped, so no `error_detail` follows. An hls.js stream that will not load reports both, its `stream` rows and then one `media` row; a native-HLS or single-file one reports only the `media` row, since those report a stream only once it has loaded. In the app, a video that never showed a frame reports under `category: 'hls'` with `code: 'no_frame'` (`src/services/datasetLoader.ts`), once per try, up to three alike in one page load, and not for a load the visitor had already left. The message is fixed words and the browser's and hls.js's own error names, never the dataset or its address |
| `feedback` | A | `src/ui/helpUI.ts` (in-app form) + `src/ui/chatUI.ts` (Orbit thumbs) |
| `dwell` | **B** | `src/analytics/dwell.ts` (panel + dataset dwell, called by chat / browse / info / tools UI) |
| `orbit_interaction` / `orbit_turn` / `orbit_tool_call` / `orbit_load_followed` / `orbit_correction` | **B** | `src/ui/chatUI.ts`, `src/services/docentService.ts`, `src/services/datasetLoader.ts` |
| `browse_search` | **B** | `src/ui/browseUI.ts` (debounced + hashed) |
| `catalog_graph_node_clicked` | **B** | `src/ui/catalogGraphUI.ts` (per-minute throttled + hashed values) |
| `catalog_timeline_brush_applied` | **B** | `src/ui/catalogTimelineUI.ts` (per-minute throttled, numeric-only payload) |
| `catalog_map_region_drawn` | **B** | `src/ui/catalogMapUI.ts` (per-minute throttled, numeric-only payload, 3-decimal rounded bounds) |
| `vr_interaction` | **B** | `src/services/vrInteraction.ts` (per-gesture, throttled) |
| `error_detail` | **B** | `src/analytics/errorCapture.ts` (adds sanitized stack) |
| `tour_question_answered` | **B** | `src/services/tourEngine.ts` |
| `output_added` / `output_removed` / `output_failure` | A | `src/services/multiOutput/manager.ts` via `src/services/multiOutput/outputTelemetry.ts` — the multi-monitor control window. The **desktop output windows emit nothing**: §3.6 of `MULTI_MONITOR_PLAN.md` keeps them capture-clean, and the two failures an output could report about itself (a crash, an IPC silence) are the two it cannot. One they can, a stream that died, they tell the control window over IPC (`output_dataset_stalled`), which reports `output_failure` with `kind: 'hls-stalled'`. The output page in **web mode** has no control window and reports for itself (the three rows above). Categorical fields only — the framebuffer is a rung name (or `native` for a `projector-warp` output, which draws projector rasters rather than an equirect frame, so no rung describes it) and the monitor an enumeration index, never a display name |
| `voice_interaction` | **B** | `src/ui/chatUI.ts` (Orbit voice STT/TTS — no transcript or audio, only provider / lang / duration / success; hands-free turns carry `trigger` = `open-mic`/`push-to-talk`/`wake-word`, a `wake-word` turn with `success:false` is a false fire, and a TTS barge-in sets `interrupted` — the §10.4 exhibit-tuning numbers) |

Per-event field documentation lives in the type definitions
(`src/types/index.ts` lines 685–1023) and the query reference
(`ANALYTICS_QUERIES.md`). The type union itself is the
authoritative schema.

## How to add a new event

> Five-minute checklist. Most steps are a single edit.

1. **Define the event type.** Add an interface to
   `src/types/index.ts` extending `TelemetryEventBase`, give it a
   string literal `event_type`, and add it to the `TelemetryEvent`
   union. Keep field names lowercase + snake_case so the
   alphabetical positional layout is predictable.
2. **Pick the tier.** If the event captures anything that wouldn't
   be appropriate to send by default (free-form user input,
   per-message Orbit data, dwell timing, gesture-level interaction),
   add the literal to `TIER_B_EVENT_TYPES` in the same file.
   Otherwise it defaults to Tier A.
3. **Emit it.** Import `emit` from `'../analytics'` and call it from
   the appropriate call site. The emitter handles tier gating,
   queueing, batching, and pagehide flush — call sites should not
   reach for any of that machinery.
4. **Throttle if it can fire often.** Free-running per-frame events
   (camera, perf, vr_interaction, dwell tick) need a throttle to
   keep the wire narrow. The pattern is:
   - keep a `Map<bucket, number[]>` of timestamps
   - drop entries older than the window
   - reject when length ≥ cap
   - `MAX_PER_MINUTE` constants are exported so dashboards know the
     ceiling
   See `src/analytics/camera.ts:emitCameraSettled()` or
   `src/services/vrInteraction.ts:emitVrInteraction()` for the
   reference implementations.
5. **Privacy review.** If the event carries any string the user
   typed, hashed it via `src/analytics/hash.ts` (12-hex SHA-256
   prefix). If it carries a stack trace or message, route it through
   `src/analytics/errorCapture.ts:sanitizeMessage()`. If it
   carries lat/lon, round to 3 decimals.
6. **Update the docs.** Add a row to the event-catalog table in this
   file, add a positional layout entry to `ANALYTICS_QUERIES.md`,
   and (if user-visible) add a line to `PRIVACY.md` describing
   what the new field captures and why.
7. **Test it.** Three cases minimum: happy path, tier-gating
   (Essential drops Tier B), and idempotency under
   double-stop/double-emit. See `src/analytics/dwell.test.ts` and
   `src/services/vrInteraction.test.ts` for templates.
8. **Add a Grafana panel.** Drop a query into the appropriate
   dashboard JSON (`product-health.json` for Tier A,
   `research.json` for Tier B) so the new event lights up a panel
   immediately. AE caps blob/double counts at 20 each — verify the
   schema doesn't exceed.

## Schema evolution

The positional layout is fragile by design — it's fast and cheap, but
adding a field that sorts alphabetically before an existing one
shifts every later position. Rules to keep dashboards stable:

- **Append, don't prepend.** New string fields should sort
  alphabetically *after* existing ones in the same event. If you
  must reuse a name, document it in the event interface and bump
  `TELEMETRY_SCHEMA_VERSION` in `src/analytics/config.ts` so
  dashboards can branch on it.
- **Optional fields shift later positions.** When `duration_ms` is
  null on `orbit_interaction`, what would be `double3` becomes
  `double2`. Queries that index past nullable fields should filter
  with `WHERE doubleN > 0` or pull the field by its semantic name
  via the schema reference, not by raw position.
- **Server-side blobs are immutable.** `blob1..blob4`
  (`event_type`, `environment`, `country`, `internal`) are stamped
  by the Pages function. Filter on these for trustworthy slicing —
  client-supplied values are never trusted for tier or environment.
- **Bump the schema version when fields change semantics.** Adding a
  field is non-breaking; renaming, narrowing a type, or changing a
  bucket boundary is. The semver in `TELEMETRY_SCHEMA_VERSION`
  surfaces in `session_start.schema_version` so historical data can
  be filtered out.

## Local development

- **Console mode.** On by default under the dev server (`npm run
  dev`, `npm run dev:desktop`), off in a build. Events are logged to
  the browser console (`console.debug`, so the Verbose level) instead
  of POSTed; useful for verifying call-site behaviour without
  standing up Cloudflare. The default matters because the dev server
  proxies `/api` to the production node, which accepts `localhost`
  origins and would store a contributor's session as a real visitor
  (#531). `VITE_TELEMETRY_CONSOLE=false` sends from the dev server to
  test the transport. Those sessions report `build_channel=internal`,
  the dev server's default, but only on `session_start`: separating
  their other events takes a join on the session id (`index1`), the
  D1 rollups drop the field, and the dashboards and rollups filter
  only on the server's `internal` stamp, which a dev session doesn't
  get. So `/publish/analytics` counts an opted-in dev session as a
  visitor. `VITE_TELEMETRY_CONSOLE=true` turns console mode on in a
  build. Both defaults key on Vite's mode, so a dev server started
  with a custom one (`vite --mode staging`) counts as a build. It
  sends, and reports `public`, unless you set both variables.
- **Disabled mode.** Set `VITE_TELEMETRY_ENABLED=false` to compile
  out the entire emitter (`TELEMETRY_BUILD_ENABLED` becomes a
  const `false` and the call sites tree-shake).
- **Tier dev override.** The Tools → Privacy panel writes to
  `localStorage`; flipping it to Research mode lets local dev
  exercise Tier B paths.
- **Inspecting the queue.** `src/analytics/emitter.ts` exposes
  `__peek()` and `size()` for tests. Use them in unit tests; do not
  reach for them in production code.

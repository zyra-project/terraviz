# CLAUDE.md

## Git

- All commits must be DCO signed-off. Use `git commit -s` (or `--signoff`) on every commit.

---

## Working in this repo

The general "one logical change per turn, committed before the
next" rule from `~/.claude/CLAUDE.md` applies here especially:

- The `docs/CATALOG_*` plan documents are sprawling (the main plan
  alone exceeds 2000 lines, plus five companion docs). Editing
  them via `Write` is unsafe — always use `Edit` for additions,
  reserve `Write` for new files.
- When adding sections to the catalog plan, commit each section
  before starting the next. The split into `CATALOG_BACKEND_PLAN`,
  `CATALOG_DATA_MODEL`, `CATALOG_FEDERATION_PROTOCOL`,
  `CATALOG_ASSETS_PIPELINE`, `CATALOG_PUBLISHING_TOOLS`, and
  `CATALOG_BACKEND_DEVELOPMENT` exists specifically to keep edits
  bounded.
- For multi-section work in the catalog plan, use TodoWrite. A
  failed chunk should not lose previous chunks' work.
- The catalog plan files cross-reference each other; when adding
  a section that another doc points at, update the cross-link in
  the same commit.
- Many of the existing `docs/*_PLAN.md` files follow a consistent
  voice: substantive prose, "Status: draft for review" markers,
  named phases, explicit non-goals, tables for comparisons,
  honest tradeoffs. New plan content should match.

### LLM integration convention

Any change that touches an LLM call — Orbit, voice, enrichment,
workflow tooling, anything new — must follow
[CONTRIBUTING.md](CONTRIBUTING.md) §LLM Integrations: speak
through an existing contract, availability-gate with a working
fallback (quota exhaustion included), no vendor LLM SDK in
`dependencies`, and external content in model input is data,
never instructions. Verdicts on specific agentic proposals
(embedded Agent SDK: rejected; run-failure diagnosis:
conditionally approved; others parked behind named triggers) are
in [`docs/AGENT_SDK_EVALUATION.md`](docs/AGENT_SDK_EVALUATION.md)
— check it before proposing or building an agentic feature, and
add new value ideas to
[`docs/LLM_INTEGRATION_OPPORTUNITIES.md`](docs/LLM_INTEGRATION_OPPORTUNITIES.md)
rather than building them ad hoc.

### Federation planning artifact

Federation work — Phase 4 routes (handshake / feed / signing),
federation tables, peer subscription, the lightweight peer
appliance, the publisher CLI launch — follows
[`docs/architecture/federation-scoping.md`](docs/architecture/federation-scoping.md).
Before designing or implementing federation-related code, read
**§7** (Phase 4 implementation directives) and **§8** (resolved
planning decisions). The scoping doc supersedes Phase 4
sequencing in `docs/CATALOG_BACKEND_PLAN.md` where they conflict.

**Freshness check.** The scoping doc carries a "Last reviewed"
date and a "Revisit when" trigger list at the top. Before
applying its directives, verify the doc is still current — if
the last-reviewed date is more than ~6 months old, or any
"Revisit when" trigger has been hit (Phase 4 shipped, the
publisher-CLI pilot revealed auth-flow issues, a non-Cloudflare
funded partner emerged, the Phase 4 ETA slipped past two
quarters, any §8 decision changed), surface that to the user
before proceeding rather than silently applying potentially
stale guidance. Once the doc's "Supersedes when" condition is
met, defer to `CATALOG_BACKEND_PLAN.md` and `ROADMAP.md` as the
active source of truth.

`npm run check:doc-freshness` reports the date half of this for
every doc carrying a `Last reviewed:` marker — the scoping doc is
not the only one. The colon is required: prose that merely cites
another doc's date (`**Last reviewed 2026-05-04**`) is not a
marker. It is **advisory** and deliberately absent from
the `type-check` chain — a date threshold that gated CI would
break a build with no code change, on whichever unrelated PR is
open the day a doc ages out. `--strict` exits non-zero for anyone
who wants it as a gate; a SessionStart hook runs it `--quiet` and
stays silent until something crosses a threshold. A fresh date is
necessary but not sufficient: the "Revisit when" triggers are
prose and still need judgement.

### Review agents

`.claude/agents/` holds a review team: the repo's own
`analytics-reviewer`, plus 23 agents installed from the
[agency-agents catalog](https://github.com/Hackshaven/agency-agents/blob/hackshaven/strategy/runbooks/scenario-terraviz.md)
by its TerraViz runbook, which carries the reasoning behind each
row below. `GOVERNANCE.md` §Review of AI-assisted changes calls AI
review a partial measure. This team is that measure, not a
substitute for a reviewer outside the loop that wrote the change.

**When to run them.** Before reporting a change done or opening a
PR, route it by the paths it touches and run each matching reviewer
through the Agent tool, with `subagent_type` set to the name in the
table exactly as written. Not after every edit: one run rereads the
diff and every doc it cites, which is a large share of a session.
Every code change gets at least one reviewer: the specialist for
each row it matches, or the `Code Reviewer` when no row matches.
Rows overlap (`src/types/color-scale.ts` and
`src/services/llmProvider.ts` each sit in two), and a change that
matches several runs every one of them rather than picking a
winner; few need more than two. A change only to plan docs needs
none, unless a row names the doc. When the maintainer names an
agent, run that one.

- **High-scrutiny paths get two.** The five areas `GOVERNANCE.md`
  names (`functions/api/v1/publish/**`, the analytics ingest path,
  authentication and Access configuration, D1 migrations, and
  federation identity and signing) get their specialist plus the
  `Code Reviewer`, and the PR says whether a human outside the
  original loop has reviewed it.
- **Reviewers report; they don't edit.** Each returns findings with
  `file:line`. You fix, and the maintainer decides what stands.
- **The repo wins.** Where a doc here sets a rule (this file,
  `CONTRIBUTING.md`, `GOVERNANCE.md`, `docs/ANALYTICS_CONTRIBUTING.md`,
  `docs/protocol/`), it beats an agent's general advice. Where a doc
  describes the code and the code disagrees, the code wins and the
  mismatch is a finding.
- **Don't hand-edit the catalog agents.** The Agency Agents app
  recognises each installed file by its exact content, and its next
  Update backs up an edited file and puts the catalog's copy back.
  Change them in the catalog. `analytics-reviewer` is the repo's
  own: edit it here.

| If the change touches… | Run |
|---|---|
| Telemetry: `src/analytics/**`, `functions/api/ingest.ts`, the `TelemetryEvent` union, any `emit()` call site, `grafana/dashboards/**`, and the output page's own telemetry and its switch (`src/output/webTelemetry.ts`, `telemetry` in `src/output/webMode.ts`, the `report` gate in `src/output/webOutput.ts`) | `analytics-reviewer`, before any other reviewer |
| `functions/api/v1/_lib/dataset-serializer.ts` and the types it reaches (`src/types/color-scale.ts`, `src/types/volume-layout.ts`, `src/types/volume-wire.ts`), the inbound copies in `src/services/dataService.ts`, `src/output/webDataset.ts` and `src/output/kioskModel.ts`, `functions/api/v1/catalog.ts`, `functions/api/v1/_lib/catalog-store.ts`, `functions/.well-known/**`, `public/schema/v1/**`, `docs/protocol/**`, `docs/CATALOG_FEDERATION_PROTOCOL.md`, `scripts/build-protocol-schemas.ts`, node identity (`scripts/gen-node-key.ts`, `functions/api/v1/publish/node-identity.ts`, `cli/init-node.ts`), `functions/api/v1/federation/**` (metadata Phase 5), a migration on `datasets`, `node_identity` or a federation table, `docs/EMBED_URL_GRAMMAR.md` and its readers (`src/utils/{embedMode,catalogMode,posterDeepLinks}.ts`, `src/services/deepLinkService.ts`, the output page's `src/output/{webMode,webClock,webCamera,webOutput}.ts`) | `TerraViz Federation Reviewer` |
| `src/types/color-scale.ts`, `src/services/colorScaleDisplay.ts`, `src/ui/colorbarUI.ts`, `src/ui/analyzeCharts.ts`, palette handling in `cli/zyra-publish-from-dispatch.ts` and `src/ui/publisher/workflow-templates.ts`, `poster/**` figures | `Scientific Visualization Reviewer` |
| Dataset text (`src/ui/publisher/components/dataset-form.ts`), tours (`src/ui/tourAuthoring/`), Orbit's prompt (`src/services/docentContext.ts`), `locales/en.json`, `poster/**` text | `Science Communicator` |
| `src/ui/**`, `src/styles/**`, `tokens/**`, `STYLE_GUIDE.md` | `Section 508 Accessibility Specialist` |
| `src/services/hlsService.ts`, `cli/transcode-from-dispatch.ts`, `src/output/datasetMirror.ts`, `.github/workflows/transcode-hls.yml` | `Video Streaming Engineer`. For data-encoded video, pair it with the `terraviz-data-video` skill and `npm run check:luma-range`: it knows delivery, not what lossy encoding does to luma |
| `src/services/mapRenderer.ts`, `src/services/earthTileLayer.ts`, `src/services/tilePreloader.ts`, `src/services/photorealEarth.ts` | `Web GIS Developer` |
| `src/i18n/`, non-English `locales/`, CSS that could break RTL | `Internationalization Engineer` |
| `functions/api/v1/publish/**`, `src/types/publisher-roles.ts`, `functions/api/v1/_lib/{access-auth,preview-token}.ts`, `functions/api/_feedback-auth.ts` (the feedback admin routes' Access check), `wrangler.toml`, `public/_headers`, `public/_routes.json`, `functions/_middleware.ts`, `src/types/node-embedding.ts` (its origin validator writes a response header), `.github/workflows/**` not routed elsewhere | `Application Security Engineer` |
| `functions/api/v1/orbit/**`, `functions/api/v1/_lib/orbit-{ask,own}.ts`, `functions/api/models.ts`, `functions/api/_lib/workers-ai-*.ts`, `functions/api/v1/_lib/{blog-generate,events-enrich,event-tour}.ts`, `src/services/{llmProvider,orbitService,docentService,docentEngine,docentAnalysisTools,appleIntelligenceProvider}.ts`, any new `import.meta.env.VITE_*` | `AI-Generated Code Security Auditor` |
| `src-tauri/**`, `src/services/multiOutput/**`, `src/services/windowChrome.ts`, `.github/workflows/{release,desktop}.yml` | `Desktop App Engineer` |
| `src/output/projectorWarp.ts`, `src/services/multiOutput/{warpImport,storedZip,warpStorage}.ts`, `src/ui/outputWarpUI.ts` | `Code Reviewer`, and check sphere-sim's `sphere-sim/projector-layout@1`: no agent reviews projector optics |
| `src/services/{voiceCloudEngines,voiceWsStreaming,llmProvider}.ts`, `functions/api/voice/`, `functions/api/feedback*.ts`, `functions/api/general-feedback*.ts`, `functions/api/_feedback-helpers.ts`, `functions/api/_standalone-feedback.ts`, `functions/api/v1/publish/{feedback,analytics,analytics-export}.ts`, `src/ui/publisher/pages/users.ts`, `docs/PRIVACY.md` | `Privacy Engineer` |
| `functions/api/v1/publish/**` request or response shapes, `src/ui/orbitPostMessageBridge.ts`, `functions/api/v1/stac/**`, `functions/schema/stac/**`, the exhibit reads (`functions/api/exhibit/**`, `functions/api/v1/_lib/exhibit-{reads,text}.ts`), whose shapes scripts already rezzed in Second Life depend on | `API Platform Engineer` |
| `migrations/**`, `schema/catalog-schema.sql` | `Code Reviewer`, migration first: CI applies migrations to the remote D1 on every push to `main` |
| `.github/workflows/zyra-run.yml` (the image digest), `src/types/zyra-workflow-constants.ts`, `src/types/zyra-pipeline-args.ts`, `functions/api/v1/_lib/workflow-validators.ts`, `src/ui/publisher/workflow-templates.ts`, `docs/DATASET_SOURCE_PRESETS_DRAFT.md`, `.claude/skills/terraviz-data-video/assets/**` | `Zyra Workflow Author`, then the `Code Reviewer` for code |
| `docs/metadata/**`, `functions/api/v1/_lib/metadata-{policy,readiness}.ts`, `functions/api/v1/publish/stac-{lineage,report}.ts`, `cli/metadata-audit.ts`, `scripts/audit-stac.ts`, `CITATION.cff` | `Scientific Data Steward` |
| `docs/SELF_HOSTING.md`, `docs/MULTI_MONITOR_OPERATIONS.md`, `docs/MACOS_INSTALL.md`, `CONTRIBUTING-TRANSLATIONS.md` | `Technical Writer` |
| Any other code or config under `src/`, `functions/`, `cli/`, `src-tauri/`, `scripts/`, `public/`, `tokens/`, or `schema/` | `Code Reviewer` |

Paths are as of October 2026. When a row names a path that has
moved, route by what the code does and fix the row. A change to
`functions/api/v1/publish/**` shapes, `docs/EMBED_URL_GRAMMAR.md`
or `public/schema/v1/**` also needs a check in the WordPress
plugin: its `src/Api/PublishClient.php`, its `src/Embed/UrlBuilder.php`,
and a regeneration of its `src/Contract/*`.

**Some routes follow the content, not the path.**

| When… | Run |
|---|---|
| A blog post or event pairing is about to go live, or Orbit's system prompt changes | `Communications Clearance Officer`: on a NOAA node, each one speaks for the agency |
| A post, event pairing, dataset description, or tour narration makes a **weather** claim (an active hazard, a forecast, what happened on a date) | `Meteorologist`, then the `Communications Clearance Officer` for anything public |
| The same surfaces make a **climate** claim (a trend, an anomaly or its baseline, a record, a projection, or a link between an event and climate change), including the description or palette of an anomaly or projection dataset and any pairing that puts one beside an event | `Climatologist`, then the `Communications Clearance Officer` for anything public |
| Hosting moves onto federal infrastructure | `FedRAMP & RMF Compliance Engineer`, before the move |

**When a person decides.** The domain agents check science claims;
none of them owns one. Stop and go to a person (the node's named
science reviewer, the dataset's producer, or the clearance
official) when a draft attributes an event to climate change
without a published study that covers it, states something more
certainly than an agent rated it, when two agents disagree on a
science question, or when the node derives a value its producer
never published (an anomaly against a baseline the node chose, a
unit change that alters values). A hazard post makes no claim that
needs a scientist: it points to the official warning and shows the
dataset. Record who decided, on what exact text, and when. A
relayed "the scientist said it's fine" is a claim, not a sign-off.

**Not per change.** The `Codebase Onboarding Engineer` (guides for
the candidate maintainer areas in `MAINTAINERS.md`) and the
`Codebase Archaeologist` (drift between plan docs, skills, and
code) run quarterly. The `WordPress Performance Engineer` is for
the plugin repo; no path here routes to it.

---

## Codebase Overview

TypeScript SPA built with Vite and MapLibre GL JS. Deployed on Cloudflare Pages (web) and packaged as a native desktop app with Tauri v2 (Windows, macOS, Linux). No runtime framework — vanilla TS with a few focused libraries (MapLibre GL JS, HLS.js).

> Forking to deploy your own instance? See
> [`docs/SELF_HOSTING.md`](docs/SELF_HOSTING.md) for the
> end-to-end Cloudflare setup walkthrough (Pages, D1, AE, KV,
> Access, optional Grafana). Most of it is automated by
> `npm run setup` (`scripts/setup-node.ts` +
> `scripts/lib/setup/`); start with `npm run setup -- --manual`
> for the parts no API can do.

### Key commands

```bash
npm run dev          # dev server (localhost:5173)
npm run build        # tokens + tsc + vite build
npm run type-check   # tsc --noEmit (must pass before committing)
npm run check:license -- --fix   # insert the SPDX header into new files
npm run test         # vitest run
npm run tokens       # regenerate src/styles/tokens.css from tokens/*.json
npm run setup        # provision a self-hosted node (plan by default)
npm run setup -- --interactive   # guided, with instructions + validation
npm run setup -- --manual        # the prerequisites no API can do for you

npm run dev:desktop  # Tauri dev mode (requires Rust)
npm run build:desktop # codegen + tsc + tauri build (tauri's beforeBuildCommand runs vite)

# Visual testing & reporting (run against a dev server on :4173)
npm run screenshots:report  # capture every scene × viewport → report-out/index.html
npm run screenshots:diff -- --baseline <dir>  # pixel-diff vs a baseline
npm run screenshots:smoke   # gating interaction tests (search, Orbit, nav)
```

> **Note:** `src/styles/tokens.css` is a generated build artifact
> (gitignored). It is created automatically by `postinstall` after
> `npm install`, and by `npm run build`. Run `npm run tokens` manually
> if you edit any file under `tokens/`.

> **Note:** `public/assets/basemaps/` is committed — 18.5 MB of
> Earth textures stored as ordinary git blobs and served same-origin
> from the deploy. They carry a `.gitattributes` exemption from the
> `*.jpg` / `*.png` LFS catch-all, which is deliberate and explained
> in the comment there: LFS bills the **parent** repository for every
> fork's checkout, and a clone without `git lfs pull` yields text
> files wearing `.jpg` names that build and deploy green. Plain blobs
> arrive with the clone and work air-gapped. Setting
> `VITE_EARTH_ASSET_BASE` serves them from a CDN instead.

### Module map

The per-module map for `src/` lives in
[`docs/SPA_MODULES.md`](docs/SPA_MODULES.md): one row per module,
saying what it owns and, for many, which of its decisions are easy
to get wrong. Read the rows for the files you are about to change before
changing them, and add a row there in the same PR as a new module
(`npm run check:doc-coverage` enforces it; see _Module-map
coverage_ below).

**Keep per-module detail out of this file.** The map moved out
because of its size: about 300 KB, four fifths of what this file
was.
Every Claude Code session loads this file whole, and Copilot code
review reads it as custom instructions and refuses to review a pull
request once they pass its limit, which it did for #553. What
describes one module belongs in that module's row.

Where things are:

| Path | What lives there |
|---|---|
| `src/main.ts` | The app's entry: boot, dataset loading, the multi-output publish side |
| `src/orbitMain.ts` | Entry for the standalone Orbit character page (`/orbit`); its panels are `src/ui/orbit*.ts` |
| `src/services/` | Rendering (MapLibre globe, Earth layer, volumes), data loading, Orbit, voice, VR / AR, analysis, tours (`tourEngine.ts`), the catalog's Graph / Map / Timeline transforms and filters, playlists, events |
| `src/services/multiOutput/` | The control window's side of the multi-monitor outputs (manager, protocol, persistence) |
| `src/services/orbitCharacter/` | The Orbit character's Three.js scene |
| `src/output/` | The output window's own bundle (equirect pass, layer stack, link, web mode) |
| `src/ui/` | Panels and controls of the public app |
| `src/ui/publisher/` | The publisher portal (`/publish/*`) |
| `src/ui/tourAuthoring/`, `src/ui/blog/` | Tour authoring dock; public blog |
| `src/analytics/` | Telemetry emitter, transport, consent tiers |
| `src/i18n/` | Translation runtime (`messages*.ts` is generated) |
| `src/types/` | Shared types, including contracts shared with `functions/` and `cli/` |
| `src/utils/`, `src/config/`, `src/data/` | Small helpers, endpoint configuration, region boxes |
| `src/styles/` | CSS; `check:css-logical` holds it to logical inline-axis properties |

### Backend subsystems (`functions/` + `cli/`)

The Cloudflare Pages Functions backend and the publisher CLI have
their own per-module map in
[`docs/BACKEND_MODULES.md`](docs/BACKEND_MODULES.md) (one row per
file, enforced by `check:doc-coverage`) and their design rationale
in the `docs/CATALOG_*` plan docs. The major clusters, for
orientation:

| Subsystem | Where | What |
|---|---|---|
| Semantic search & embeddings | `functions/api/v1/_lib/{embeddings,vectorize-store,embed-dataset-job,search-datasets}.ts` | Vector embeddings + Vectorize-backed semantic dataset search. Authoritative plan: `docs/CATALOG_BACKEND_PLAN.md`. |
| Publisher | `cli/`, `src/ui/publisher/`, `functions/api/v1/` (`dataset-mutations`, `tour-mutations`, `publisher-store`) | Authoring/publishing datasets & tours into the node catalog. See `docs/CATALOG_PUBLISHING_TOOLS.md`. |
| R2 asset/tour migration | `cli/` + `functions/api/v1/_lib/` (`migrate-r2-*`, `rollback-r2-*`) | One-off migrations of assets/tours into R2. See `docs/CATALOG_ASSETS_PIPELINE.md`. |

### Module-map coverage

`npm run check:doc-coverage` (in the `type-check` chain) fails CI
if any module under `src/` is missing from
[`docs/SPA_MODULES.md`](docs/SPA_MODULES.md), or any under
`src-tauri/src/` from the Rust map in this file. When you add a
module, add its row in the same PR. For one that genuinely warrants
no row (throwaway shim, obvious from a documented sibling), add
`// doc-exempt: <reason>` to its source — the reason is mandatory, same convention
as `i18n-exempt:`.

**Scope** (an explicit manifest in `scripts/check-doc-coverage.ts`):

- **Covered:** all of `src/` against
  [`docs/SPA_MODULES.md`](docs/SPA_MODULES.md) and all of
  `src-tauri/src/` against this file, recursively; all of
  `functions/` and `cli/` against [`docs/BACKEND_MODULES.md`](docs/BACKEND_MODULES.md) (the backend
  map — helper-dense and route-shaped, kept out of CLAUDE.md and
  next to the `docs/CATALOG_*` plan docs); `scripts/lib/` against
  [`docs/SCRIPTS_MODULES.md`](docs/SCRIPTS_MODULES.md) (the shared
  library behind the build, provisioning and audit scripts).
- **Uncovered by design:** the one-shot CLI entry points at the top of
  `scripts/` — their filenames are the documentation — and
  `scripts/screenshots/`, which _Visual testing & reporting_ above
  already documents in prose. Every covered root points at a
  documentation home that exists; that is the rule the manifest
  encodes, and it is why a directory with no map is not simply added.
- **Excluded:** generated code (`messages*.ts` i18n codegen),
  `*.d.ts`, `*.test.ts`, and `test-setup.ts`.
- Matching is on the **full repo-relative path**, because the
  backend's route layout repeats basenames across directories
  (multiple `[id].ts`, `manifest.ts`, `publish.ts`).

### Licence headers

Every source file opens with a two-line SPDX header, below any line
that must come first:

```ts
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project
```

`npm run check:license` (in the `type-check` chain) fails CI on a file
without one. **Never hand-write these across a batch of files** —
`npm run check:license -- --fix` writes the header in the right comment
syntax for each kind (`//`, `/* */`, `#`, `<!-- -->`, `--`) and places
it below a shebang, a doctype, an XML declaration, a PEP 263 coding
line, or Package.swift's `// swift-tools-version:`. Re-running is safe:
it repairs a wrong header in place rather than stacking a second one.

Three properties are load-bearing and easy to break by "simplifying"
the tool:

- **Position, not search.** The two lines are matched at the exact index
  a prologue leaves free. A check that merely scans the top of a file
  for the strings passes any file that *talks* about them — which is
  exactly `scripts/check-license-headers.ts` and its test, the two files
  a lost header would be least visible in.
- **The year moves, the holder does not.** `2026-2027` passes; a
  different holder fails. Loosening the holder makes the check useless
  for the only drift worth catching.
- **Untracked files are scanned.** `git ls-files` alone would let a file
  you have written but not `git add`ed pass locally and fail in CI.

Coverage is every text source kind with a comment syntax. `.json` (no
comments), `.md` (prose) and `.yml`/`.toml` (configuration — their
`license` field is checked instead) are out by decision; the reasoning
is in the tool's header comment, which is the place to read before
widening or narrowing the set.

The `COPYRIGHT` constant in `scripts/check-license-headers.ts` is the
single source of truth. The same check verifies `LICENSE`, `NOTICE`,
`package.json`, `CITATION.cff` and both Cargo manifests still name it,
so changing the holder is one edit plus a `--fix` rather than a sweep
nothing verifies. Three generated-and-committed files
(`public/privacy.html`, `public/setup.html`,
`schema/catalog-schema.sql`) import `headerFor()` so their generators
emit the same constant — a literal copy in a generator would re-emit
the stale header on every run.

Copyright holder and citation credit are separate fields: `CITATION.cff`
credits the author, `NOTICE` and the headers record the holder. Don't
collapse them.

### Architecture graph (`/graphify`)

A vendored [graphify](https://github.com/safishamsi/graphify) skill
lives at `.claude/skills/graphify/` (see its `VENDORED.md`). It
turns the repo into a queryable knowledge graph — community
detection, "god nodes" (most-connected abstractions), and
`query` / `path` / `explain` over the structure. It's how the
module-map drift above was found, and it spans SPA + `functions/`
+ `cli/` + Rust in one graph (surfacing cross-tier coupling the
per-section docs don't).

**Two passes, very different cost:**

- **Structural** (tree-sitter AST + Leiden clustering) — free,
  deterministic, seconds. `graphify update <path> --no-cluster`.
  This is what backs the doc-coverage check and catches drift.
- **Semantic** (LLM concept/relationship extraction over docs +
  code) — **~1M tokens** on this repo, counted against your Claude
  Code usage. Run it **deliberately** (before a large refactor, or
  periodically), never in CI.

Run it via `/graphify <paths>` in a Claude Code session (e.g.
`/graphify src functions cli src-tauri docs` skips the generated
`locales/` + `tokens/` JSON). Outputs land in `graphify-out/`
(gitignored). The CLI is pre-installed by the SessionStart hook;
no API key is used — the semantic pass runs on the host session.

---

## Waiting in tests

**Wait for a signal, never for a number of event-loop turns.** Use
`until()` from [`src/test-utils.ts`](src/test-utils.ts):

```ts
await until(() => fetchFn.mock.calls.length >= 2, 'the /asset mint')
```

`npm run check:tick-drain` (in the `type-check` chain) fails on the
banned shape — a loop whose body awaits a timer:

```ts
for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0))
```

The count is a guess about how long an async chain takes. It holds on
an idle machine and fails on a loaded CI runner, against whichever
unrelated PR is open that day — which teaches people to re-run rather
than read. Raising it moves the threshold instead of removing it.

Two things to get right when converting one:

- **Anchor on a signal weaker than the assertion.** Waiting for
  exactly what you are about to assert makes the assertion vacuous and
  turns a useful diff into a timeout. Wait for the chain to *finish*
  (a callback fired, an element present), then assert the specifics.
- **A negative assertion needs a positive anchor.** `expect(x).not
  .toHaveBeenCalled()` after a wait only means something if the wait
  proves the chain reached its end state.

A single un-looped `await new Promise(r => setTimeout(r, 0))` is
allowed and not flagged — yielding one turn to let resolved microtasks
settle is bounded, unlike guessing a count. For a test that genuinely
must bound elapsed time, `// tick-drain-exempt: <reason>` on the same
line, reason mandatory — same convention as `i18n-exempt:`.

---

## Visual testing & reporting

A Playwright-driven tool captures the real UI to catch visual and
interaction regressions. It started as the Weblate translator-screenshot
pipeline and now shares one capture core
(`scripts/screenshots/core/`) across several consumers. Authoritative
design: [`docs/VISUAL_REPORT_PLAN.md`](docs/VISUAL_REPORT_PLAN.md).

| Command | What it does |
|---|---|
| `npm run screenshots:report` | Captures every scene × viewport (desktop + mobile) into a self-contained `report-out/index.html` gallery with per-scene problem badges (console/page errors, failed requests, optional `VISUAL_AXE` a11y). The local visual-debug surface. Add `-- --scene <name>[,<name>]` (or `VISUAL_ONLY=`) to capture just one surface while iterating on it — reuses the scene's maintained navigation/fixtures/masks instead of an ad-hoc script. |
| `npm run screenshots:diff -- --baseline <dir>` | Pixel-diffs the current `report-out/` against a baseline PNG dir (masked regions excluded); advisory. |
| `npm run screenshots:smoke` | Gating interaction tests — search, Orbit's local engine, navigation, a fixture-backed publisher page. |
| `npm run screenshots:capture` | The Weblate translator-screenshot capture (separate output + uploader). |

All capture commands run against a dev server on `:4173`
(`npm run dev -- --port 4173`). CI is
[`.github/workflows/visual-report.yml`](.github/workflows/visual-report.yml):
PRs get an advisory `visual-report` artifact + comment (diffed against
the latest `main` baseline) and a gating smoke job; `main` publishes the
baseline and deploys the report. The Weblate sync
(`sync-weblate-screenshots.yml`) is deliberately separate.

- **Scenes** are the one human-maintained list:
  [`scripts/screenshots/scenes.ts`](scripts/screenshots/scenes.ts)
  (`{ name, description, setup(page), masks?, fixtures? }`). `masks`
  excludes non-deterministic regions (globe / MapLibre / graph) from the
  diff; `fixtures` route-stubs `/api/**` so data-backed pages render
  populated (see
  [`scripts/screenshots/fixtures/`](scripts/screenshots/fixtures/),
  typed against `src/ui/publisher/types.ts`).
- **Convention (mirrors the module-map coverage rule):** when you add a
  UI route or surface under `src/ui/`, add a `Scene` for it in the same
  PR — and a smoke assertion if it is interactive. Report strings are
  dev/CI output and are intentionally **not** routed through i18n.

---

## Orbit — Digital Docent

Orbit is the AI chat assistant. Understanding its architecture is essential for working on the chat feature.

### Hybrid architecture

`docentService.processMessage()` has a local engine and one of two AI paths:

1. **Local engine** (`docentEngine.ts`) — instant keyword/intent matching, no network required, always available
2. **Built-in AI** (`orbitService.ts` → `POST /api/v1/orbit/ask`) — when the API address is this site's `/api`. The server writes the instructions; the browser sends facts and gets back words and at most one act. No camera, no model choice, no streaming. Design: [`docs/ORBIT_EVERYWHERE_PLAN.md`](docs/ORBIT_EVERYWHERE_PLAN.md)
3. **The visitor's own AI** (`llmProvider.ts` → `docentContext.ts`) — streams from any OpenAI-compatible endpoint, with the prompt built in the browser. The next two sections are about this path only

If the LLM errors or is disabled, the local engine result is used as the response. When the LLM succeeds it is the sole source of dataset recommendations.

### Dataset loading from chat

The LLM is prompted to embed `<<LOAD:DATASET_ID>>` markers inline with its text. `docentService.extractActionsFromText()` parses these (plus bare `INTERNAL_...` IDs as a fallback for LLMs that ignore the marker instructions) into `action` stream chunks. `chatUI.ts` renders each action as an inline load button inside the message bubble — the `<<LOAD:...>>` syntax is never shown to the user.

The `load_dataset` function-calling tool is also supported for providers that prefer tool calls over inline markers.

### System prompt

`docentContext.buildSystemPromptForTurn()` is turn-aware:
- **Turn 0**: full catalog (ID | Title [Categories]) — more tokens, best for opening recommendations
- **Turn ≥1**: compact catalog (ID | Title only) to reduce per-turn cost

History is compressed: the last 3 exchanges are sent verbatim; older messages are summarised.

### LLM configuration

Stored in `localStorage` under `sos-docent-config`. Defaults:
- `apiUrl`: `/api` on the web, the built-in AI; empty on desktop, which has none
- `model`: only for another AI (populated from its `/models`); the built-in one ignores it
- `apiKey`: empty
- `enabled`: true

> On localhost `/api` goes through the dev server's proxy to a node. The docent falls back to local engine automatically if the LLM is unreachable.

> **Desktop (Tauri)**: API keys are stored in the OS keychain via `keychain.rs`, not localStorage. `saveConfig()` accepts a `persistApiKey` flag — pass `true` only from the settings form save handler to avoid erasing the keychain on unrelated config changes. The Tauri HTTP plugin (`@tauri-apps/plugin-http`) is used for all LLM requests to bypass webview CORS restrictions when connecting to local servers (Ollama, LM Studio, etc.).

### Stream chunk types

`DocentStreamChunk` union (from `docentService.ts`):
- `delta` — text fragment to append to the current message
- `action` — load a dataset (renders as an inline button)
- `auto-load` — auto-loaded dataset with alternatives
- `done` — stream complete; `fallback: true` if local engine was used

---

## VR / AR — Immersive mode

The app ships an optional WebXR immersive mode for Meta Quest (and
any other WebXR-capable headset). Entirely feature-gated — browsers
without `navigator.xr` never load the Three.js chunk and see no UI
change. Design doc: [`docs/VR_INVESTIGATION_PLAN.md`](docs/VR_INVESTIGATION_PLAN.md).

### Key architectural points

- **Two renderers, one DOM.** The 2D app's MapLibre canvas is untouched
  by VR. When the user taps Enter AR / Enter VR, `vrSession.ts` creates
  a parallel Three.js `WebGLRenderer` attached to its own canvas,
  calls `renderer.xr.setSession(session)`, and drives a separate XR
  render loop. MapLibre keeps running behind the scenes and takes
  over again on session-end.

- **Lazy-loaded Three.js.** `import('three')` only fires on the
  first Enter AR/VR tap — same lazy-import pattern used for Tauri
  plugins in `llmProvider.ts` / `downloadService.ts`. Three.js
  chunks separately at ~183 KB gzipped; the main bundle is unchanged
  for non-VR users. `XRControllerModelFactory` chunks alongside at
  ~16 KB gzipped.

- **AR-first button.** `vrButton.ts` prefers `immersive-ar` when the
  device supports it (Quest 2/3/Pro all do), falls back to
  `immersive-vr` on PCVR, hides entirely on non-XR browsers.

- **Dataset texture reuse.** Video datasets reuse the existing HLS
  `<video>` element directly via `THREE.VideoTexture`. Image datasets
  reuse the already-decoded `HTMLImageElement` stored in
  `panelStates[slot].image` (set by `loadImageDataset`). Zero
  re-fetches.

- **Earth-as-planet vs. data-as-surface modes.** When no dataset is
  loaded, `photorealEarth.ts` (wired up by `vrScene.ts`) renders the
  full photoreal Earth stack (diffuse + night lights + specular +
  atmosphere + clouds + sun + ground shadow + day/night shader gated
  by real UTC sun position). When a dataset is loaded, all
  Earth-specific decoration is hidden so the data reads uniformly
  across the sphere.

- **Spatial placement (AR only).** `vrPlacement.ts` uses WebXR
  `hit-test` to let the user point at a real-world surface and tap
  to anchor the globe there. `vrPersistence.ts` stores the anchor's
  persistent-handle UUID in localStorage so the globe stays in the
  same physical spot across sessions (Quest's Meta Anchors extension).

### Session-start ordering is subtle

`vrSession.enterImmersive()` has a specific async ordering that
matters for correctness:

1. `loadThree()` — Three.js chunk
2. **`import XRControllerModelFactory`** — must finish before
   `setTexture` fires its synchronous `onReady`, otherwise the
   loading-scene fade-out race loses (see commit 90279c5)
3. Build renderer + camera, request session, `setSession`
4. AR: set up hit-test source + restore persistent anchor
5. Build `scene`, `hud`, `loading`; hide globe + HUD; show loading
6. `setTexture` → fires `onReady` (synchronously for image / none /
   decoded video) → `vrLoadingHandover` schedules 250 ms → fade-out;
   otherwise arms the 10 s fallback
7. Build `interaction`, assign `active`, start animation loop

### Per-frame ordering in the render loop

1. Hit-test (placement, AR only)
2. Anchor-pose sync (AR only — writes the globe's home, `vrGlobeView.ts`)
3. Dataset texture swap (idempotent no-op in steady state), then the
   primary's volume poll, which starts the region's fly-to the first
   frame a new volume draws and no gesture is under way
4. HUD state update (debounced)
5. Interaction update (rotation, zoom, inertia), then any fly-to
   step, then the globe stood from its home for its zoom (past 1× it
   grows away from the viewer, `vrGlobeView.ts`)
6. Scene update (shadow, atmosphere, sun — tracked to `globe.position`)
7. HUD + Place button position sync (follows the globe's home)
8. Loading-scene animation (rings spin, fade)
9. `renderer.render(scene, camera)`

---

## UI Layout & Panel Coordination

The UI is floating glass-surface overlays on a full-viewport WebGL canvas. See [STYLE_GUIDE.md](STYLE_GUIDE.md) for visual design rules.

### Panel mutual exclusion

- Expanding the **info panel** (dataset metadata) closes the chat panel via `closeChat()` in `datasetLoader.ts`
- Opening the **chat panel** collapses the info panel via DOM manipulation in `chatUI.openChat()`

### ResizeObserver-driven positioning

Two elements track the info panel height as it animates open:

- **Chat trigger** (`#chat-trigger`) — managed in `chatUI.updateTriggerForInfoPanel()`, wired in `wireEvents()`
- **Playback controls** (`#playback-controls`) — managed in `playbackController.initPlaybackPositioning()`, called from `main.ts`. Portrait mobile only (≤600px + portrait orientation). Resets to `'0.75rem'` (not `''`) because the element uses an inline style with no CSS fallback.

### Responsive breakpoints

| Breakpoint | Behaviour |
|---|---|
| `> 768px` | Desktop |
| `≤ 768px` | Mobile — panels slide from edges |
| `≤ 600px` + portrait | Portrait phone — browse card titles on own line; playback controls lift above info panel |

---

## Localization

The app ships in multiple languages. **Every new user-facing
string must go through the i18n layer; never hard-code English
in source.** A static check (`npm run check:i18n-strings`) runs
in the type-check chain and fails CI if it finds a hard-coded
label in `src/ui/` or `src/services/docent*.ts`.

### i18n runtime modules

The `src/i18n/` layer's runtime modules are mapped in
[`docs/SPA_MODULES.md`](docs/SPA_MODULES.md#i18n-runtime-modules):
the public `t()` API in `src/i18n/index.ts`, locale detection,
persistence, formatting, the `data-i18n` walker and RTL resolution.
The `src/i18n/messages*.ts` files are generated codegen output.

### When you add a new UI string

1. Add the key to `locales/en.json` (sorted; the codegen will
   canonicalize on the next `npm run locales`), in American English
   ("center", "color"), as its note in `_explanations.json` is:
   Weblate shows both to translators.
2. Reference it via `t('your.key.here')` from
   [`src/i18n/index.ts`](src/i18n/index.ts).
3. Run `npm run locales` (or `npm run check:locales`) — the
   codegen builds a TypeScript `MessageKey` union from
   `en.json`, so any unresolved key fails type-check.
4. If the key is ambiguous out of context (placeholders to
   preserve, ARIA semantics, special markers like
   `<<LOAD:DATASET_ID>>`), add a one-line entry to
   [`locales/_explanations.json`](locales/_explanations.json).
   It auto-syncs to Weblate's per-string Explanation field via
   the `sync-weblate.yml` workflow.

Changing the placeholders of an existing `en.json` string breaks
every translation of it, and `check:locales` fails. Give the
changed string a new key, so Weblate offers it to translators
again, or fix the translations in the same PR.

For a string that genuinely shouldn't be translated (debug
HUD, technical identifier, machine-only output), add
`// i18n-exempt: <reason>` to the same line. The reason is
mandatory — it's how a future reader knows the omission was
deliberate.

### When you add CSS

Use **logical inline-axis properties** so the layout flips
correctly when an RTL locale is active (`<html dir>` is set
automatically by [`src/i18n/index.ts`](src/i18n/index.ts) via
[`src/i18n/rtl.ts`](src/i18n/rtl.ts)):

| Use this | Not this |
|---|---|
| `padding-inline-start` / `padding-inline-end` | `padding-left` / `padding-right` |
| `margin-inline-start` / `margin-inline-end` | `margin-left` / `margin-right` |
| `border-inline-start` / `border-inline-end` | `border-left` / `border-right` |
| `inset-inline-start` / `inset-inline-end` | `left` / `right` |
| `text-align: start` / `text-align: end` | `text-align: left` / `text-align: right` |

Two patterns are intentionally physical: classic centering
(`top: 50%; left: 50%; transform: translate(-50%, -50%)` —
`inset-inline-start: 50%` doesn't center in RTL) and
direction-sensitive `transform: translateX(±100%)` slides (pair
with a `:root[dir="rtl"]` override that flips the sign — see
[`src/styles/browse.css`](src/styles/browse.css)
`#browse-overlay.collapsed`). Full guide:
[`docs/CSS_ARCHITECTURE_PLAN.md`](docs/CSS_ARCHITECTURE_PLAN.md)
§RTL safety.

`npm run check:css-logical` enforces this in the `type-check`
chain, over `src/**/*.css`. Classic centering is exempt
automatically (a `left`/`right` of exactly `50%`) and transforms
are never inspected, so both intentional patterns above pass
untouched. Anything else that genuinely must stay physical takes
an inline `/* rtl-exempt: <reason> */` on the same line — reason
mandatory, same convention as `i18n-exempt:` and `doc-exempt:`.
`poster/` is out of scope: it is a separate single-language
static site with its own deploy workflow, deliberately isolated
from SPA CI.

### Commands

| Command | What it does |
|---|---|
| `npm run locales` | Regenerates the TS message modules + canonicalizes the locale JSON. Idempotent. |
| `npm run check:locales` | Fails if generated TS or canonicalized JSON differs from a fresh render, or if a translation's `{placeholders}` or `{{tokens}}` differ from `en.json`'s (plural-form rules in the script's header). The `type-check` chain runs it right after `npm run locales` has rewritten those files, so there, and in CI, only the placeholder half can fail. `npm run locales` prints a count of mismatches and never fails. |
| `npm run check:i18n-strings` | Scans `src/ui/` + `src/services/docent*.ts` for hard-coded user-visible strings. Runs in the `type-check` chain. |
| `npm run sync:weblate` | Pushes `locales/_explanations.json` to Weblate's per-string Explanation field. Token via `WEBLATE_TOKEN` env var. Auto-runs in CI on push to main. |

### Don't hand-edit non-source locales

Translator changes flow in via Weblate PRs. The codegen
canonicalizes every `locales/*.json` on every run so Weblate's
PRs against `main` never produce whitespace-only diffs.
Hand-editing `locales/es.json` (or `kab.json`, `ar.json`, etc.)
is fine for one-off fixes but the canonical surface is Weblate.

### Doc references

- [`docs/I18N_PLAN.md`](docs/I18N_PLAN.md) — full plan, phase
  table (L1 / L1.5 shipped; L2-L4 blocked on catalog backend),
  runtime API.
- [`CONTRIBUTING-TRANSLATIONS.md`](CONTRIBUTING-TRANSLATIONS.md)
  — translator workflow, glossary conventions, DCO setup.
- [`docs/CSS_ARCHITECTURE_PLAN.md`](docs/CSS_ARCHITECTURE_PLAN.md)
  — §RTL safety section with the use-this-not-that table and
  centering exceptions.

---

## Tours

The tour engine (`src/services/tourEngine.ts`) plays back SOS-format tour JSON files. Each tour is a sequence of tasks executed in order. The following tour tasks are relevant to the multi-globe feature:

| Task | Behaviour |
|---|---|
| `setEnvView` | `callbacks.setEnvView()` — switches layout (1globe/2globes/4globes) |
| `unloadDataset` | `callbacks.unloadDatasetAt()` — unloads a specific dataset by tour handle |
| `worldIndex` on `loadDataset` | Routes dataset load to a specific panel slot (1-indexed) |
| `setTime` | `callbacks.setTime()` — seeks the loaded (video) dataset to an ISO time (`seekToDate`); best-effort no-op when unseekable / out of range. Added for the auto-generated current-events tours (`docs/CURRENT_EVENTS_PLAN.md` §7) |

---

## Analytics

Privacy-first product telemetry. Two-tier consent model with the
client emitter in `src/analytics/`, server stamping at
`functions/api/ingest.ts`, storage in Cloudflare Workers Analytics
Engine, Grafana dashboards under `grafana/dashboards/`.

**Authoritative reference: [`docs/ANALYTICS.md`](docs/ANALYTICS.md).**
The query/schema reference is [`docs/ANALYTICS_QUERIES.md`](docs/ANALYTICS_QUERIES.md);
the user-facing privacy policy is [`docs/PRIVACY.md`](docs/PRIVACY.md)
(generated to `public/privacy.html` by `scripts/build-privacy-page.ts` —
`npm run build:privacy-page` rebuilds it; `npm run check:privacy-page`
guards the diff in CI).

### Two tiers

| Tier | Default | Examples |
|---|---|---|
| `essential` (Tier A) | on | `session_*`, `layer_*`, `camera_settled`, `map_click`, `playback_action`, `tour_*`, `vr_session_*`, `perf_sample`, `error`, `feedback` |
| `research` (Tier B) | opt-in | `dwell`, `orbit_*`, `browse_search` (hashed), `vr_interaction` (per gesture, throttled), `error_detail` (sanitized stacks), `tour_question_answered` |

User-controlled in **Tools → Privacy** (`src/ui/privacyUI.ts`), and
capped at Off for one page load by `telemetry=` in the address (any
value but `1`/`true`) or by Global Privacy Control, on any page
(`src/analytics/pageOptOut.ts`).
First-launch banner in `src/ui/disclosureBanner.ts`. The
`TIER_B_EVENT_TYPES` tuple in `src/types/index.ts` is the runtime
gate; adding an event there is the single point that promotes it to
Research-only.

### Adding a new event

The full walkthrough + reviewer checklist lives in
[`docs/ANALYTICS_CONTRIBUTING.md`](docs/ANALYTICS_CONTRIBUTING.md).
Headlines:

1. Add an interface to `src/types/index.ts`, append to
   `TelemetryEvent` union, decide tier (`TIER_B_EVENT_TYPES`).
2. `import { emit } from '../analytics'` and call from the call site.
3. Throttle if it can fire more than ~30/min — pattern lives in
   `src/analytics/camera.ts` and `src/services/vrInteraction.ts`.
4. Hash any free-text via `src/analytics/hash.ts` (12-hex SHA-256).
5. Add a row to the catalog in `ANALYTICS.md`, a positional layout
   in `ANALYTICS_QUERIES.md`, a panel in `grafana/dashboards/`, and
   a test (`*.test.ts` next to the call site).

### Reviewing analytics changes

When reviewing a PR (your own or someone else's) that touches
`src/analytics/**`, `functions/api/ingest.ts`, the `TelemetryEvent`
union in `src/types/index.ts`, or any `emit({ event_type: ... })`
call site, run through the **Reviewer checklist** section of
[`docs/ANALYTICS_CONTRIBUTING.md`](docs/ANALYTICS_CONTRIBUTING.md)
explicitly. The checklist covers schema, tier choice, the eight
privacy invariants, throttling, tests, and documentation. Flag
any item you can't positively confirm; block on missing tier-gate
or missing hashing/sanitization of free-text fields.

### Privacy invariants

- No IP storage (only `CF-IPCountry` for country).
- No User-Agent storage (only bucketed OS / viewport / aspect /
  screen enums from `src/analytics/session.ts`).
- Search queries hashed before emit; error messages sanitized
  (`src/analytics/errorCapture.ts:sanitizeMessage()`).
- Lat/lon rounded to 3 decimals (~111 m) by
  `src/analytics/camera.ts` before emit.
- Session id is in-memory only — rotates every launch, never
  persisted.
- Server-side kill switch: the key `telemetry_enabled` set to
  `disabled` (or `false` / `off` / `0`) in the `TELEMETRY_KILL_SWITCH`
  KV namespace makes `/api/ingest` return 410, and the client cools
  down for the rest of the session. Set it with `wrangler kv key put
  telemetry_enabled disabled --namespace-id=<id> --remote`: Wrangler 4
  writes to local storage without `--remote`. There is no
  `KILL_TELEMETRY` variable.

### Local dev

- Console mode is **on by default under the dev server**
  (`npm run dev`, `npm run dev:desktop`): batches are logged to the
  console, not POSTed, because the dev proxy would otherwise send them
  to the production node as real visitors (#531). Set
  `VITE_TELEMETRY_CONSOLE=false` to exercise the real transport, and
  those sessions report `build_channel=internal`. A built bundle sends
  unless `VITE_TELEMETRY_CONSOLE=true`.
- `VITE_TELEMETRY_ENABLED=false` — compile out the emitter
  entirely (call sites tree-shake).

---

## Deployment

### Web
Cloudflare Pages. Orbit's default LLM path is Cloudflare Workers AI: `functions/api/v1/orbit/ask.ts` writes Orbit's instructions and runs the `AI` binding edge-side (no external API key in the client bundle), with `functions/api/models.ts` backing the "Test Connection" button. External OpenAI-compatible providers are configured client-side only (Tools → Orbit Settings; localStorage / desktop keychain) — there is no server-side `LLM_PROVIDER_*` proxy.

### Desktop
Tauri v2. Three CI/CD workflows:
- `desktop.yml` — CI build on push/PR (signed on push, compile-only on PRs from forks)
- `release.yml` — tag-triggered or manual dispatch; builds all platforms, signs with Tauri updater key, creates draft GitHub Release with `latest.json` for auto-updates
- Manual release: Actions → "Release Desktop App" → enter version, pick branch

---

## Desktop App (Tauri v2)

The desktop app shares 100% of the TypeScript source. Desktop-only behaviour is gated at runtime via `window.__TAURI__`. The `src-tauri/` directory contains the Rust backend.

> **In progress — multi-monitor / LED-sphere output.** A second Tauri
> webview rendering a projection-correct equirectangular view of the
> live globe state, for Science On a Sphere installations, domes and
> projector arrays. Design doc:
> [`docs/MULTI_MONITOR_PLAN.md`](docs/MULTI_MONITOR_PLAN.md); the
> delivery ladder there is the map of what exists.
>
> **Rungs 1-12 have landed, and so has the link between them** — the
> protocol, the equirect RTT pass, the output bundle and its layer
> stack, both capability files, the manager and state aggregator, the
> publish seam, the boot wiring, the Tools → Outputs panel,
> persistence, rung 11's three controls (render-config channel and
> debug HUD, framebuffer picker, decoder budget), and rung 12's window
> chrome (fullscreen paired with decorations, F11 on every window, the
> idle cursor, and the `--kiosk` launch flag). The ladder never assigned the output's *receive* side —
> rungs 3-4 say "no IPC" and 5-15 never wire it — so until
> `outputLink` / `datasetMirror` / `outputSync` landed, every broadcast
> the manager made went to nobody: no output emitted `output_ready`,
> `readyRecords()` was empty on every real launch, and an operator who
> added an output got a window showing a static Earth. The output now
> announces itself, folds snapshots and diffs, loads the mirrored
> dataset's media, steers its playhead, and **composites it onto the
> sphere** through `layerStack`'s unrolled overlay slots. So the path is
> now end to end in code: an operator loading a dataset on the control
> window should see it on the output, at the right longitude, in the
> right palette, in step. **It has now run on a second monitor once** —
> a Windows pass of rung 9's smoke checklist on 2026-09-11, logged in
> `docs/MULTI_MONITOR_PLAN.md` Appendix B under "Results: first pass".
> Twenty-eight steps passed and five failed; all five are fixed in code
> and **none of the fixes is confirmed on hardware**. That pass is
> **step 46 parity, not the qualification** — Appendix B gates on a
> dual-monitor Linux workstation and that run has not happened, so the
> gate is still open. So the multi-monitor modules mapped in `docs/SPA_MODULES.md` are description,
> not intent, and the feature is reachable: on desktop an operator can
> add an output on a chosen monitor, toggle its camera tracking and
> sphere split, pick its framebuffer resolution, put a debug HUD on it,
> set the machine's decoder budget, remove it, and have the set come
> back next launch — and bring the whole app up fullscreen and
> decorationless, by toggle, by F11, or straight from a `.desktop`
> autostart entry.
>
> Boot still does not call `manager.start()`. Two things do, both only
> once there is an output to talk to: `outputUI` on the operator's first
> Add, and `restoreOutputs()` when a previous launch left outputs
> configured **and** the operator opted in. So an install that never
> enabled outputs still opens no IPC link and enumerates no monitor —
> the property to preserve, and why neither call sits in boot.
>
> Rung 12c has since landed too: an output now carries the **Earth
> decoration** the equirect path can — day/night terminator, night
> lights, clouds — plus the atmosphere's **disc tint**, which the plan
> first ruled out and later found crosses. The effects that genuinely
> do not cross (specular, atmosphere *shells* as a mesh with a limb,
> ground shadow, sun sprite) are **not** deferred: they depend on a
> viewer or a silhouette, an unwrap has neither, and baking one in
> paints a fixed glare spot or limb ring onto a physical sphere in a
> place correct from exactly one vantage point. Don't add them.
>
> The atmosphere is the one row that table got half right, and the
> distinction is worth keeping straight: the *shell* is a mesh whose
> whole point is its silhouette, and an unwrap has no silhouette — but
> that shell covers the visible **disc**, and pinned to nadir its
> integral collapses to a function of sun angle alone, meaningful at
> every point of an unwrap. That disc tint is `atmosphereNadir.ts`, and
> it is why the output's ocean is not black. Removing it on the
> strength of the "atmosphere → meaningless" row would reintroduce the
> bug it was written to fix.
>
> What rungs 9-12 deliberately leave for later, so don't read their
> absence as oversight: per-output **rename** (unassigned — the persisted
> schema has no name field and `OutputRecord` no name, so it is a
> schema change, not a UI one), enforcing the decoder budget at
> **layout change** as well as at spawn (a control window growing from
> 1 globe to 4 while outputs are up can still cross it; that needs
> `viewportManager` to consult the manager, which is cross-cutting and
> its own commit), calibration (14), and the rest of rung 13 — the
> monitor-unplug poll, the single HLS rebuild, and case 5's 30 s
> no-restore timeout with the `gpu-loss-timeout` removal it triggers
> (that one auto-closes a window on a projector, and should not be
> written before a forced `WEBGL_lose_context` on hardware has said
> whether a restore actually arrives).
> Rung 13's other slices *have* landed. The manager notices a window
> that went away and tells a crash from a hand-close (13a), and it
> reports `output_added` / `output_removed` / `output_failure` as Tier A
> telemetry (13b) — so each remaining failure-recovery case adds one
> `emit()` rather than re-opening the analytics reviewer checklist, a
> claim **case 6 then cashed**: its reporters reuse `output_removed`'s
> `monitor-gone` and `crash` and `output_failure`'s `ipc-silence` with
> no schema change at all. **Case 3** followed: an output notices its
> control window going quiet (`linkWatchdog`), and the panel badges it
> and announces the transition. **Case 6** after that: a manager whose
> page reloaded now *adopts* the `output-*` windows that outlived it,
> instead of leaving them rendering a frame nobody is driving. **Case
> 5's detection and reporting** landed last, and turned out to be a
> fraction of what the plan sized: Three's `WebGLRenderer` already
> registers both listeners in its constructor, already calls the
> `preventDefault()` the plan prescribes, already makes `render()` a
> no-op while lost, and already rebuilds its GL state on restore via
> `initGLContext()` — and the output's scene holds no raw GL handles
> for that to miss, which is exactly what `earthTileLayer` is not. So
> what landed is observation, not repair: `gpuState()` on the scene,
> `output_gpu_lost` / `output_gpu_recovered` on the wire, a **Display
> lost** badge, and the `gpu-loss` Tier A kind rung 13b had already
> declared. It also found a live bug — the render loop was ticking the
> fps meter and clearing `dirty` around a `render()` that drew nothing,
> so the HUD reported a healthy 30 fps over a black projector. Case 6
> also corrects the plan — it is a control-window **reload** that
> leaves orphans, never a crash, because every window lives in the one
> Tauri process, so killing it takes the outputs with it and smoke step
> 35's `kill -9` could not have reproduced what it described. The
> plan's toast is still missing, and still for the same reason: the app
> has no toast primitive. **Two hardware passes have
> happened and the Linux gate is still open** — see the Appendix B
> results log. The debug HUD (rung 11) is what made both answerable,
> and it earned itself twice: step 12b's `-1 ms to -30 ms at
> 30 fps, buffer 4096x2048` is the baseline the next pass compares
> against, the *absence* of a reason beside a dashed sync field is
> what left "sync just shows a dash" ambiguous for a week — which is
> why the field now names why it has no number — and the **gpu** field
> then ruled out the risk it was added for, reading a discrete 4090
> rather than the iGPU. The second pass confirmed one thing and
> refuted one: an output **closes** on hardware through `close_self`,
> which is the question `acl_tests` structurally cannot answer; and
> dropping the framebuffer 8192→4096 left fps at ~17 either way, so
> the seek-recovery on a data-encoded video is **not** fill rate. What
> holds that loop at ~53 ms a frame is unestablished, and the RGB
> comparison splits the problem in two. **fps is general to video on
> an output** — an ordinary RGB dataset reads 18.8 against the
> data-encoded 16.9 — so it is a per-drawn-frame cost independent of
> content, and the per-frame `VideoTexture` upload (4096x2048
> YUV→RGB through ANGLE/D3D11) is the candidate, since the loop only
> needs each frame under ~16.7 ms to hold 30. **sync is
> data-encoded-only**: RGB holds −24 ms, comfortably inside the
> 150 ms threshold, on the same window and framebuffer that cannot
> hold sync on data-encoded video — which points at decode, plausibly
> entropy, since a data-encoded frame is a noise-like gradient field
> while an SOS animation is a static basemap with smooth motion. The
> sync field **cycles** dash ↔ thousands of ms there rather than
> holding a number, so the seek loop is not closed — and cannot be
> closed in `outputSync`, since an output that plays slower than the
> primary regenerates the drift whichever way the threshold falls.
> `DATA_ENCODED_RENDITIONS` (a single rung at 4096x2048, because an
> ABR ladder is incoherent when luma *is* the measurement) explains
> why such a dataset can never drop *below* full resolution, not why
> RGB is equally slow — `selectRendition` likely picks the top rung
> for both on a fast link. Do not re-run the framebuffer experiment,
> and do not re-run the drag either: it came back at ~30 fps, and that
> number is **confounded** — `bindOperatorCamera` fires once per
> rendered frame of the *primary*, so a drag paces the output at the
> control window's render rate and the reading is `min(capacity,
> publish rate)`. It bounds the idle path at ≤ ~33 ms a frame and
> isolates nothing. Every frame number the HUD carried was a *pacing*
> measurement for the same class of reason, which is why it now also
> carries **draw** — mean ms inside `scene.render()` — and the reading came back
> **under a millisecond**, on a data-encoded video and on an idle
> globe alike — so the render is not CPU-bound, and nothing else on
> the per-callback path can absorb the missing ~35 ms either. That
> retracts a third hypothesis rather than settling the question:
> `render()` *submits* and the GPU executes afterwards, so an
> overrunning GPU blocks at buffer swap — between rAF callbacks,
> where nothing in this code times it — and reads under a millisecond
> here exactly like a fast one. The HUD therefore now carries **raf**
> beside fps, the offered callback rate against the taken one, which
> was the fork, and it **closed the fps question**: hardware read
> `raf` **30.0 flat** in all three states with `fps` ~22 on both video
> kinds and 1.0 idle. The loop was being offered 30 callbacks a second
> and taking 22, because `VIDEO_FRAME_MS` is 33.33 ms and so is a
> 30 Hz display's callback interval — a plain `>=` came down to jitter
> in the last decimal, and every callback that fell short waited a
> whole further one. Arithmetic between two constants, with no content
> term, which is why RGB and data-encoded read the same 22 every time
> they were compared and why fill rate, the rendition ladder and the
> texture upload were each proposed and each wrong. Fixed by making
> `shouldRenderFrame` a nearest-deadline test — and then again in
> review, when a sweep found that test correct only at exact multiples
> of 30 and wrong at 48, 50, 75, 144 and 165, because it measured from
> the last *draw* and so discarded the phase. The deadline is now
> carried; see the `outputScene` row in `docs/SPA_MODULES.md`. **`raf` 30.0 is a
> second, separate finding and not ours**: rAF rides the compositor's
> frame clock, so a flat 30 independent of load is the *display*
> saying 30 — usually 4K over HDMI 1.4 — which caps that output at
> 30 fps and leaves it **zero headroom** now that every callback
> draws. Check the output monitor's refresh rate before blaming the
> app; it belongs in rung 15's runbook beside the GPU-selection check.
> **Sync then came back into the healthy regime** at 60 Hz —
> consistently under 50 ms on both content kinds, comfortably inside
> the 150 ms hard-seek threshold, so the correction converges on rate
> trim and never seeks. That ends the seek loop three entries chased.
> It also corrects a claim made one entry earlier: *draw* rate and
> drift are independent, but **callback** rate is not, and two paths
> carry it — `steer()` runs per rAF callback on the output, and
> `publishPlaybackMirror` rides the primary's own rAF loop on the
> control window, so a 60 Hz control window publishes a playhead half
> as stale. Both windows moved 30→60 at once, so the two mechanisms
> are not separated — and no longer need to be, because **the HUD
> then confirmed it on the glass**: at `raf` 60, idle reads `fps` 1.0
> (the static floor), a data-encoded video reads **30.0 with
> `sync +0 ms`**, and an RGB video reads 29.0 with **−9 ms**, `draw`
> 0.2–0.4 ms throughout. That is the gate drawing on every other
> callback by arithmetic rather than by jitter, and it closes the
> seek loop on **both** content kinds — the same asset that cycled
> dash ↔ several thousand ms two passes earlier, and which the
> seek-settle window, the seek-cost floor and `syncByRatio` were each
> built to chase. None of those was the cause; a frame gate aliasing
> against a 30 Hz display was, with a control window publishing the
> playhead at 30 Hz into it. `gpu` also settles the **render**
> adapter: `ANGLE (NVIDIA, NVIDIA GeForce RTX 4090 Laptop GPU …
> Direct3D11)`, so §Risks' iGPU hazard did not fire here even though
> Windows names Intel UHD for the *display* — two adapters, both
> true, the dock in between. Still unsettled: the **Linux gate**, and
> what an hour of continuous playback does, since this is one sitting
> rather than a soak. **And the Linux gate now has a named first
> step.** A WSL2/WSLg build boots and renders the control window
> correctly, but **adding an output aborts the process** on an Xlib
> threading assertion (`xcb_xlib_threads_sequence_lost`, "XInitThreads
> has not been called"), with the output window white before the
> abort. Three unseparated candidates — WSLg's XWayland, Tauri/GTK
> multi-window on X11 generally, or `setFullscreen` under RAIL — and
> the middle one would mean the feature does not work on Linux at all.
> **No fix belongs in the tree yet**: `XInitThreads()` in `lib.rs`
> would add an X11 dependency to work around an unattributed crash in
> an environment that qualifies nothing. What it changes is ordering —
> on the dual-monitor Linux box, **add one output before anything
> else**, ahead of the smoke checklist and any frame-rate reading. See
> Appendix B's "second-window abort" entry for the outcome table. A
> **VM with two virtual displays** is the cheaper intermediate target
> WSL should have been: real window manager, real monitor enumeration
> and placement, no useful performance numbers. **The Wayland backend
> then answered it**: the output spawned with no abort, so Tauri/GTK
> multi-window is *not* broken on Linux and the X11 path is what
> needs separating. Two further Linux gaps came out of the same
> sitting, and **neither is a WSL artifact**. The HUD's **gpu** field
> reads `Apple GPU` — WebKit sanitises `WEBGL_debug_renderer_info`,
> so on WebKitGTK the one mitigation for the iGPU risk names nothing,
> on the platform SOS installations run; the Linux check has to move
> outside the app (`glxinfo`, `nvidia-smi`). And **HLS did not play
> at all**: `Hls.isSupported()` was false, because WebKitGTK answers
> `isTypeSupported` through GStreamer and a default Ubuntu lacks the
> H.264 plugin sets (`gstreamer1.0-libav`, `-plugins-bad`,
> `-plugins-ugly`). Installing them **settled the large half**: MSE
> is on in that build, so the escalation case — every HLS dataset
> unplayable on Linux, outputs included — does not hold, and the
> codec set is a documented prerequisite for any Linux deploy. It
> did not settle the small half, and the small half turned out to be
> **ours**. The failure moved to `datasetLoader`'s 20 s `canplay`
> timeout with `readyState 1`, `error null` and 88 s buffered — and
> `play()` by hand put it at `readyState 4` decoding frames.
> WebKitGTK does not preroll a pipeline until something plays it,
> and `loadVideoDataset` waited for `canplay` *before* the
> `video.play()` a few lines below, so on that one engine each
> waited for the other. Chrome, Firefox and Safari preroll on
> append, which is why three engines were fine and one deadlocked,
> and why an ordering bug presented as a connection failure. Fixed
> by `waitForDecodableFrame`, which **nudges** — muted playback
> started and left running, since the caller plays the element
> immediately afterwards anyway — and short-circuits on
> `readyState >= 3` so a warm element is never played. Two things
> that reading did *not* settle, both open on the Linux box: the
> six-second hole at the head of `buffered` (the browser's
> intersection across source buffers, so a misaligned audio track
> is the first suspect), and **4096x2048**, since ABR served
> `2160x1080` and `isTypeSupported` answers for Baseline 3.0
> whatever the stream is — the case with no fallback, because
> `DATA_ENCODED_RENDITIONS` is a single rung by design. **The
> HUD then read the whole picture on Linux**, with the frame-gate
> fix in: `fps == raf` in all four states, so the gate is correct
> on a second engine rather than assumed fixed; and `draw` is ~0
> whenever no new video frame exists (idle — which still draws the
> *full* Earth decoration — or seeking) and large only when one
> advances, scaling with the **source** resolution (302 ms at
> 4096x2048, 57.5 ms at 2160x1080). So the expensive thing is the
> per-frame texture upload, not the ray-march. That also corrected
> what the `debugOverlay` row in `docs/SPA_MODULES.md` then said of
> `draw`: "a GPU-bound output reads under a
> millisecond" is **ANGLE-specific**, and on WebKitGTK the path is
> synchronous and the cost sits inside the call. And `glxinfo`
> caught what the app cannot: `D3D12 (Intel(R) UHD Graphics)` —
> §Risks' **iGPU hazard firing silently**, on a machine with a
> 4090, with the one in-app mitigation reading `Apple GPU` and
> naming nothing. Selecting the discrete card
> (`MESA_D3D12_DEFAULT_ADAPTER_NAME=NVIDIA`) works for `glxinfo`
> and **crashes this app** with a heap abort, so the 302 ms cannot
> be decomposed into adapter versus transport here. Three WSL
> configurations, none both stable and representative — X11 aborts
> on the second window, Wayland+iGPU runs on the wrong GPU with no
> second display, Wayland+discrete heap-corrupts. **WSL is done**;
> the remaining Linux questions need a VM with two virtual
> displays or the real box. All of it is in Appendix B.
> **Rung 15 has since landed** —
> [`docs/MULTI_MONITOR_OPERATIONS.md`](docs/MULTI_MONITOR_OPERATIONS.md),
> the operator runbook, which is where every finding above stops
> being an Appendix B addendum and becomes something the person
> provisioning a sphere will actually read. Its organising idea is
> that almost everything that went wrong on hardware was
> **invisible** — a correct-looking picture at a fraction of the
> provisioned capacity, a monitor silently at half its refresh
> rate, a transport bar of empty boxes — so it is mostly a list of
> things to *look at*, ordered so the §1 checks change what you
> conclude from everything after them. It is the one doc to update
> when a hardware pass finds something an operator would need; the
> plan's Appendix B remains the evidence log, and the two are not
> the same audience. The 60 Hz mode costs desktop
> resolution and **nothing on the sphere**: the framebuffer is the
> picker's, not the window's. The whole path runs through a **Dell
> dock over USB-C**, which is why Windows names Intel UHD as the
> display's adapter while the HUD reads a 4090 — the 4090 renders,
> the iGPU scans out, and a cross-adapter copy sits per-frame in the
> region `draw` cannot see. A dock is also a shared DisplayPort budget
> that renegotiates modes when another monitor appears, which is how a
> 4K panel lands at 30 Hz silently. Runbook item beside the
> GPU-selection check: an output monitor wants a direct cable from the
> discrete GPU, not a dock. The drag also found the fps field
> reading `0.0` for a correctly idling output, since a 1 Hz draw
> against a ~500 ms window leaves half the windows empty — the reading
> a black projector gives, now fixed by measuring between frames. Rung 12's kiosk flag has a narrower gap:
> it **compiles** — `desktop.yml` builds `src-tauri/` on macOS, Windows
> and Ubuntu on every PR, and CodeQL analyses the Rust — and its
> argument and environment *parsing* is unit-tested, but `apply_kiosk`'s
> calls into the window API have never run. So `--kiosk` is untested end
> to end, which is a launch to try rather than code to re-read.
>
> Two things bind on work you might do first. The window and webview
> grants the manager needs **are** now in `default.json`, and
> `output.json` scopes the `output-*` windows — read §6 before adding
> any window or webview permission, since the ACL is checked against the
> *calling* window, not the target, which is why the manager's grants
> live in `default.json` rather than with the outputs they act on. And
> §3 delegates playback sync to `computeSiblingSyncCorrection` and the
> sibling constants in `src/utils/time.ts` rather than restating them,
> so changing those changes the plan.

### Rust module map

| File | Responsibility |
|---|---|
| `src-tauri/src/main.rs` | Entry point — plugin registration, Tauri state setup |
| `src-tauri/src/tile_cache.rs` | SHA-256 flat-file cache for GIBS map tiles |
| `src-tauri/src/keychain.rs` | OS keychain read/write for LLM API key |
| `src-tauri/src/download_manager.rs` | Dataset download with progress events, cancellation, JSON index |
| `src-tauri/src/download_commands.rs` | Tauri commands exposing download operations to the frontend |
| `src-tauri/src/lib.rs` | Shared app entry (`run()`) for desktop **and** mobile — module wiring, plugin/builder setup, `native_panic` hook; `main.rs` calls it on desktop, the `mobile_entry_point` macro on iOS/Android. Also the **kiosk launch** flag (`docs/MULTI_MONITOR_PLAN.md` §3.6, rung 12b): `--kiosk` or `TERRAVIZ_KIOSK=1` applies fullscreen + decorationless to the main window in `setup()`. Two paths because they serve different launchers — a `.desktop` autostart entry or systemd unit sets an environment variable naturally, a wrapper script passes a flag — and neither can drive a runtime keystroke, which is why this is read at startup rather than left to F11. **A set variable is not a true one:** `TERRAVIZ_KIOSK=0` and an empty value both mean off, because a deployment templating one unit file across several machines sets it explicitly to disable kiosk, and a presence test would hand those a decorationless fullscreen window; the value is matched against an allowlist. `kiosk_requested` takes its inputs rather than reading the process, so the rules are unit-tested without spawning a binary. Decorations are dropped only *after* fullscreen succeeds — the same ordering rule `windowChrome.ts` follows, since the reverse leaves an undecorated windowed app the operator cannot move or close — and every failure is logged and swallowed, because an unattended installation that refuses to boot is worse than one with a title bar. All of it `#[cfg(desktop)]`-gated: this file compiles into the iOS/Android cdylib too, where argv flags mean nothing. Also `quit_app`, the command behind `windowChrome`'s Ctrl+Q: a command rather than `tauri-plugin-process` because that plugin would be pulled in for this one call, and rather than a menu accelerator because a window with no menu bar — which is what kiosk mode is — does not reliably fire one. It is **not** `close()` on the control window: Tauri exits when the *last* window closes, so with outputs up that would leave the app running with its operator surface gone. Who may call it is **not** settled by the capability split, which is a correction of what this row used to say: Tauri's ACL gates *plugin* commands, and app-defined ones only when the app ships its own permission manifest — this one ships none, so `output.json`'s missing `core:default` withholds nothing here and an output can reach `quit_app`, the keychain and the download commands today. Pre-existing, and narrowing it (a permission manifest plus an explicit grant per command) is an open item in `docs/MULTI_MONITOR_PLAN.md` §6. Also `close_self`, which **depends** on that same property: it destroys the calling window and takes no label, so an output can only ever close itself, and it exists so `core:window:allow-destroy` — which is scoped to the caller, not the target — can stay out of `output.json`. `acl_tests` puts both through the real capability files |

### Key configuration files

| File | Purpose |
|---|---|
| `src-tauri/tauri.conf.json` | Window config, updater (pubkey + endpoint), asset protocol scope, bundle targets |
| `src-tauri/capabilities/default.json` | Permission policies for the main window, which is also the multi-output manager — HTTP allowlist (localhost, Ollama/LM Studio/llama.cpp ports, HTTPS), updater, window controls, and the webview/window grants that let it spawn, place, reveal and tear down `output-*` windows |
| `src-tauri/capabilities/output.json` | Narrow capability scoped to the `output-*` window glob — IPC listen/emit, the window getters and setters an output drives **on itself**, and HTTPS fetch with localhost explicitly denied. `allow-destroy` is deliberately **absent**, and arriving there took two tries. Tauri's `onCloseRequested` completes the close from JS by calling `destroy()` on the window itself when the handler does not `preventDefault()`, and that call is ACL-checked against the *output* — so granting `close` alone made every output unclosable (the manager's Remove, the operator's Alt+F4, everything), because the denial happens inside Tauri's own listener callback where nothing in this repo can see it, while `handle.close()` resolves normally on the manager side and `discard()` goes on to drop the record. Row gone, window alive, task manager the only way out; found on hardware. Granting `destroy` fixed that and gave away more than it fixed: neither `close` nor `destroy` is scoped to the *calling* window, so a compromised output could tear down the control window or a sibling — and `destroy` skips that sibling's own `onCloseRequested`, which is exactly what makes `classifyDeparture` read the departure as a **crash**, three of which blocklist a working monitor for the session. The output now `preventDefault()`s and invokes `close_self`, which takes no label because Tauri supplies the calling window and can therefore only ever destroy itself (`lib.rs`). That works because of something this row used to claim the opposite of: **withholding `core:default` does not stop an output invoking app commands**. Tauri gates *plugin* commands, and app-defined ones only when the app ships its own permission manifest — this one ships none (bare `build.rs`, no `src-tauri/permissions/`), so `quit_app`, the keychain and the download commands are reachable from an output today. That is pre-existing, is what `close_self` rests on, and narrowing it is an open item in `docs/MULTI_MONITOR_PLAN.md` §6. Both halves are pinned by `acl_tests` in `lib.rs`, which puts a real `InvokeRequest` through the real capability files. It is defence in depth against a compromised output, **not** a restraint on the manager: Tauri checks window commands against the *calling* window, so putting the manager's grants here instead would deny every manager-initiated operation on an output |
| `src-tauri/Cargo.toml` | Rust dependencies — tauri, reqwest, keyring, tauri-plugin-http, tauri-plugin-updater |

### Tauri patterns used in the frontend

All Tauri imports are **lazy-loaded** behind `IS_TAURI` checks so the web build is never affected:

```typescript
// Pattern used in llmProvider.ts, downloadService.ts, datasetLoader.ts, etc.
const tauriFetchReady: Promise<typeof fetch | null> = IS_TAURI
  ? import('@tauri-apps/plugin-http').then(m => m.fetch).catch(() => null)
  : Promise.resolve(null)
```

- `@tauri-apps/api/core` — `invoke()` for IPC commands, `convertFileSrc()` for local file URLs
- `@tauri-apps/api/event` — `listen()` for download progress/complete/error events
- `@tauri-apps/plugin-http` — CORS-free `fetch()` for LLM requests and image resolution probes
- `@tauri-apps/plugin-updater` — auto-update check on launch

### Offline dataset downloads

- Downloads are managed by `download_manager.rs` with files stored under `{app_data}/datasets/{dataset_id}/`
- A JSON index (`index.json`) tracks all downloaded datasets
- `downloadService.ts` resolves assets: videos via Vimeo proxy (highest quality MP4), images via HEAD probes (4096 → 2048 → original)
- `datasetLoader.ts` checks for local cache first via `getDownload()` / `getDownloadPath()` before hitting the network
- Local files are served to the webview via `convertFileSrc()` → `http://asset.localhost/` URLs
- The asset protocol scope is restricted to `$APPDATA/**` and `$APPLOCALDATA/**`

### HTTP plugin allowed origins

The Tauri HTTP plugin capability (`capabilities/default.json`) restricts outbound HTTP:
- `http://localhost:*` and `http://127.0.0.1:*` — any port on loopback
- `http://*:11434` (Ollama), `http://*:1234` (LM Studio), `http://*:8080` (llama.cpp/vLLM)
- `https://*` — any HTTPS endpoint (OpenAI, video proxy, NOAA, NASA GIBS, etc.)

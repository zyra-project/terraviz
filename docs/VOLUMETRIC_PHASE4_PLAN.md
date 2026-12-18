# Volumetric Phase 4: from a fixture to a published volume

**Status: draft for review; open question 1 decided; 4a built** (the
wire contract, §As built (4a)); the rest is not built. It
puts the work that
[`VOLUMETRIC_DATA_PLAN.md`](VOLUMETRIC_DATA_PLAN.md) assigns to
Phase 4 into an order of sub-phases, each one a PR or a short run of
them, with its own gate. Today a volume draws only over the dev
server's synthetic `?volumeFixture`. At the end of this plan a node
publishes an HRRR smoke volume that a visitor can open from the
catalog, and every reader that does not understand a volume still
shows a correct 2D field.

**Last reviewed:** 2026-12-18 (4a built; first drafted 2026-12-13
from the main plan's Phase 4 row, §The wire, Part 2, Part 6's "Not
yet" list and Part 7, and the iPhone 16 Pro Max device run).
**Revisit when:** the Quest 3 or desktop Chrome device run reports;
[`DATA_ENCODED_RESOLUTION_PLAN.md`](DATA_ENCODED_RESOLUTION_PLAN.md)
Phase 1 (HEVC delivery) starts or lands; the zyra command's home or
interface is settled upstream; a first source other than HRRR is
chosen; any open question below is decided.

This document adds no design. Where the main plan already settles
something (the wire's shape, the packing, the transport, the checks a
serializer makes), this one points at it rather than restating it,
and the main plan stays the source of truth. What this one adds is
order, scope per step, gates, and three questions the order raises.

---

## Where things stand

| Piece | State | Where |
|---|---|---|
| Layout type, parser, header decode, level lookup | Built (Phase 1) | `src/types/volume-layout.ts` |
| March, its TS mirror, GLSL, parity harness | Built (2a) | `src/services/volumeRaymarch.ts`, `volumePass.ts` |
| Array-texture assembly, `F = 1` and `F > 1` | Built (2b) | `src/services/volumeAtlas.ts` |
| Pass on the globe, controls, chip, tilt, terrain lift, readout | Built (2c–2f) | `volumePass.ts`, `volumeControlsUI.ts`, `volumeView.ts` |
| Offline atlas production (HRRR, heights, packing, encode) | A spike script, not a pipeline | `scripts/volume-spike/` |
| Wire field, migration, serializer, schema, protocol doc | Built (4a) | `src/types/volume-wire.ts`, migration 0063, `dataset-serializer.ts`, `docs/protocol/VOLUME.md` |
| Publish path for an atlas asset | Not built | — |
| zyra command | Not built; lives upstream | NOAA-GSL/zyra |
| HEVC 8192×4096 delivery | Not built | `DATA_ENCODED_RESOLUTION_PLAN.md` Phase 1 |
| Device timing | Done: iPhone, Quest 3 (2D window and stereo), desktop Chrome | `VOLUMETRIC_DATA_PLAN.md` §Phase 0 results |

What the iPhone changed: an 8K frame costs 100–155 ms to upload on
that phone, so an 8K volume presents 5–7 frames a second there,
against 16–20 at 4K. The march itself fits. That bears on the first
open question below.

## The sub-phases

| Sub-phase | What | Depends on | Reviewers |
|---|---|---|---|
| **4a — contract** | The `volume` wire object, migration, serializer, schemas, `wireToDataset`, protocol doc, plugin regeneration | Nothing | TerraViz Federation Reviewer; Code Reviewer, migration first; API Platform Engineer |
| **4b — publish path** | Publisher API fields and publish-time checks, the atlas asset and its manifest, the transcode step | 4a | Application Security Engineer and Code Reviewer (`publish/**` is high-scrutiny); API Platform Engineer; Video Streaming Engineer |
| **4c — producer** | The zyra command (planner, heights, packer, companion), a workflow template, the dispatch CLI carrying two outputs | 4a for the sidecar's final shape; upstream review for the command | Zyra Workflow Author, then Code Reviewer |
| **4d — client from the wire** | Load a volume from a catalog row, not a fixture; the three leftovers from the 2d reviews; Part 7's surfaces show the companion | 4a | Web GIS Developer; Code Reviewer; AI-Generated Code Security Auditor (Orbit context) |
| **4e — the readout's owed list** | Part 6's "Not yet" items | Nothing: client only, can start now | Section 508 Accessibility Specialist; Science Communicator; Scientific Visualization Reviewer |
| **4f — first dataset** | HRRR smoke over CONUS on the node, behind a review of its text | All of the above; the remaining device runs | Scientific Visualization Reviewer; Meteorologist and Communications Clearance Officer for its description |

**Order.** 4a first, because every other step reads its shape, and it
publishes nothing. 4e can start today in parallel, since it touches
only the client. 4c can start upstream as soon as 4a's sidecar shape
is merged. 4b and 4d follow 4a and can run side by side. 4f waits for
all of them.

### 4a — contract

Everything listed under the main plan's "What Phase 4 owes the
contract" (§The wire), in one PR or a short run of them:

- **Migration** in the 0042 style: a volume asset reference and the
  layout JSON on `datasets`. CI applies migrations to the remote D1 on
  every push to `main`, so this goes first in review.
- **Serializer.** Emit `volume` only when the layout, its `ColorScale`
  and its asset all parse; the row's `boundingBox` equals the layout's;
  and `playbackFps × framesPerStep` divides 30. Never throw. Omit absent
  optional fields rather than writing `null`. Make the link absolute.
- **The codec, on the wire.** The `volume` object declares the atlas's
  codec, so a reader decides from the catalog row alone whether to
  fall back to the companion, without fetching the manifest.
- **Schema.** Regenerate the three schemas. The discriminators cross
  as strings, and `version` as a number (decided 3 December 2026). Add
  a CHANGELOG entry, move the snapshot key, and add a feed conformance
  fixture with a volume row.
- **`wireToDataset`.** Copy `volume` inbound, accept it only against
  the wire's own box and timing rule, and run its `ColorScale` through
  `toDisplayUnits`. `webDataset.ts` keeps ignoring it.
- **Protocol doc.** The written semantics the schema cannot express:
  units, the coded-tile mapping, orientation, interleave, header bits,
  `extinction`.
- **The WordPress plugin** regenerates `src/Contract/*`, and its cards
  ignore `volume`.
- **CLAUDE.md**: the Federation Reviewer row names
  `src/types/volume-layout.ts`.

**Gate:** the Federation Reviewer classes the change additive, and an
old reader shown a volume row (the conformance fixture) shows the
companion and nothing else.

#### As built (4a)

Built as listed, with these departures and additions, each recorded
where a later sub-phase will read it:

- **The link is the atlas's own absolute URL, not a manifest route.**
  The main plan's "make the link absolute like `dataLink`" rested on a
  slip: `dataLink` is a *path* (`/api/v1/datasets/{id}/manifest`) that
  a reader resolves against the node, and its docstring's "absolute"
  was wrong too (corrected in the serializer). `volume.atlasLink` is
  resolved straight from `volume_ref` (`r2:` through the strict asset
  resolver the feed and catalog already pass, `url:` as written), held
  to http(s) by the same check as every other link, and then to the
  reader's own `isAtlasLink` (a host, a path ending `.m3u8`, 2,048
  characters, nothing a page could not quote), so the two sides cannot
  disagree about a link. The atlas is an HLS master only, not an MP4,
  so a reader knows its container from the record. A manifest route
  earns its keep by choosing among variants, and the atlas has exactly
  one, so 4a adds no route. **For 4b:** the URL is fixed when
  the catalog is serialized and lives as long as the KV snapshot. That
  is right for the public R2 URLs used today; an atlas behind a signed
  or expiring URL would need a route like `dataLink`'s instead.
- **The codec is an RFC 6381 string** (`avc1.640033`), the form HLS
  `CODECS` and `isTypeSupported` take, open on the wire like the kinds.
  The serializer checks its form only; the reader also needs a family
  it knows (H.264 or HEVC). So a new family is additive.
- **The snapshot key does not move.** The plan said move it, by the
  rule for a serializer change, but `snapshot.ts` states the rule as a
  change to what existing rows serialize to, and here none changes:
  every existing row reads the four new columns as NULL. No row carries
  a volume until a publisher writes one, and that write invalidates the
  snapshot. Recorded in the CHANGELOG entry.
- **The row's rules include the companion and the celestial body.**
  The record must be a data-encoded video (`video/*` with
  `renderEncoding` as served, so only when its own scale parsed), since
  the volume's timesteps are its frames and an old reader must be left
  with a correct 2D field. `volume-layout.ts` already said a reader
  refuses a volume on a body other than Earth; the serializer now
  withholds one too. The companion, box, body and timing rules are one
  function, `volumeRowProblem`, which 4b's publish check is to call,
  so nothing a node accepts is withheld on read. The timing rule's
  tolerance is absolute (10⁻⁶), since a relative one let every
  absurdly small rate through.
- **The `value`-scale rule moved to the record.** `volumeScaleProblem`
  now lives in `volume-wire.ts` (the march re-exports it), and the
  serializer withholds, and the reader refuses, a `value` volume whose
  scale does not rise from 0, rather than the pass discovering it at
  draw time.
- **Four columns**, `volume_ref`, `volume_codec`, `volume_layout` and
  `volume_color_scale`, all nullable, none indexed. The plan named two;
  the codec and the volume's own scale are the other two, each read and
  checked on its own as 0042's are.
- **The schema requires nothing inside `volume`.** The wire types
  (`WireVolume`, `WireVolumeLayout`) type every member and make every
  one optional, down to the last nested one, so a malformed volume or
  a later layout of another shape leaves the record valid and only the
  parser drops it; `colorScale` keeps the record's own `ColorScale`
  shape. This extends the 3 December decision from the kinds to the
  shape, at the reviewers' prompting, and was put to the maintainer
  on 18 December 2026 (`VOLUME.md` §Version). The first draft required
  every non-optional member, which would have made any later change of
  shape a `schemaVersion` bump and a malformed volume a rejected
  catalog.
- **Pins.** The serializer test withholds the volume on each of
  twenty-five faults and serves the companion unchanged every time,
  and on four companions that are not a data-encoded video; the
  feed conformance test validates a volume row against the v1 feed
  schema and against one with no `volume` at all, and a later layout
  of another shape, a half-written volume and an empty one against v1; the exhibit test pins
  `volume` after `createdAt` and before `dataNotice`; the output page's
  test shows a volume row builds the same dataset as its companion.
- **Left for 4b, as planned:** the 16 KB caps on the layout and the
  volume's scale at write time, a cap on `volume_ref`'s length, the
  `value` scale and units checks at publish, the required surface
  tile, and the asset itself, served with CORS headers. Two things the
  review found for 4b to keep in view: `datasets` is now 83 columns,
  and D1 allows 100 per table and per result, with the widest read
  today (the feed's, 88) close to it and better-sqlite3 in CI allowing
  2,000, so a migration that crosses it fails only on the remote D1;
  and the feed pages by row count alone, so 250 volume rows at both
  caps would pass the subscriber's 4 MiB page limit, where realistic
  ones add about 1 MB a page.
- **For 4d:** `loadFrameFromChat` now clears the parent's `volume` on
  a single frame, as it clears `frames`.
- **Considered and kept:** an unknown `heightSource` still refuses the
  volume (`VOLUME.md` says why); `http:` atlas links are still taken,
  as they are for every other link, since a local node serves over
  http; and the layout's member names (`frame` as a size and as an
  index, `box` beside the record's `boundingBox`) stay as Phase 1
  published them in this repo, since 4c's producer reads them.

### 4b — publish path

- **Publisher API.** `datasets` create and update accept the layout
  and the atlas asset. The publish-time checks from the main plan,
  each a refusal with a message the portal shows:
  - a volume without a surface tile is refused (open question 15);
  - the layout is capped at 16 KB at write time;
  - a `value` volume whose scale does not start at 0, or whose units
    are mass per mass, is refused;
  - the box and the timing rule are checked as the serializer checks
    them, so nothing publishable is withheld on read.
- **The atlas asset.** One rendition at exactly `frame`, never an ABR
  ladder, since a different rung moves every tile. Its codec matches
  the one the row's `volume` object declares (4a). The companion and
  the atlas share `startTime`,
  `period` and duration.
- **Transcode.** The existing data-encoded path (single rung,
  `flags=neighbor`, full-range tags), with the main plan's three
  additions: frame size, an input rate of `playback_fps × F`, and
  keyframes on frame 0 of each timestep when `F > 1`. **CRF 12**
  (decided). The first dataset is 4096×2048 H.264 (decided, open
  question 1), which needs nothing new; 8K waits on HEVC delivery.
- **Portal.** The dataset form shows a volume's plan (frame, slots,
  `F`, texel size) the way it already previews a sidecar, and the
  readiness checklist names the volume's own checks.

**Gate:** a publish of the Phase 0 spike's atlas through the real API
on a preview deploy, read back through the catalog, draws the same
volume the fixture path draws, and each refusal above has a test.

### 4c — producer

The main plan's Part 2: a zyra command (`visualize volume-atlas`, name
to taste) that fetches HRRR's native levels by byte range, gives every
level a geometric height from HRRR's own `HGT`, interpolates onto the
target heights above ground, normalises against a fixed range,
regrids, packs with 8 px gutters, writes the surface tile, and emits
the sidecar and the 2D column-integral companion. Same four parity
surfaces and round-trip test as the luma writer: MAE within one code,
per level.

Two things on this side of the repo boundary:

- **The command on the allowlist** in
  `src/types/zyra-workflow-constants.ts`, whose `visualize` stage
  admits only `heatmap`, `contour`, `animate` and `compose-video`
  today. `validatePipeline` rejects anything else, at save and again
  at dispatch, so this lands with the image bump.
- **A workflow template** in `src/ui/publisher/workflow-templates.ts`
  and a pinned image digest in `zyra-run.yml` once the command ships
  in an image.
- **`cli/zyra-publish-from-dispatch.ts`** carries two outputs (atlas
  and companion) through upload, and a volume sidecar through the
  metadata step.

The spike's `atlas.py` and `hrrr.py` are the reference for behaviour
and for the round-trip numbers. They are not the pipeline: they skip
the planner's refusals, and the spike caches by hand.

**Gate:** one dispatched run publishes a volume and its companion to
a preview node, the per-level round-trip error matches Phase 0's, and
the run's wall time and bytes fetched are recorded for open
question 3.

### 4d — client from the wire

- **Load path.** A dataset whose `volume` parses loads the atlas and
  the companion through the same path the fixture takes, minus the
  fixture. The companion draws while the atlas is still assembling,
  and stays if the device misses the step budget at the lowest tier
  (Part 7).
- **The 2d reviews' three leftovers:**
  - Orbit's view context names the volume's exaggeration and span,
    since a canvas-only capture has no chip;
  - framing on load is skipped when a tour or a deep link sets the
    camera, which it would otherwise cancel;
  - the chip is withheld or marked when the pass could not draw (the
    module failed, `OUT_OF_MEMORY`, a lost context). Today it discloses
    a volume that is not there.
- **Part 7.** Multi-monitor outputs, the web output page and the
  publisher thumbnail show the companion. Each has a test.

**Gate:** a volume row from the conformance fixture loads in the app
with no dev flag, and every surface in Part 7 shows its companion.

### 4e — the readout's owed list

Part 6's "Not yet", all client-side, so none of it waits on the wire:

- a keyboard way to read a volume (read the canvas centre after a
  keyboard move, announced once);
- a readback that does not stall playback (a pixel buffer and a fence,
  or once per animation frame), measured on a native atlas;
- the strip's room at 600–757 px, and its physical `left` in RTL;
- what Orbit is told, under a label that is not "Globe center";
- saturation and the transparent band in words, in the 2D readout too;
- the held near-surface level;
- the chip's hedge for standard-atmosphere heights;
- where a reading's dependence on the drawing is said.

**Gate:** the 508 specialist finds no blocking item, and the
Scientific Visualization Reviewer accepts the wording.

### 4f — first dataset

HRRR smoke over CONUS, on the node, opened from the catalog. Before it
goes live:

- the Quest 3 and desktop Chrome runs are in, and their budgets set
  the step tiers;
- its description goes past the Meteorologist and the Communications
  Clearance Officer, since on a NOAA node it speaks for the agency;
- the Scientific Visualization Reviewer looks at it on a real device,
  not SwiftShader.

**Gate:** the maintainer's go.

## Non-goals

- **The native-grid projection** (packing in Lambert conformal). A
  later option in the main plan, not v1.
- **Pressure tiles in the first dataset.** At 4096×2048, 15 levels and
  the surface tile fill 16 slots exactly, and pressure's two more make
  `F = 2`. The readout already labels pressure approximate (decided).
  Pressure can follow without a wire change.
- **VR.** Phase 3. A published volume shows the companion in VR until
  then.
- **RRFS.** It replaces HRRR once its 3D smoke can be fetched from CI
  (decided). Nothing here blocks it.
- **Analysis.** Phase 5.

## Open questions

1. **Ship the first dataset at 4096×2048 H.264, or wait for HEVC 8K?**
   The main plan's decision is that the first dataset takes
   near-native (2048×1024 tiles, about 3.5 km), which is only reachable
   in HEVC at 8192×4096, and HEVC delivery
   (`DATA_ENCODED_RESOLUTION_PLAN.md` Phase 1) is not built. At
   4096×2048 the same 16 slots hold 1024×512 tiles, about 6.5 × 7.2 km,
   through the H.264 path that ships today, and the iPhone presents it
   at 16–20 frames a second against 5–7 at 8K. **Decided 14 December
   2026 by the maintainer: 4K first, 8K later.** The first dataset
   ships at 4096×2048 H.264; the planner chooses 8K per dataset once
   HEVC delivery lands. Recorded under the main plan's §Decisions
   taken.
2. **Where the packer lives while the zyra command is pending.** The
   main plan puts it in zyra, which is upstream and on its own review
   clock. A stopgap in this repo (a CLI step in `zyra-run.yml` after
   `zyra run`) would let 4b and 4d be proven end to end sooner, at the
   cost of a second implementation to retire. **Recommended:** no
   stopgap. Prove 4b and 4d with the spike's atlas uploaded by hand on
   a preview deploy, and wait for zyra for the scheduled pipeline.
3. **Cadence and window.** HRRR runs hourly. Fetching 18 forecast hours
   is about 2.6 GB a run at ~146 MB an hour (main plan, Part 2), before
   encoding. **Recommended:** start every six hours (00, 06, 12, 18z),
   18 forecast hours each, and revisit with 4c's measured wall time.

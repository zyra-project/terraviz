# Volumetric Phase 4: from a fixture to a published volume

**Status: draft for review; open question 1 decided; 4a built** (the
wire contract, §As built (4a)); **4b built** (the publisher API's
volume fields and checks, §As built (4b-1), the atlas upload and
transcode, §As built (4b-2), and the portal's volume step, §As built
(4b-3)); **4c built** (the zyra command, released in zyra v0.1.57,
and the runner, §As built (4c)); **4d built**
(the client's load path and its surfaces, §As built (4d-1) and
(4d-2)); **4e-1 and 4e-2 built** (the readout's keyboard reading and
wording, §As built (4e-1) and (4e-2)); **4f started** (the image pin,
the allowlist and the HRRR workflow template, §As built (4f-1), and
the companion's no-data band and the plain ground under a revealed
volume, §As built (4f-2), and a playing volume on an iPhone, §As built
(4f-3)); the rest is not built.
It
puts the work that
[`VOLUMETRIC_DATA_PLAN.md`](VOLUMETRIC_DATA_PLAN.md) assigns to
Phase 4 into an order of sub-phases, each one a PR or a short run of
them, with its own gate. A catalog row with a `volume` now draws one
(4d-1), but no node publishes one yet. At the end of this plan a node
publishes an HRRR smoke volume that a visitor can open from the
catalog, and every reader that does not understand a volume still
shows a correct 2D field.

**Last reviewed:** 2026-12-21 (4a, 4b, 4c and 4d built, the zyra command released in
v0.1.57 and pinned, 4f started; first drafted 2026-12-13
from the main plan's Phase 4 row, §The wire, Part 2, Part 6's "Not
yet" list and Part 7, and the iPhone 16 Pro Max device run).
**Revisit when:** the Quest 3 or desktop Chrome device run reports;
[`DATA_ENCODED_RESOLUTION_PLAN.md`](DATA_ENCODED_RESOLUTION_PLAN.md)
Phase 1 (HEVC delivery) starts or lands; the zyra command's interface
changes upstream (it shipped in v0.1.57); a first source other than
HRRR is chosen; any open question below is decided.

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
| Offline atlas production (HRRR, heights, packing, encode) | The spike script, kept as the reference for 4c's command | `scripts/volume-spike/` |
| Wire field, migration, serializer, schema, protocol doc | Built (4a) | `src/types/volume-wire.ts`, migration 0063, `dataset-serializer.ts`, `docs/protocol/VOLUME.md` |
| Publisher API fields and publish-time checks | Built (4b-1) | `validators.ts`, `volume-publish.ts`, `dataset-mutations.ts` |
| Atlas upload and transcode | Built (4b-2) | `src/types/volume-atlas.ts`, `_lib/volume-atlas.ts`, `cli/transcode-from-dispatch.ts` (`--target=volume`) |
| Portal volume plan and checklist | Built (4b-3) | `src/ui/publisher/components/volume-section.ts`, the publisher GET's `volume_url`, `volume_errors` and `volume_warnings` |
| Client: a catalog volume loaded, drawn and fallen back from | Built (4d-1) | `src/services/volumeStream.ts`, `main.ts` (`armDatasetVolume`), `MapRenderer.volumeState` |
| zyra command | Built (4c), released in zyra v0.1.57 and pinned by digest (4f-1) | NOAA-GSL/zyra, `zyra visualize volume-atlas`; `.github/workflows/zyra-run.yml` |
| Dispatch runner carrying a volume | Built (4c) | `cli/zyra-publish-from-dispatch.ts`, `cli/lib/zyra-volume.ts` |
| HRRR smoke workflow template and the command on the allowlist | Built (4f-1); companion's no-data band (4f-2, zyra v0.1.58) | `src/ui/publisher/workflow-templates.ts` (`hrrr-smoke-volume`), `src/types/zyra-workflow-constants.ts` |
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
  shape, at the reviewers' prompting, and the maintainer chose it on
  18 December 2026 (`VOLUME.md` §Version). The first draft required
  every non-optional member, which would have made any later change of
  shape a `schemaVersion` bump and a malformed volume a rejected
  catalog.
- **Pins.** The serializer test withholds the volume on each of
  twenty-six faults and serves the companion unchanged every time,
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

4b is three PRs, in this order, since each later one reads the one
before: **4b-1** the publisher API's fields and checks, which the
other two write through; **4b-2** the atlas asset (upload and the
transcode's three additions); **4b-3** the portal's volume plan and
checklist. The gate is 4b's as a whole: 4b-1 alone is enough to
publish a hand-uploaded atlas with `url:` or `r2:` and read it back,
which is how the gate's preview deploy can start before 4b-2 lands.

#### As built (4b-1)

The publisher API takes the four columns 4a added, as JSON strings
the way `color_scale` is sent, and refuses at write and at publish
what the serializer would withhold on read. Departures and additions:

- **Two stages, not one.** Each field is checked on its own at every
  write, drafts included (`validateVolumeFields`): its type, its cap
  (the layout and the volume's scale at 16,384 characters as written,
  the layout again as it will be served, and `volume_ref` at 1,024
  characters, well inside the 2,048 a reader's `isAtlasLink` takes),
  and that it parses. The four *together* are checked against the row
  only when it goes live: at publish, and on an edit to a published,
  unretracted dataset that **changes** a volume column or a field the
  rules read (the box, `playback_fps`, the body, the format, the
  encoding and the companion's scale). A draft is a place to build a
  volume a field at a time, so a half-written one is not refused there;
  at publish each missing column is `required`. On a live dataset a new
  box and the layout packed over it go in one request.
- **Changing, not naming.** The portal re-sends `format` and
  `playback_fps` on every save, so a check keyed on the fields a body
  names would refuse a title edit whenever the stored volume had
  stopped passing (an R2 origin unbound since, a rule tightened since),
  with errors on fields the form has no input for. The check runs only
  when a value moves (`volumeRuleChanged`), as `validateAssetRef` keeps
  a stricter rule from blocking unrelated edits.
- **The publish check is the serializer's own.** The serializer's
  inspection is exported as `inspectVolume`, which says *why* it
  would withhold a volume, and `volumePublishErrors` turns each reason
  into an error on the field to fix (`scale_not_from_zero`,
  `unresolved`, `volume_companion` on `format` or `render_encoding`,
  `volume_box`, `volume_body`, `volume_timing`), and an `r2:` atlas
  the node cannot place at all into `unconfigured`, the node's to fix
  rather than the publisher's. A test runs seven accepted variants
  through both, so the property is pinned in the accepted direction
  for those; each refusal has its own test.
- **Guarded on what was judged, both ways.** A write naming a rule
  field holds every column the rules read (and, for an edit, the row's
  publication) when the row or the write has a volume, and that the
  four are still empty when neither does. The second guard is the one
  review found missing: a draft's edit is not checked, so without it a
  volume written between a publish's read and its write went live
  unchecked, and one written between a live edit's read and its write
  was left beside a box or rate it was never checked against. Either
  now answers 409 `concurrent_update` on `volume`, asked before the
  metadata guard's own 409, which shares the box and the format. A
  publish's guard leaves out the publication, which it sets itself.
  The volume guard drops the columns the metadata guard already holds,
  since D1 takes at most 100 binds a statement and a full form save of
  a live volume came to 93; a test holds every statement of one to 100.
- **The mixing-ratio rule reads the units string.** A `value`
  volume's scale `units` is refused when it is per mass of air: a
  mass per mass (`µg kg-1`, `kg/kg`, `kg kg**-1`), another amount per
  mass (`mol kg-1`, a bare `kg-1`), an amount per amount
  (`mol mol-1`), or a parts-per notation (`ppb`, `ppmv`)
  (`isMixingRatioUnit`, `volumeUnitsProblem` in `volume-wire.ts`). A
  spelling it cannot read in full (`# kg-1`) passes rather than being
  refused on a guess. Absent units are refused on their own
  (`volumeUnitsMissing`, `volume_color_scale.units` / `required`; the
  maintainer's decision of 20 December 2026), since a rule that reads
  the units cannot refuse a mixing ratio nobody stated; a `palette`
  volume's units stay free, and a draft still saves without them. `ppt`, parts per thousand
  or per trillion, is refused either way, since both are per mass or
  amount of air. The rule is the publish API's only: a reader cannot
  convert the field, so refusing there would only hide a volume
  another node chose to serve. **For a science reviewer:** whether the
  per-mass rule should reach further (a number concentration per
  standard volume, say) is a call this build did not make.
- **Refusals the plan did not list.** A codec family the client does
  not decode (anything but H.264 and HEVC) is refused at write, though
  the serializer serves one on purpose for peers; a node should not
  accept a volume its own viewers could never draw. A layout member
  the parser would drop as malformed (`surfaceTile`, `pressure`,
  `nearSurface`, `defaultExaggeration`) is refused on its own path,
  since the volume would otherwise publish without what its producer
  sent. And a `url:` atlas with a user name or password is refused,
  though a reader takes one: it names one host and loads from another.
  `http:` stays allowed, as for every other ref.
- **The atlas ref is `r2:` or `url:` and names an `.m3u8`.** A
  `vimeo:` or `stream:` ref delivers an ABR ladder, and a different
  rung moves every tile.
- **A node without 0063 keeps working.** No volume column is named in
  SQL unless a body writes a value; a clear sent to such a node asks
  nothing of it, and a value answers 503 `migration_missing`, as a
  notice does without 0062. A test drops the four columns and runs
  create, a form save, a clear and publish against that schema.
- **The feed pages by size as well as count.** A page stops at
  `FEED_PAGE_MAX_BYTES` (3 MiB) of records, each weighed as its JSON
  (a tombstone or held row by its id), always carrying at least one
  row and setting `has_more` when it stops early. 250 rows at both
  16 KB caps now come out as several pages under the subscriber's
  4 MiB body limit instead of one page it refuses. A page shorter than
  the limit with `has_more` true was already legal (the protocol bounds
  a page by `limit` from above only, and a reader keeps asking while
  `has_more` is true), so no reader changes; `docs/protocol/README.md`
  now says so outright, and that a node may cut a page at any size. A
  full sync takes more pages, which the reference subscriber already
  carries across pulls.
- **CORS needs no change here.** The bucket's read rule
  (`scripts/lib/setup/r2-config.ts`, applied by `npm run setup`)
  already admits GET and HEAD with any request header and exposes
  `Content-Range` to the node's own site, `localhost` in dev and the
  Tauri webviews, which is what an `r2:` atlas needs, as its data-
  encoded companion already does. What it does not cover is the same
  as for every companion today: a `url:` atlas on another host serves
  its own headers (`VOLUME.md` §The atlas), and a peer's atlas is read
  under the peer's bucket rule, which admits the peer's origins, not
  a subscriber's. Federated playback of data-encoded video is a gap
  for both and is not 4b's to close.
- **For 4b-3:** the publisher GET returns the four columns as stored,
  like `color_scale`, but neither the atlas's resolved link nor whether
  the volume would pass. The portal's checklist needs the second, so
  4b-3 adds `volume_url` and `volume_errors` (the check's answer for
  the row) to that response, both additive.
- **Not in 4b-1:** the companion and the atlas sharing a duration (a
  check on the uploaded assets, so 4b-2's), the transcode, and the
  portal. `datasets` stays at 83 columns: 4b-1 adds none.
- **Found in review, not 4b's:** a contributor who may edit but not
  publish can edit a dataset they own after it is published, and the
  edit goes live at once; with a volume that now includes the atlas
  every 3D reader fetches. `r2:` refs are not held to the dataset's own
  prefix either, as `data_ref`'s are not. Both predate this work.
- **Pins.** `volume-publish.test.ts` refuses each malformed field on
  create and on update, each whole-volume fault at publish and on a
  live edit, and four races (a publish and an edit landing mid-check,
  a volume written under a publish or an edit of a row without one,
  and a form save racing a codec change); takes a form save of a live
  volume whose stored atlas no longer resolves; holds a full form save
  to 100 binds; and runs without 0063. `volume-wire.test.ts` pins the
  unit reader, including linear time on an unclosed parenthesis;
  `federation-feed.test.ts` pins the byte budget, including the weight
  of a tombstone's id, a cut between rows that share a time, and 250
  rows of about 36 KB cut under the subscriber's limit.

#### As built (4b-2)

A node now encodes an atlas itself: the producer uploads the PNG
frames, the transcode workflow encodes them with the three additions,
and the encode lands as the row's `volume_ref` and `volume_codec`. A
hand-encoded atlas given as `url:` or `r2:` through 4b-1's fields
still works, and is still the only route for an 8K one. Departures and
additions:

- **The atlas is an image sequence, PNG only.** It goes through the
  routes a companion's frames do (`POST .../asset` with
  `kind: 'volume'` and a `frames` list, then
  `.../asset/{upload_id}/complete`), not a new asset kind with its own
  routes, so the frame manifest, the digest checks and the dispatch
  are the ones already reviewed. PNG is required because it is
  lossless: a JPEG frame would arrive with its luma codes already moved
  by a first lossy pass. A single-file atlas upload (an MP4 the
  producer encoded) is not offered, since the node could not check its
  keyframes or its frame size before serving it; such an atlas is
  given by reference, as in 4b-1.
- **One plan, read by both sides.** `planAtlasEncode`
  (`src/types/volume-atlas.ts`) is what the API checks an atlas upload
  against when it is minted, when it completes and when its encode
  lands, and what the runner plans its encode from, so the two cannot
  disagree. It refuses, all at once: a layout not saved yet or that
  does not parse (`volume_layout`), a frame other than 4096×2048
  (`volume_layout.frame` / `not_transcoded`, since 8K waits on HEVC), a
  rate where `30 / (playback_fps × F)` is not whole (`volume_timing`, an
  unset rate meaning 30), a frame count that leaves part of a timestep
  (`volume_frame_count`), an atlas that would not last as long as its
  companion (`volume_duration`), and one longer than 36,000 output
  frames, 20 minutes at 30 fps (`volume_too_long`), which a runner's
  90 minutes would not encode and check. The layout must be saved
  before the atlas is uploaded, which the portal's order (4b-3) will
  follow.
- **The duration rule knows the companion only when this node made
  it.** The companion's length is the frame count of the image-sequence
  upload whose bundle is its `data_ref`, not the row's `frame_count`,
  which a later MP4 upload leaves holding the previous sequence's
  count; while a companion transcode is running, it is the incoming
  upload's, the companion the atlas will sit beside. A companion
  uploaded as an MP4 or given as a link has no length the node knows,
  and the rule is skipped. The atlas's write is guarded on the columns
  the count was read from (`data_ref`, `transcoding`,
  `active_transcode_upload_id`). Nor is the rule asked
  again when the companion is re-uploaded after the atlas: a companion
  that grows by a timestep leaves the atlas a timestep short until the
  atlas is uploaded again. The publish check does not ask it either.
  Both are 4b-3's to show (`volume_warnings`), and the producer (4c)
  uploads the two together.
- **The encode is the data path with the three additions.** One rung
  at the layout's frame (the nearest-neighbour scaler is then a no-op),
  CRF 12, an input rate of `30 / heldCopies` given to ffmpeg as that
  ratio rather than as `playback_fps × F` in decimal, which a float
  such as 0.1 × 3 would hand it as 0.30000000000000004, and when `F > 1`
  an IDR on every `30 / playback_fps`-th output frame
  (`-force_key_frames expr:eq(mod(n,K),0)` with `-forced-idr`), which
  counts output frames, held copies included, so it lands on frame 0
  of each timestep. The held copies are made **in the filter graph**
  (`fps=30` after the scaler), not by `-r 30` at the output: review
  found that ffmpeg 4.4, the runner's, held frame 0 for one copy fewer
  that way and came out one frame short, every later frame a copy
  early, while 6.1 did not. With the hold in the graph both versions
  give the same mapping, checked frame by frame on both. A GOP is a
  whole number of timesteps (`K × floor(180 / K)` frames, about six
  seconds), and a segment lasts one GOP, so a segment always starts
  on a timestep. The range stays **untagged**, not the full-range tags
  this section's first draft named: the data path dropped them when
  Firefox's video-to-WebGL path expanded tagged streams as limited
  range (`ffmpeg-hls.ts`), and the atlas follows the path it shares;
  `setparams` also clears the primaries and transfer a PNG's `gAMA`
  chunk would otherwise have 6.1 tag as BT.470M.
- **CRF 12, uncapped.** The first draft capped the rung at the 2D
  rung's rate scaled by pixels (25 Mbps at 4096×2048) and warned when
  the mean passed half. Review dropped the cap: a VBV cap that binds
  on a noise-like field moves codes, which is the one thing the atlas
  cannot have, and a warning after the fact did not stop it. The
  bundle is as large as CRF 12 makes it; the runner logs the mean
  rate. CRF 12 is Phase 0's choice for near-native 8K HEVC (5.9% of
  smoke texels more than a code off at `playback_fps` 3); for 4K H.264
  Phase 0 measured only CRF 18, so the decode check below logs the
  same measure and the first HRRR encode is to be read against it.
- **The runner checks what it cannot leave to ffmpeg.** Every frame's
  PNG header must be 8-bit grayscale at exactly the layout's frame,
  since a colour frame has its luma recomputed on the way into YUV and
  a different size is rescaled, moving every tile. After the encode,
  `ffprobe` lists its packets: their number must be the atlas frames
  times the held copies, so the atlas lasts as long as its companion,
  and when `F > 1` frame 0 of every timestep must be a keyframe. The
  runner's ffmpeg is 4.4 (ubuntu-22.04) and this was built against 6.1,
  so the check is of the output, not of a flag's documented behaviour.
  Then the runner **decodes the bundle back**: the first and last copy
  of every atlas frame, each compared with its PNG. A copy that reads
  as a neighbouring atlas frame (under half as far from it as from its
  own, the two frames at least a code apart on average, so a field that
  barely changed between timesteps, which the codec may merge as noise,
  is not failed for it), or whose mean error passes 2 codes, fails the
  run (exit 3); that is a check for a wrong frame or a broken encode,
  not a quality bar. Beside it the run
  logs Phase 0's measure, the share of smoke texels more than one code
  off, and warns when it passes Phase 0's 1 in 17. A settings fetch
  that fails exits 8, apart from a plan the dataset refuses (7). The
  runner writes the master playlist itself: ffmpeg's HLS muxer lists
  a rendition in the master only when it knows a bit rate for it, from
  a rate cap or an audio stream, and the atlas has neither, so on 4.4
  and 6.1 alike ffmpeg's master names no rendition at all. The
  runner's gives the one rung its planned size, the peak segment bit
  rate measured from the files as RFC 8216bis defines it (the highest
  rate over runs of segments lasting half to one and a half target
  durations, so a short last segment is judged with the one before
  it), and the codec read from the stream's own sequence parameter set
  at the start of the first segment, which is the codec reported.
- **The server writes the ref, and the runner reports its plan.**
  `volume_ref` is `r2:videos/{id}/{upload}/master.m3u8`, built from the
  route's ids, never taken from the caller, as `data_ref` is. The
  runner sends the codec (H.264 only, since that is all it encodes)
  and the frame size, `F` and rate it encoded at; when the row's layout
  or rate changed during the run the encode is refused
  (`volume_encode_stale`) rather than landing an atlas planned for
  another volume. The server then **reads the bundle's master
  playlist from R2** and writes the codec it names: it must list one
  rendition, at the planned size, naming one H.264 codec, the one the
  runner reported (`volume_bundle_missing`, `volume_bundle_mismatch`,
  `volume_codec_mismatch`). A refusal with a list of `errors` also
  carries a top-level `error` (`volume_rejected`) and `message`, so
  the runner's log names it.
- **No lock: the newest-minted dispatched upload wins.** The
  companion's `transcoding` lock stamps and blanks `data_ref`, which an
  atlas never touches, so the atlas takes no lock and an atlas and its
  companion can be uploaded and encoded side by side. `/complete`
  **claims** an atlas upload (`pending` to `completed`) before it
  dispatches, so two calls racing on one upload dispatch one runner and
  the loser is answered as a retry; a failed dispatch, or anything that
  throws before it, puts the claim back. An encode lands only while no
  atlas upload of the dataset minted after it (by id) has been claimed
  and its own is still claimed (not failed, not put back), checked
  before the claim, after it, before the write and in the write's own
  condition; a claim that finds a newer one is failed undispatched. The
  dispatch carries its claim (`claimed_at`, the upload's `completed_at`
  when claimed), the workflow's failure step sends it back, and only
  that claim is failed: a dispatch that errored though GitHub had taken
  it leaves a run whose encode is refused (`upload_not_claimed`) and
  whose report, if a retry's run cancelled it, does not fail the
  retry. A write that the row moved under is judged once more against
  the row as it now is, since a companion stamped or landed in between
  usually leaves the plan as it was. "Newest" is by mint, so an upload minted first
  and completed last is the older one. The workflow's concurrency
  group gives each atlas upload's run a lane of its own
  (`transcode-hls-volume-{id}-{upload}`), so no run is cancelled for
  another's: a companion run and an atlas run never cancel each other,
  and nor do two atlas runs. A run cancelled while still queued runs
  no step, not even the failure report, so sharing a lane per dataset
  (the first build) could leave a newer upload claimed with no run,
  and the older one's encode refused as superseded by it. Each now
  runs, the older one's encode is refused when it reports, which costs
  a runner, and an upload refused as superseded is marked so
  (`volume_upload_superseded`), so it reads as superseded rather than
  still encoding and its run's failure report changes nothing. A
  failed run's report marks its upload `failed` and changes no dataset
  column. Within one upload's lane a second dispatch (a claim put back
  and taken again) cancels the first, whose report carries the old
  claim and so fails nothing. **The cost**: a superseded run encodes
  and uploads its whole bundle before its report is refused, and that
  bundle is left in R2 under its upload's prefix with nothing naming
  it, as a stale plan's already was; and N uploads in quick succession
  are N runs in parallel. A check of the upload's standing before the
  encode and before the upload, and a sweep of unlanded atlas
  prefixes, are follow-ups.
- **Left open in the claim.** A Worker that dies between the claim and
  the dispatch leaves the upload claimed with no run, answering
  `encoding`, until a newer upload replaces it; uploading again is the
  way out, and costs only the manifest, since the frames are
  content-addressed and already in R2. While a claim is held, an older
  upload completed or landing then is failed as superseded, even if the
  claim's dispatch then fails and is put back. And the duration rule
  read against an incoming companion moves the gap rather than closing
  it: if that companion's transcode then fails, the atlas no longer
  matches the `data_ref` left in place, which 4b-3's `volume_warnings`
  is to show.
- **An edit is newer than an encode.** A publisher's edit that moves
  `volume_ref` (a link pasted, the volume cleared) or changes
  `volume_layout` marks every claimed atlas upload of the dataset but
  the one the row names after it `failed` with `superseded_by_edit`,
  in the edit's own batch. So an encode still running does not
  overwrite the edit when it lands, and nor does a late report of one
  that already landed (a runner retrying a report whose answer was
  lost): the atlas the edit replaced, and older ones that failing it
  would otherwise leave newest, are marked too. A layout change counts
  because an atlas's frames were packed for the layout it was claimed
  under, and the size, frames per timestep and rate the report is
  checked against do not show two levels trading slots or a header
  moved. A save that sends both back unchanged marks nothing. The
  first build marked only uploads newer than the atlas the row held,
  which Copilot found let a replaced atlas come back. Two things 4b-3's
  form must respect: save a new layout before completing the atlas
  packed for it (a layout saved after fails that upload, and it must be
  uploaded again, cheaply, since the frames are content-addressed), and
  send the stored layout string back as it came, since the comparison
  is of the stored text and a form that re-serialises the JSON would
  fail whatever atlas is encoding on every save. The atlas the row
  keeps is served under the new layout: that is the publisher's own
  edit.
- **Uploads take an editing role.** Minting and completing an upload,
  of any kind, now take the role PUT takes (403 `forbidden_role`):
  before, a publisher demoted to reviewer could still upload to the
  rows they own. This reaches the companion's and the auxiliary
  uploads too, which is a behaviour change for those roles only.
- **Where an atlas stands.** `/complete` answers an atlas with
  `transcoding: false` (the companion's lock, so a client polling it
  stops at once), `volume_transcoding` and `volume_atlas_state`:
  `encoding` once dispatched, `applied` once its encode is the row's
  volume, `superseded` once a newer upload or an edit took its place,
  `failed` otherwise. A retry of a settled upload answers the same.
- **A landed atlas is a volume write like any other.** On a live row
  the volume with its new atlas passes `volumePublishErrors` first, the
  write holds `volumeRulesGuard` with the publication and the upload's
  standing, its `dataset.update` audit row is in the same batch, and
  the catalog snapshot is dropped. On a draft only the two fields are
  checked, as in 4b-1.
- **Frames have their own store.** Atlas frames are content-addressed
  like a companion's, under `videos/{id}/volume-frames/sha256/`, not
  the companion's `frames/sha256/`: the Zyra publish path's frame GC
  sweeps that prefix keeping only the companion's manifests, and would
  delete an atlas's frames sharing it. Nothing sweeps the atlas's
  store yet, so a sliding window's old frames stay until the dataset
  is deleted (which removes `videos/{id}/`). A GC for it belongs with
  the producer (4c), which is what will upload a window. (4c's runner
  now sweeps it: see §As built (4c).)
- **Limits it inherits.** The image-sequence cap of 10,000 frames
  applies to an atlas, so a companion longer than `10,000 / F`
  timesteps cannot have a transcoded atlas, and the 90-minute job
  timeout applies to one encode with no incremental reuse: the atlas
  is encoded whole each time, which at the first dataset's 19
  timesteps is seconds. The 36,000-frame cap above is sized from a
  4096×2048 encode at CRF 12, preset slow, which ran at about 22
  frames a second on 4 cores with held copies; distinct frames cost
  more, and a real HRRR run should replace that number.
- **Deploy order.** `repository_dispatch` runs the workflow as it is
  on the default branch, so a node that deploys these routes before
  the workflow change reaches its default branch dispatches atlas runs
  the old workflow rejects at validation. Merge and deploy together.
- **Not touched: the companion's own hold.** The companion's frame
  path still holds frames with `-r 30` at the output. When its
  `playback_fps` is below 30 it may have the misalignment ffmpeg 4.4
  showed for the atlas; that is the 2D path's, predates this work,
  and is worth the same frame-by-frame check on its own PR.
- **No upload from the portal.** An atlas is uploaded through the API
  directly (the producer, 4c, is what will), or given as a link with
  its codec; 4b-3's form shows the volume, its plan and its checks, and
  takes a link, but does not upload frames.
- **Pins.** `src/types/volume-atlas.test.ts` pins the plan and each
  refusal; `functions/api/v1/_lib/volume-atlas.test.ts` runs an atlas
  through the four routes and a PUT (mint, dispatch payload, one
  dispatch for two racing calls, a claim that a newer one beats, the
  frames checked in a fake R2, the roles, landing with its audit row
  and the codec read back, each bundle refusal, a retry, a superseded
  and a failed upload, a newer upload or a companion change arriving
  between the checks and the write, a stale plan, a live row passing
  and failing the check, an edit beating an encode, an edit failing
  the atlas it replaced so a late report cannot bring it back, a layout
  change failing the encode in flight, a save that sends both back
  unchanged failing nothing, a failure report leaving the companion's
  lock alone); `cli/transcode-from-dispatch.test.ts` pins
  `--target=volume`, the PNG header check, the packet check (a
  150,000-packet run included), the decode check's measures, the
  master playlist the runner writes (its windowed peak rate, the SPS
  read, the transport stream walk) and, when an ffmpeg is on hand, the
  master written for a real encode (`ATLAS_FFMPEG` names another build,
  such as 4.4); `cli/lib/ffmpeg-hls.test.ts` pins the rung, the filter
  graph, the GOP and segment sizes and the keyframe flags. Through the
  real argv on ffmpeg 6.1 and on a 4.4 build: a six-frame `F = 2`
  encode at 3 fps gave 30 packets mapping each atlas frame to five,
  keyframes on 0, 10 and 20, and passed the decode check; two frames
  swapped in the PNGs failed it, naming the output frame and the atlas
  frame it decodes closer to. Neither build's own master named the
  rung, which the first build's test did not look at and Copilot found.

#### As built (4b-3)

The dataset form has a **3D volume** step (`volume-section.ts`), and
the publisher GET says what only the node can know about the volume.
Departures and additions:

- **Three fields on the publisher GET**, all additive: `volume_url`,
  the link the catalog would give the atlas (the serializer's own test,
  exported as `volumeAtlasLink`; null when a reader would be given
  none; whether the catalog serves the volume at all is the next
  field), `volume_errors`, every reason a publish would refuse the
  volume now (`volumePublishErrors`), and `volume_warnings`. Both lists
  are null when the row has no volume or the node lacks 0063, and
  empty when there is nothing to say. The shapes and codes are written
  down in `CATALOG_PUBLISHING_TOOLS.md` §Validation rules.
- **And the rule nothing asked again, as warnings.** For an atlas this
  node encoded (its upload completed), `volume_warnings` says when it
  is no longer whole timesteps of the current `framesPerStep`
  (`volume_frame_count`) or no longer as many timesteps as the 2D video
  (`volume_duration`), both on `volume_ref`: the two gaps 4b-2 left to
  show, a video uploaded again after the atlas and a video transcode
  that failed after the atlas was planned against it, and a
  `framesPerStep` changed since. The rule is `planAtlasEncode`'s, read
  against the atlas upload's own frame count; the words are for a
  stored atlas. They are warnings, not errors, because a publish goes
  ahead with them, as in 4b-2: a video given as an MP4 or a link has no
  length the node knows. The first build put them in `volume_errors`,
  under a heading that said a publish would refuse them; review found
  that false. They do not cover the frame size, the tiling or the
  playback rate the atlas was encoded at: those are not stored with the
  upload, so a layout edit that keeps `framesPerStep`, or a playback
  rate changed after the atlas landed (which leaves its held copies at
  the old rate), is not seen. Storing the `encoded` report on the
  upload row would close both; that is a migration, left for later.
- **The plan, as the main plan asked**: frame, tile grid, frames per
  timestep, heights, grid spacing on the ground (east–west × north–south at
  the box's middle latitude, the convention of
  `VOLUMETRIC_DATA_PLAN.md` §What a frame holds: 6.5 × 7.2 km for the
  first dataset's plan over CONUS), whether the layout carries the
  ground, the timing at the form's playback rate, and whether this node
  can encode such an atlas (4096×2048) or it must be given as a link.
- **The checks are the catalog's.** The form runs the parsers and rules
  the serializer and the publish API run (`parseVolumeLayout`,
  `parseColorScale`, `volumeScaleProblem`, `volumeUnitsProblem`, the
  codec family, the length caps, `volumeRowProblem` against the rest of
  the form), and two write rules moved into `src/types/` so both sides
  call the same code: `isVolumeRef` and `droppedLayoutMembers`
  (`src/types/volume-fields.ts`), with the asset-ref rules they need
  (`src/types/asset-ref.ts`; `validators.ts` re-exports them). The
  first build checked a `url:` atlas only and an `r2:` one hardly at
  all, so the form called ready a ref, a link with a user name, or a
  malformed `pressure` block that any save refused. What the form
  cannot match exactly: it sends a celestial body or a box only when
  set, so clearing one keeps the row's, while its check reads the
  field as shown. Five readiness items appear once a volume is
  entered: the layout (parses, with the ground), the volume's scale,
  the atlas and codec, the volume fitting the dataset, and the node's
  check, which counts only while the four fields and the rest of the
  form its rules read are as the node checked them; warnings do not
  hold it back. A save that sends what the check read drops it until
  the next load.
- **The node's words, mapped.** Where the form has its own message for
  a code the node reports (the `required` ones, the surface tile, the
  ref and codec, `unresolved`, `unconfigured`, the companion, the body),
  it shows that, translated; otherwise the node's English text, marked
  `lang="en"`. A save's refusal beside a field goes once the field no
  longer holds what that save sent, and `aria-invalid` follows.
- **Review fixes from the accessibility pass**: the atlas link is built
  once and shown or hidden, since rebuilding it on every keystroke lost
  focus and swallowed the first click; the plan comes after the four
  fields, so its heading does not take them in; the two JSON fields
  carry their instructions as help text rather than placeholders; a
  problem the card names in full is named in a word in the plan; and
  a field outside the card that the volume's rules read repaints the
  plan and the readiness rail when it changes.
- **A field goes back only when it changed**, as 4b-2 required: each
  is compared with the row as loaded, line endings and whitespace
  between JSON tokens aside, and left out of the body when it is the
  same; a cleared one is sent as `null`. So a save that leaves the
  volume alone stops no atlas encode.
- **Offered** on a new dataset, and on an edit only when the row carries
  the four columns (migration 0063), since a node without them would
  refuse every volume field.
- **Not in 4b-3:** uploading an atlas from the portal (an image
  sequence of `kind: 'volume'` through the asset uploader, with the
  layout saved first), and the volume on the dataset's read-only detail
  page. The CLI's `get` prints the dataset only, so it does not show
  the three new fields.
- **Pins.** `functions/api/v1/_lib/volume-atlas.test.ts` reads the GET
  for a row without a volume and without 0063, a volume with no atlas,
  a node-encoded atlas that passes, a companion uploaded again (and one
  still transcoding) and an atlas no longer whole timesteps as warnings
  that leave the errors empty, a companion the node cannot measure, an
  atlas upload that never landed, a `url:` atlas, an `r2:` atlas with
  no public link, and a row rule; `src/types/volume-fields.test.ts`
  pins the shared ref and dropped-member rules;
  `src/ui/publisher/components/dataset-form.volume.test.ts` pins the
  step's offer, the plan and its rows, each named problem (the `r2:`
  and user-name refusals included), the node's words mapped or marked
  English, warnings apart from errors, the check going stale on a
  change outside the card (the 2D video's ref included) and dropped
  by an upload of the 2D video, the atlas link surviving typing, and the
  body: no volume field on an untouched save or a re-serialised layout,
  only the changed ones, `null` for a cleared one, a volume on a new
  dataset, and a refusal opening the step beside its field and going
  once the field changes. The
  `publish-dataset-volume` screenshot scene shows the step.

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
  admitted only `heatmap`, `contour`, `animate` and `compose-video`.
  `validatePipeline` rejects anything else, at save and again at
  dispatch, so it landed with the image bump (4f-1).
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

#### As built (4c)

Both halves are built, and the command shipped in zyra v0.1.57, which
4f-1 pins; the gate's dispatched run is still to come. Departures and
decisions:

- **The command is `zyra visualize volume-atlas`**, merged into
  NOAA-GSL/zyra (PR 383) and released in v0.1.57. One invocation turns a run of model
  files (local with a `.idx` beside each, or `http(s)://` / `s3://`,
  fetched by byte range) into the atlas frames, `--layout-file` and
  `--color-scale-file`; the companion is the existing data-encoded
  `heatmap` of the column integral (HRRR's `COLMD`), not a second
  output of this command, so the 2D path stays the one every dataset
  already takes. It is wired the way every zyra command is: parser,
  handler, the domain API's model and `POST /visualize`, and the
  regenerated manifest and OpenAPI snapshot.
- **Decisions taken in the build, not by a person:** records are
  found by their `.idx` label (`MASSDEN:12 hybrid level`), since
  ecCodes has no short name for HRRR's smoke and the label is what the
  byte ranges come from anyway; geometric height from `HGT` by the
  Smithsonian gravity formula, as the spike did; no extrapolation above
  the model top (those texels are 0); the regrid is nearest neighbour
  on unit vectors, and a texel farther than 0.55 of a source cell's
  diagonal from any source point is outside the domain (0); the near-
  surface record (`8 m above ground`) is reported `held` when it
  repeats the lowest level within the packing step, which HRRR's does;
  the planner takes the fewest frames per timestep whose busiest frame
  fits a square grid of at most 4×4, with the header at `(0, H−64)`
  when `F > 1`; the surface tile's range is the terrain's, floored and
  ceilinged to 100 m; `--scale-factor` converts units (HRRR's
  `kg m-3` × 1e9 = `µg m-3`); the box defaults to the source's extent
  rounded out to whole degrees. Frame names must sort into time order,
  and the output directory must hold only this run's frames, since the
  runner publishes the directory.
- **Checked against the spike**, on Phase 0's case (15Z 7 June 2023,
  f01–f02, vmax 335 µg m-3): 99.98% of level texels are identical,
  and every difference is a texel where the two regridders picked a
  different source point (548 at the domain's edge, 4 ties); the
  interpolated columns are otherwise bit-identical. The layout passes
  `parseVolumeLayout`, and the header bits match `encodeVolumeHeader`
  over 28 cases.
- **Open question 3's numbers.** Two forecast hours took 27 s in a
  4-core cloud container, fetching 102 records and about 146 MB an
  hour from NODD's S3: so 18 hours is about 2.6 GB and four minutes
  before encoding, which leaves the six-hourly cadence comfortable.
- **The runner carries both outputs** (`zyra-publish-from-dispatch
  --phase=publish`, its volume checks in `cli/lib/zyra-volume.ts`). A
  pipeline with a `volume-atlas` stage (`--output-dir`, `--layout-file`
  and `--color-scale-file` all required, all under `/work`) has its
  layout, colour scale and `bounding_box` (the layout's box) ride the
  metadata PATCH, then the companion uploads as before, then the atlas
  as an image sequence of kind `volume`: after the companion, because
  the node holds the atlas to the companion's frame count, which is
  the incoming upload's once its transcode is dispatched. The wait
  polls for both `data_ref` and `volume_ref`, and asks `/complete`
  after the atlas once a minute, since a failed atlas encode changes
  nothing on the row.
- **Checked whole before anything moves** (exit 6, with the reason
  posted as the run's error summary): the stage itself (its outputs
  under `/work`, none of them `/work` itself or through `..`), its
  frames (8-bit grayscale PNG of the layout's size, by the
  transcode's own `atlasPngProblem`; whole timesteps; the mint's
  10,000-frame and 10 GB caps), the sidecars by the node's own
  parsers and its units and scale rules, the layout by the node's
  write rules too (no optional member the parser would drop as
  malformed, and the parse within the length cap as served), a
  surface tile, a data-encoded companion with frames to publish, a
  template `bounding_box` other than the atlas's, `planAtlasEncode`
  with the sidecar's `playback_fps` (a null one read as 30, as the
  node reads it) or the row's, and the serializer's own row rule
  (`volumeRowProblem`) on the row as the PATCH will leave it: a body
  other than Earth, or a companion that is not a data-encoded video.
  The publish check applies that rule only when a dataset goes live,
  so without it a draft would take both uploads and serve no volume.
  A template that sets a `volume_*` column is refused too: the run
  writes those itself, and these checks read them off the row. A half-published run (a companion uploaded, then an atlas
  refused) would leave the dataset's 2D and 3D out of step, which is
  why the companion's fall-back to a picture has no volume
  counterpart.
- **A first volume goes on a draft.** A live dataset with no
  `volume_ref` refuses the layout PATCH (`volume_ref/required`), since
  a live row's volume must be whole; the runner says so before the
  PATCH. Once a dataset has a volume, each run replaces it in place.
- **A changed layout is refused on a live dataset, warned on a
  draft.** The PATCH has to land
  before the atlas can be minted (the mint plans the atlas against
  the stored layout), so a run that changes the layout or colour
  scale of a dataset that already has an atlas leaves readers the old
  atlas under the new layout until the new atlas lands, and for good
  if the run fails after the PATCH. A recurring run writes the same
  layout every time, so on a draft the runner warns, and every
  failure summary after the PATCH (companion or atlas) says the 3D
  view is wrong until a run lands an atlas or the layout is restored.
  On a live dataset with an atlas, a layout change in anything but
  `defaultExaggeration` (compared as parsed, so a respelled number is
  no change) is refused before the PATCH: to change a live dataset's
  layout, retract it, run, and publish it again. Eric decided this on
  2026-12-20. A colour scale change is warned on either.
- **Outcomes.** An atlas encode that fails fails the run (exit 4), its
  summary leading with the atlas, saying the companion was uploaded,
  and naming its upload; one a newer upload or an edit superseded
  does not, whether the node says so at the first `/complete` or
  later; one still encoding at the end of the wait is reported as
  success, as the companion's is. `/complete` is retried on a network
  failure or a 5xx, for the companion's frames as well as the atlas.
- **The atlas store is swept, once this run's atlas has landed.** The
  runner marks and sweeps `videos/{id}/volume-frames/sha256/` as it
  does the companion's store, keeping this run's atlas frames and
  those of the atlas the row named when the run began (found from its
  upload's `source_filenames.json`, since the row has no manifest
  column for an atlas), but only when the row's `volume_ref` is this
  run's or the node reports it `applied`, and the row, read again just
  before the sweep, still names it: a newer run's atlas can land while
  this run waits on its companion, and an earlier landing is no
  permission to delete that atlas's frames. A superseded atlas means a
  newer upload whose frames neither half of the keep set holds; an
  atlas whose state the run never learned (still encoding at the
  deadline, or `--wait-seconds=0`) might be the same, so it is left
  for the next run that waits. A newer upload whose frames are PUT but
  not yet completed is invisible to the runner either way, the race
  the companion's store has too. Each store's key matcher refuses the
  other's keys.
- **The workflow's `vmax` is 100 µg m-3** (Eric decided on
  2026-12-20). Phase 0's 335 was one event's 99.9th percentile, so the
  rule there (step 3: p99.9 across every level and hour, never
  autoscaled) was applied to whole fire seasons instead. One HRRR hour
  a day, 1 June to 30 September, with the cycle rotating through
  00/06/12/18Z and the lead time through f01–f18, so that valid times
  spread over the day, each on the fifteen target heights over HRRR's
  whole grid, zeros included: 2026 gave 94.6 µg m-3, 2025 gave 56.8,
  and the two pooled (244 hours, about 7×10⁹ values) 75.5. At 100 a
  code is 0.39 µg m-3, and 0.06% of all values clip. The heaviest
  hours clip more: up to 1.9% (14–15 July 2026), and 29 of the 244
  hours clip more than 0.1%. A clipped core reads "at least 99.8" since
  4e-2 (half a step under 100, where the writer's rounding starts code
  255). 75 would clip up to 3% on those days, and 200 under 0.9% but
  leave typical smoke low in the palette. The value goes into the
  workflow template below; the zyra README's 335 stays as an example
  of where a vmax comes from.
- **Landed with the image (4f-1).** The command on the `visualize`
  allowlist in `src/types/zyra-workflow-constants.ts`, the workflow
  template and the pinned digest in `zyra-run.yml` waited for a zyra
  image with the command in it, since `validatePipeline` would
  otherwise have accepted a stage the pinned image could not run. They
  came together once v0.1.57 shipped (§As built (4f-1)). The gate's
  dispatched run follows.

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

#### As built (4d-1)

4d is two PRs, a split made in the build rather than by a person:
**4d-1** is the load path, the chip's honesty and the framing rule;
**4d-2** is Orbit's view context and Part 7's surfaces with their
tests. A catalog row whose `volume` parses now loads its atlas and
draws it on the flat globe, with no dev flag. Departures and
decisions:

- **The companion stays the panel's video and its clock.** The plan's
  "through the same path the fixture takes" is `MapRenderer.setVolume`
  and `addVolumeFrame`, the chip, the legend and the controls; what
  feeds frames is new. The row loads as the 2D data-encoded video it
  always was, through the ordinary video path, and that element stays
  the panel's: the transport, the time label, a VR session's 2D globe,
  captions and the multi-monitor outputs all read a 2D field. The
  atlas plays in a second, hidden element
  (`src/services/volumeStream.ts`) on one shared time line, since the
  protocol gives both videos the same start, period and duration. It
  runs `(F − 1)·H / 30` s ahead, so a timestep completes as the clock
  enters it rather than trailing it by most of one. Playing, it follows
  by the multi-globe sibling's law (`computeSiblingSyncCorrection`),
  with the seek threshold raised as a multi-monitor output raises it,
  to at least what the last seek cost, and each seek aimed ahead by
  that cost: at the sibling's 0.15 s every landing behind a moving
  clock earned another seek. A seek or resume of the clock is followed
  by a seek of the atlas whatever the threshold, or a small scrub would
  be closed by the rate trim over seconds. Paused, it assembles the
  clock's timestep on demand, frame by frame, so a paused scrub shows
  the timestep the label names; so does a playing clock in the last
  timestep, where the lead would aim past the atlas's end. A frame
  refused on the way starts the timestep again once, then ends the
  stream, and so does an assembly whose seeks have not landed by the
  load deadline (unless a VR session or a hidden page held them back,
  when it is assembled again later). A clock that stalls pauses the
  atlas, and so does a hidden
  page, whose frame callbacks stop while its clock may not. Handing the
  panel to the atlas instead would have put every 2D consumer above in
  front of a picture of tiles.
- **A second decoder, counted.** The atlas is a video decoder, and a
  phone holds two (`maxVideoPanels`; elsewhere the layout's four). A
  volume whose atlas would pass that keeps its companion, with the
  notice; a video loading on another panel first takes back an atlas's
  decoder, newest panel first, before its own load begins, since a
  phone dies on its third decoder while it is still loading, and every
  load under way counts as a decoder until it ends, a superseded one
  included. With multi-monitor outputs up, the machine's budget, which
  counts every panel and output window, must hold the atlas too, and
  that budget counts live atlases when an output is added. A companion
  that died while loading gets no atlas. On a phone the atlas loads with the phone's
  smaller buffer but never a lower rung, which would move every tile.
- **Frames go to the globe at `requestVideoFrameCallback`**, and when
  a seek lands, never while one is pending. A frame whose atlas index
  matches the last one offered is a held copy and is not offered again
  (each atlas frame is held `volumeHeldCopies` output frames). A seek
  resets the assembly, except the steps of a paused assembly after its
  first. An engine with no frame callback keeps the companion.
- **The volume replaces the companion at its first assembled
  timestep, not before.** Until then the companion draws, and nothing
  names a volume: no chip, legend or globe name. Then the chip, the
  legend and the name describe the volume, and the companion is hidden
  so the base imagery shows beneath, as around a regional dataset (4d
  first brought back the Earth's day and night and clouds too; 4f-2
  took them off: see there); its probe goes with it, so the readout
  reads only what is drawn, and Analyze finds no 2D field to measure
  while the volume shows (a volume's own readout is 4e's, its analysis
  Phase 5's). The legend's surface bar and the name's
  surface half are dropped while it shows, since they would describe
  the hidden companion.
- **Every failure shows the companion again, with a notice.** A codec
  the device says it cannot decode is refused before the playlist is
  fetched: `MediaSource.isTypeSupported` where MSE exists, else a
  native player's `canPlayType`, then `mediaCapabilities.decodingInfo`
  at the layout's frame size, since a codec string says nothing of
  4096×2048, and on a phone a decoder that is not `powerEfficient`, a
  software one. After that: a playlist or first frame that would not
  load in time (a fatal HLS error included; under hls.js a host with
  no CORS headers fails here, at the playlist), a decoded size that is
  not `layout.frame`, an upload that threw (on a native player, an
  element tainted by such a host), a lost context, playback refused,
  the pass failing (its module, `OUT_OF_MEMORY`, a scale its opacity
  rule refuses), or the clock playing on eight timesteps (and at least
  four seconds) of media time while the globe shows another timestep
  than the one the label names. That count runs through the atlas's own
  seeks, so it covers an atlas that never assembles, one starved of
  data and one that decodes slower than real time. Only the clock's own
  timestep ends it, not one completed behind the clock; the clock's
  seeks, pauses and waits, a hidden page and a pass still being built
  restart it; and until the globe first shows the clock's own timestep
  (the first seeks are cold, and before that the companion may still
  draw) it runs to the load deadline. A companion that dies takes its
  volume with it, under the stream's own notice.
  The panel then says
  "3D view unavailable. Showing 2D map.", read aloud once, and ranked below
  every notice that says a panel is wrong, since this one describes a
  correct picture.
- **The chip is withheld until the pass draws.** `MapRenderer` and the
  globe's layer report a `volumeState` (`building`, `ready`, `failed`),
  and the chip appears only at `ready`. The dev fixture listens too:
  a fixture whose pass failed is taken off, with its chip. That is the
  third of the 2d reviews' leftovers.
- **Framing is skipped when someone else set the camera.** A tour's
  load never frames, nor a dataset that starts its own tour, and
  neither does a reveal while a tour runs, while the camera is moving
  by anyone's choice, or after it came to rest somewhere new since the
  load began (Orbit's "fly to", an event's "View on globe", a drag).
  Auto-rotation's spin does not count: its eases carry a mark, which a
  panel kept in step carries on, so a tour's or Orbit's flight while
  the globe spins still counts as a choice. This
  app has no camera deep link: `lat`, `rotation` and `zoom` belong to
  the output page, and a poster's `?tour=` is a tour.
- **No step-budget fallback.** The plan has the companion stay "if the
  device misses the step budget at the lowest tier". No tiers exist
  yet: 4f sets them from the device runs. What is built is the stall
  rule above, which catches a device whose frames arrive and never
  complete a timestep.
- **Not built, and said:** a VR session shows a published volume's
  companion, not its atlas (the atlas pauses), with no strip naming a
  volume it cannot draw. The multi-globe time check reads a hidden
  companion's own clock, and the volume can differ from it by up to
  the raised seek threshold while playing. The Earth's day and night
  under a volume is the sun at the moment of the reveal, as on an
  empty globe, not at the data's time. An atlas that fails is reported
  through the existing `hls` error report, not told apart from the
  companion's, and the log; no new telemetry event. Orbit's "show
  analysis" can still open Analyze over a hidden companion (answered in
  4d-2, below). The
  notice keeps the warning ribbon's colours, though it describes a
  correct picture. An atlas encoded with no keyframe per timestep seeks
  slowly at `F = 1` too (4b's transcode keys only `F > 1` atlases per
  timestep, and cuts 6 s segments), which the raised threshold absorbs
  rather than fixes; the encode is 4b's and 4c's. The atlas takes
  `HLSService`'s buffer (on a desktop 600 s ahead, capped by hls.js's
  60 MB, with no limit behind), and pausing it does not stop its
  downloads. There is no fallback for a missed frame callback, which
  with one copy a frame (`H = 1`) costs a timestep.
- **The delivery path is not measured on a device.** Phase 0's device
  numbers came from a plain MP4 in an element outside the page; this
  is hls.js over Media Source in `HLSService`'s hidden element. Frame
  callback cadence and seek time on Safari, iOS and the Quest belong
  in the live check, on a throttled link as well.
- **The gate is not yet run against a real atlas.** The stream is
  tested against a stand-in loader and element. A live check needs an
  atlas on a node, which 4c's producer makes.

#### As built (4d-2)

Orbit's view context, Analyze over a volume, and a test for each of
Part 7's surfaces. Decisions made in the build, not by a person, and
revised after five reviews (Code Reviewer, Section 508, Science
Communicator, AI-Generated Code Security Auditor, Communications
Clearance Officer):

- **Orbit is told the layer's scale in numbers.** The view context
  (`buildViewContextSection`, which reaches the system prompt with and
  without a screenshot) gains a `## 3D Layer` section while the primary
  globe shows a published volume: the levels' true span above the
  ground, stated apart from the vertical exaggeration (read together,
  "drawn 50 times … from 0 to 12 km" was taken for a drawn span); an
  opacity gain when it is not what the layer opened with, called a
  drawing setting; and with 3D terrain on, its factor and either what
  the two stretches do together (the chip's comparison, decided on the
  printed factors) or that heights measured from the ground are drawn
  from sea level. It says the Earth imagery under the layer is not
  data. `main.ts` builds it from the inputs the chip is built from, and
  the prompt prints them with the chip's own rounding options in
  English, so the two give the same numbers.
- **…and is told what it cannot say.** The span is the grid the layer
  is drawn in, not how high anything in it reaches, and no tool reads
  the layer, so the section forbids stating a feature's height or depth,
  in kilometres or by correcting how tall it looks: that would be a
  number about a forecast field judged from a picture. Asked, Orbit
  gives the scale and the span, says the layer cannot be measured here,
  and can point the visitor at the readout. A value measured earlier
  is said to be a 2D map's, kept with the dataset and time it was read
  from (chat history outlives a change of dataset, so it may not be
  this one's), and not hung on a height. The value tools stay off
  while a published volume shows: its companion's probe is gone
  anyway, and the analysis source now also refuses on the same fact
  the section is built from, so the prompt never offers both. Both are
  read at one moment: `processMessage` takes the view context as a
  getter and reads it beside the gate, after the Q&A load's await, so a
  layer revealed or failed while a turn starts cannot leave the section
  and the tools disagreeing (found by Copilot). Every field is a number (the levels'
  heights are the record's, read by `parseVolumeLayout`; the rest the
  app's), checked finite, with a span above 1,000 km or below the
  ground dropping the section, so no text from a record reaches the
  prompt this way.
- **Analyze over a volume says why it has nothing to measure.** While a
  published volume shows, the panel has no frame, and it used to say
  "Load a dataset that carries values … Older datasets are pictures",
  which is wrong about a dataset whose values are on screen in 3D. An
  `AnalyzeSource.volumeShown` hook now gives "There's nothing to
  measure while the 3D view is on the globe. Analyze measures the
  dataset's 2D map, and the 3D view has replaced it." The guard is in
  the panel rather than at one caller, so Orbit's "Analyze" chip on an
  answer about the companion (the case 4d-1 named) and the Tools menu
  get the same words. The chip stays: it was right when it was made.
  An empty state is announced on open too, since neither route moves
  focus and from the chip nothing else is said.
- **A panel left open across the reveal recomputes, and says so.** With
  another panel still holding a colour bar, a volume revealed on the
  primary left an open Analyze panel describing the companion it hid,
  its isolines and region box drawn over the volume, until the next
  pause or seek. The reveal, and the companion's return when a volume
  fails, now recompute it (`notifyAnalyzeLayerChanged`), take off the
  transect line and any pick still armed, drop a contour request rather
  than let it fire on a later open, and announce the change, since
  nobody acted. A recompute that removes the control holding focus
  hands focus to the panel's heading, which also fixes the same loss on
  a keyboard pause. On one panel the reveal already closed it, since no
  colour bar is left to anchor it; that is unchanged.
- **Published volumes only.** The view-context section, the panel's
  message and the analysis refusal key on a volume with a stream. The
  dev fixture replaces nothing and is no dataset's, so it gets none.
- **Part 7, one test each.** Multi-monitor outputs: a row whose volume
  the app's reader accepts mirrors exactly as the same row without one,
  at the panel's own stream and in the companion's palette, with
  neither the atlas URL nor its codec in the message
  (`mirrorState.test.ts`). The web output page already had its test
  from 4a (`webDataset.test.ts`, "shows a volume row's companion and
  nothing else"). The publisher thumbnail: the form hands its
  globe-thumbnail generator the companion's stream, the companion's
  palette and the row's box, never the atlas URL the edit page also
  holds (`dataset-form.volume.test.ts`). The Second Life kiosk screen
  draws no globe media and its exhibit read carries no volume, so it
  has nothing to test here.
- **Not built, and said:** Orbit is told about the primary globe only,
  as Analyze reads it. The vision prefix in `docentService`, which
  repeats context for small vision models, does not carry the scale
  yet. The heights' "about" for a standard-atmosphere layout waits on
  the chip's (4e), and so does the `Globe center` line Orbit copies
  from the pointer readout, which over a volume carries a voxel's
  height and value ("What Orbit is told"). The parser puts no ceiling
  on a level's height; the prompt refuses a span past 1,000 km, the
  chip does not. Pre-existing and found in review, not fixed here:
  the Analyze panel does not move focus into itself on open; the
  prompt's "All datasets are GLOBAL" rule is wrong for a regional
  volume as it is for any regional dataset; and nothing in the prompt
  sends a visitor asking whether smoke on screen makes it unsafe
  outside to the official air-quality source, a gap for the prompt's
  owner that a volume makes likelier to matter.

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

Split in the build, not by a person: **4e-1** the keyboard reading,
the strip's room and what Orbit is told (the items that change how a
reading is reached and where it shows); **4e-2** the wording
(saturation, the transparent band, the quantisation step, the held
level, the chip's hedge, the dependence on the drawing); **4e-3** the
readback that does not stall playback, which wants a native atlas to
measure against.

#### As built (4e-1)

- **A keyboard reads the center of the view.** Over a volume that is
  drawn, a move the arrow or zoom keys made reads the center of the
  view (`getCenter()`, always on the globe, its longitude folded into
  −180..180 since MapLibre's keeps counting as the globe turns) through
  the same march as a pointer, once the camera is still and no key is
  held, so a held key reads where it stops, once, on its release, with
  or without reduced motion. The march reads by the frame last drawn,
  so the reading waits for the frame painted after the move: a key let
  go, or Enter pressed, between `moveend` and that frame asks for a
  frame and reads by it. Enter on the canvas reads it again, at once or
  where the camera next rests (stopping auto-rotation, which never
  would). Keys
  pressed with Ctrl, Alt or Cmd are not counted as held, since macOS
  sends no keyup for a key pressed with Cmd. The strip shows "Center
  of the view: …"; it is hidden from assistive technology, which would
  hear every pointer move, so the reading is said once through the
  page's announcer, 400 ms after it is taken and only the last of a
  run of taps (a screen reader queues polite announcements), in words ("38.2 degrees north, 97.5 degrees west, 2.5 km above ground,
  …") with commas where the strip has middle dots, since a symbol, a
  hemisphere letter and a middle dot are not read alike by every
  screen reader. Where nothing of the 3D layer shows on the center's
  line of sight the reading says so, and why it may not ("too faint to
  show, or outside the layer": the march returns nothing both where the
  line misses the layer's box and where what it crosses stays under
  4/255 opacity), and gives no value of the 2D map: showing nothing is
  not a reading of zero. While a volume is drawn on the primary globe,
  whose readout this is, the canvas's description adds a sentence
  saying all of this (`viewport.globe.volumeKeyHint`); a sibling panel
  gets none, and the sentence goes with the volume.
  Only over a volume: a 2D dataset's values already reach the keyboard
  through Analyze and Orbit's tools, neither of which reads a volume.
- **A reading the view has left is put away.** A move is the
  keyboard's when its `movestart` carries a `KeyboardEvent`. Every
  move takes the center elsewhere, so each clears a center reading
  (strip text, tags and ring, and the announcement still waiting)
  rather than leave a place the view has left in the strip, in Orbit's
  picture of the screen, or in what is about to be said; a keyboard
  move's own resting place is then read, and other moves (a tour's
  flight, auto-rotation, Orbit framing the volume, a panel kept in
  step, a wheel or a drag) read nothing at the center. A volume set or
  dropped clears a reading of the last one.
- **A picture that changes under a center reading is read again.** A
  new timestep, a new opacity, stretch or mode, or terrain turned on or
  off can change the cell read at the center with the camera still, so
  the center is read again from the next frame drawn. Cleared instead,
  as the first cut did, a reading would stand for a third of a second
  while playing at 3 timesteps a second, and be gone before it was
  said. A reading taken again says nothing new: one still waiting to
  be said says the newest, as the strip does, and none is said for each
  timestep. Each one costs a read back from the GPU, at most once a
  timestep; 4e-3 made that read stop waiting for the GPU, for pointer
  readings too ([As built (4e-3)](#as-built-4e-3)). A pointer that moves takes the readout back, also between a
  key's last frame and its paint; a `mousemove` that moved nothing (a
  browser's, under a resting pointer) and the pointer leaving the
  canvas do not take it from the keyboard.
- **The ring.** Marks the spot read, shown only once the reading is in
  the strip and only while it is the one shown: a light ring between
  two dark ones (2 px at 85 % black), so it holds 3:1 over bright smoke
  and dark space alike, sized with the UI scale.
- **The strip's room.** Its style moved out of the markup into
  `playback.css`, with `inset-inline-start` in place of `left`, and so
  did the home button's side (inline), which `.viewport-indicator`
  already assumed was logical; a right-to-left page now mirrors the top
  row, strip with home button and time label with help, instead of
  laying the strip over the time label at every width. Above 768 px it
  wraps inside the room the time label leaves (a 21rem reserve, scaled
  with `--ui-scale` as the time label is, and so are the strip's text
  and padding); at 768 px and below it takes the row under the top
  controls, full width. Its place and value are bidi-isolated, so an
  Arabic sentence keeps a reading's order, and its text takes its
  direction from its first word (`unicode-bidi: plaintext`, so an
  English fallback on an Arabic page reads left to right). Not
  `dir="auto"`: that also turns the side an inset is measured from,
  and put the strip back over the time label on a right-to-left page.
  Measured with the longest reading (120 characters, a center where
  nothing shows) and a time label of "Dec 20, 2026, 06:00 PM" from 390
  to 1280 px, both directions, at UI scale 1 and 1.5: no overlap with
  the time label, the home button or the help trigger. At 1.5 between 769 and about 900 px the strip
  wraps to several lines in the room the time label leaves.
- **What Orbit is told.** The vision prefix copied the strip under
  "Globe center", which was wrong for a pointer's place before a volume
  and then carried a voxel's height and value. It now says "Last
  readout, where the visitor last pointed" or "Readout at the center of
  the view, taken after the visitor's last keyboard move", from tags
  `main.ts` puts on the strip (`data-read-at`, and `data-reading`:
  `volume`, `unread`, `none-visible` or `surface`); skips a hidden
  strip; and strips the bidi isolates. Over a 3D layer it adds that the
  reading is one cell at the most visible point along the line of
  sight, whose place and height are that cell's (not the air at the
  ground unless its height reads as the strip's "near the ground", and
  its place can differ from the prompt's `Globe center`), chosen by
  opacity, vertical exaggeration and tilt, and not the total through
  the air, the highest value along it, or how high anything in the
  layer reaches; where nothing showed, that the line missed the layer
  or what it crossed was too faint, which is not a reading of zero. The system prompt's `Globe center`
  line, built from the camera, is the globe's center and stays. The
  prompt's rules on stating numbers are unchanged: letting Orbit repeat
  an on-screen 3D reading would widen what Orbit says for the node, and
  waits for the Communications Clearance Officer.
- **Checked:** driven end to end on the dev fixture in headless
  Chromium (Arrow Down and Enter on the focused canvas: the reading in
  the strip and the announcer, the ring at the canvas center; a held
  key read once; the pointer moving took it back) at 1280, 700 and
  390 px and with `lang=ar`. Seven AI reviewers ran on the first cut
  (508, Scientific Visualization, Science Communicator, Web GIS,
  Internationalization, AI-Generated Code Security, Code Reviewer);
  this section is what their findings left. The 508 specialist and the
  Scientific Visualization Reviewer then reread the fixes: no 508
  blocker; two wording and staleness blockers from the second, fixed
  here.
- **Owed:** a run with real screen readers (JAWS with Chrome, NVDA with
  Firefox, VoiceOver with Safari). It should check: a move is said
  once, and a burst of five taps says one reading, not a queue; the key
  hint is read on focus, gone once the volume is dropped and absent on
  a sibling panel; Enter reaches the canvas in `application` role, the
  first Enter from NVDA or JAWS browse mode included (it can arrive as
  a simulated click); VoiceOver with Quick Nav on; Cmd+= on macOS, then
  a move; how each says units (µg m-3, m⁻³, km, m); Dragon's "press
  Enter"; ZoomText or Magnifier at 400 %, where the strip is far from
  the ring; the ring in Windows High Contrast. The 508 specialist's
  gate stays open until then. Sibling panels' keyboard moves are not
  read (only the primary's strip exists).
- **Follow-ups:** a "Read value at center" button in the 3D controls,
  for VoiceOver on iOS, TalkBack, switch access and voice control,
  which have no keyboard to press Enter with; spoken units (a color
  scale's units are said as written); one shared, localised coordinate
  format for the strip and the spoken form (the strip's is `toFixed(1)`
  with letters, as before); a cap on a color scale's `units`, which
  reaches Orbit's context through the strip; at UI scale 2 a desktop
  window between 769 and about 850 px has no room for the strip beside
  the time label, so it keeps 8rem and meets it (measured with the
  longest reading, 120 characters; scales 1 and 1.5 clear at every
  width from 390 to 1280 px).

#### As built (4e-2)

- **One rule for what a code says, in every readout.** `readCode`
  (`src/types/color-scale.ts`) is shared by the 2D probe and the
  volume's pick, so the strip, the VR HUD and the VR volume strip word
  one code alike, and `formatProbeReading` words it. Pure functions;
  nothing on the wire changes, and `isTransparentLuma` is true for the
  same codes as before, so every caller that tests `noData` (Orbit's
  cross-check, the parity page) behaves as it did.
- **Saturation.** The encoder clips, so code 255 holds `vmax` and every
  value above it; for HRRR smoke that is 100 µg m-3, which 0.06% of a
  fire season's values pass and up to 1.9% on the heaviest days, in
  the plume cores. It now reads "at least 99.8 µg m-3", and the bottom
  code "at most …", turned over on a scale that runs from a higher
  `vmin` down. The bound is half a step inside the end
  (`clippedBound`), not the end itself: both writers round to the
  nearest code (`encode-geotiff-sequence`'s `Math.round`, zyra's
  `luma_writer`'s `np.rint`, and the spike's `atlas.py`), so code 255
  also holds values from 99.80 up, and "at least 100" was false for
  them (Copilot, on PR 609). A writer that does not round to nearest
  needs up to a whole step at one end; 4f's atlas writer is checked for
  nearest rounding with the band below. The bound is printed at the
  step's own decimal place with no three-figure cap
  (`formatClippedBound`): with the cap, a 250 to 310 K scale's top read
  "at least 309 K" under its neighbor's "310", and 1,099.8 hPa would
  format back to a false "1,100"; it reads "at least 309.8 K". Exact
  codes only: H.264 at CRF 18 moves about one texel in six by more than
  a code, so a saturated core that decodes as 253 reads as a plain
  number, which under-claims; the other way, a 254 that decodes as 255
  reads "at least 99.8" over a true 99.6. The bound is exact for the
  code the writer wrote, and the codec's error of about a code applies
  on top, as it does to every reading; a whole step would loosen every
  texel the codec leaves exact and still miss a move of two.
- **A `vmin` of 0 is a floor.** At the low end of a rising scale a
  `vmin` of exactly 0 gets no "at most 0": it is taken as the
  quantity's own floor, as every scale published so far is (an amount;
  the `terraviz-data-video` skill has producers start at 0) and as a
  volume's must be. The Scientific Visualization Reviewer accepted it
  on conditions, which are owed: the rule goes into the sidecar's
  contract, and the first signed-field pipeline (2 m temperature in °C,
  say, where water below 0 °C is clipped to code 0) declares its
  clipping before it ships. The top end has the mirror case (relative
  humidity at 100 % would read "at least 99.8 %", where 100 % is all
  there is).
- **The transparent band, and code 0.** "No data" now means a declared
  no-data band (`dataMinLuma`) only. A code under the transparent band
  alone is data the palette leaves undrawn, so codes 1 and up read
  "less than 4.8 µg m-3, not colored" ("more than …" on a falling
  scale), bounded by the value of the first code drawn (found by
  `isTransparentLuma`'s own test, so the bound and the drawing cannot
  disagree). Code 0 is different: with no no-data band the encoder
  writes no data there too (NaN, and outside HRRR's domain, which the
  HRRR box's corners are), so code 0 adds "or no data" to whatever it
  says: "less than 4.8 µg m-3, not colored, or no data", "at most −40
  °C, or no data", "0 mg m-2, or no data" (`CodeReading.mayBeNoData`).
  The first cut said "less than" there, which reported an amount where
  the model has none; two reviewers blocked it. Only a band of 1 or
  more says where absence is and clears it: `encode-geotiff-sequence`
  accepts `--data-min-luma 0` and still writes NaN as code 0, beside
  `vmin`, so a band of 0 is no band. Video compression can move code 0
  to 1 or 2, so a few cells with no data will still read "less than
  4.8 µg m-3, not colored" unhedged; the hedge is not stretched over
  codes that are real data. The cure is a declared band, which is why
  4f's producer must declare one (a condition under 4f below; the
  encoder's default is 8). This is the 2D readout's wording as
  much as the volume's: a 2D smoke row's clear air said "No data" until
  now. A volume's pick takes the cell that shows most, so a voxel under
  the band is rarely if ever read.
- **Bounds round outward.** A bound is rounded to the step and three
  significant figures away from the values it holds: up for "less
  than" and "at most", down for "more than" and "at least". Rounded to
  nearest, a bound of 1,024.31 printed "less than 1,020" over values up
  to 1,024.1, which is false; HRRR's 4.706 now prints 4.8, not 4.7. The
  faint band's bound is then strictly true for the code the writer
  wrote, and so is a clipped end's, which starts half a step inside the
  end (Saturation, above).
- **The quantisation step.** One code of value over the codes the scale
  has, `|vmax − vmin| / (255 − dataMinLuma)` (`quantisationStep`), not
  over 255, so a banded scale's readings stop at the digit the data
  carries; positive on a falling scale. Analyze's precision note and
  its three CSV headers take the same function, so the hover and
  Analyze state one step.
- **The held level.** For a volume whose layout says the gap under the
  lowest real level above the ground was held (`nearSurface: 'held'`),
  the level at the ground reads "near the ground (value from the lowest
  data level above it)", and spoken, without the parentheses that NVDA
  and JAWS say aloud at higher punctuation levels, "near the ground,
  with the value from the lowest data level above it". "Data level"
  because the value comes from a level of the source data, before it is
  put onto the heights the layer is drawn at, so it is not the next
  level up on screen, which reads differently. "Above it" because for a
  pressure-level source the level repeated is the lowest one above the
  ground in that column (underground levels are masked), not the
  model's lowest, which under the Rockies is 1000 hPa. The volume's
  colorbar adds a caption: "Below the lowest data level above the
  ground, that level's values are repeated down to the ground." Only
  the level at the ground is marked in the strip: for a pressure-level
  source the gap can reach a couple of hundred metres and cover a level
  above the ground in some columns and not others, which the layout
  does not record, so the caption carries that part, and it shows only
  with the legend on: with the legend off such a level is not marked
  anywhere. The pick passes `nearSurface` on (`VolumePick`).
- **The chip's hedge.** For heights from a standard atmosphere the chip
  reads "Heights ×50 · about 0–12 km" (spoken "about 0 to 12 km", so
  the name still starts with the visible words), the VR strip's heights
  the same, and its description adds "These heights are approximate:
  they are worked out from air pressure with a textbook average
  atmosphere, not taken from the weather model." The description is a
  title, which touch and a sighted keyboard user never see, so the 3D
  view controls show the same sentence as a note and are described by
  it, as they already were by the terrain note (`approximate` in
  `VolumeControlsOptions`).
- **The dependence on the drawing, where a reading is seen.** The strip
  names each reading "most visible grid cell" ("38.2° N, 97.5° W · most
  visible grid cell, 2.5 km above ground · 42 µg m-3"; spoken with no
  comma between the cell and its height, so they are heard together);
  "grid cell" rather than "cell", which to a weather reader is a storm.
  The chip's description ends "Pointing reads one grid cell, the one
  most visible along your line of sight, and which cell that is can
  change with the Heights and Opacity settings."; the colorbar's
  caption adds that the exaggeration and opacity can change which cell;
  and the exaggeration control's hint now says, as the opacity hint
  did, that pointing may then read a different cell. So it is said on
  every reading, on hover and to a screen reader on the chip, in the
  controls' hints, and with the legend on, under the bar.
- **The headset's 2D line.** The VR HUD's readout line under the title
  holds about fourteen characters at its size, and cut the rest with an
  ellipsis, which would have cut "at least 99.8 mg m-2" to "at least
  9…". It gets a compact form (`formatProbeReading(…, { compact: true
  })`): "≥ 99.8 mg m-2", "≤ …", "< 4.8 mg m-2", "> …", "… or no data";
  and the line now narrows a long reading to its width instead of
  cutting it, as the volume strip's lines do. The compact form never
  reaches a screen reader, which at default punctuation would say
  neither < nor >.
- **The strip's room, again.** The longest reading is now 170
  characters, a faint voxel at code 0 under a held level ("Center of
  the view: 38.2° N, 97.5° W · most visible grid cell, near the ground
  (value from the lowest data level above it) · less than 4.8 µg m-3, not
  colored, or no data"), though a picked voxel is rarely faint; a
  saturated one is 145. Measured as 4e-1 did, from 390 to 1280 px, both
  directions: no overlap at UI scale 1 or 1.5; at 1.5 between 769 and
  about 900 px it wraps to a narrow column (464 px tall at 769 px).
  Scale 2 between 769 and 850 px still meets the time label (4e-1's
  follow-up).
- **Reviewed.** Five AI reviewers ran on the first cut (Scientific
  Visualization, TerraViz Federation, Science Communicator, Section
  508, Code Reviewer). Two blocked on code 0, fixed above; the 508
  specialist found nothing blocking; the Federation reviewer found no
  contract surface moved. The Scientific Visualization Reviewer reread
  the fixes and accepted the wording for the gate, once a band of 0
  stopped clearing the "or no data" (fixed); the others did not reread.
  No person outside the loop has reviewed it.
- **Not built, and said.** Orbit's tools word a reading their own way:
  `find_extremum` says "at least" for a saturated extreme, `probe_value`
  does not, neither says "at most" or "or no data", `probe_value` still
  reports a faint texel as no data (so Orbit and the strip disagree on
  it), their saturated pin and note still say "at least 100" where the
  strip now says "at least 99.8" (so one screen can show two floors for
  one texel), and their step is still over 255; Orbit's 3D Layer
  section gives the span with no hedge for standard-atmosphere
  heights. Those change what Orbit says for the node, so they wait for the Communications
  Clearance Officer with the rest of what Orbit may say about a
  reading. The VR HUD's level line has no "most visible grid cell":
  the volume strip there shows the value and the height on two lines
  with no room for it. Three statements for the maintainer, in
  `docs/protocol/`: what `transparentRange` means (data too faint to
  draw, with code 0 also no data unless `dataMinLuma` is declared);
  the `vmin` 0 floor; and that writers round to the nearest code and
  clip at the ends, which the readout's "at least" and "at most" now
  rest on and no protocol doc states. The new wording changes what the
  node's readout says, so it goes past the Communications Clearance
  Officer before 4f puts a dataset in front of the public.
- **Owed, added to 4e-1's screen-reader run:** the held-level reading
  at each reader's default and "most" punctuation; the chip's longest
  description (six sentences over terrain, approximate and from sea
  level) on focus in JAWS, NVDA and VoiceOver; Dragon and Voice Control
  saying the hedged chip's name; five taps on a held-level reading, and
  whether the value at its end is heard; the three-caption legend at
  400 % and 320 px, through its scroll region.

#### As built (4e-3)

- **Why the read had to stop waiting.** Each rectangle of texels a
  pick needed anew was a `readPixels` on the globe's own context, which
  returns only once the GPU has finished everything queued before it:
  the frame being drawn and the atlas's last upload. Phase 0 measured
  that same wait behind a playing native atlas (its header reads):
  7.4 and 19.1 ms median on desktop Chrome for the two native encodes,
  about 30 ms at p95, one read near 250 ms each; 17 to 18 ms on an
  iPhone. A frame at 60 Hz is 16.7 ms, so a pointer moving over a
  playing volume cost a frame or more per new rectangle, and at `F = 1`
  every timestep empties the cache.
- **Reads that do not wait** (`VolumeAtlas.requestShown`). The
  rectangles a pick needs that are not read yet are read into one pixel
  buffer (`PIXEL_PACK_BUFFER`), a rectangle at an offset each, which
  returns at once, with one fence after them and a `flush`, and the pick
  answers `'pending'`. One buffer a batch, not one a rectangle as first
  built: a copy out Chrome cannot serve from what it already brought
  back is a round trip to its GPU process, so one call a batch costs
  least (the device passes below).
- **Nothing on the way waits.** A read that does not wait is only as
  good as every other call made around it, and in Chrome any call that
  returns something Chrome's client does not answer from its own cache
  is a round trip to the GPU process; on desktop Chrome on the 4K encode the first
  in a frame cost the whole frame (below). Three were on the way, found
  in review and then measured: the copy out, served without one once
  the fence has signalled (Chrome keeps a copy of a `STREAM_READ`
  buffer brought back behind the fence) but only for the first call:
  Chrome then lets that copy go, so a second call on the buffer is a
  round trip, and one call a batch is required, not just cheapest; `checkFramebufferStatus` before every rectangle, now made until
  one layer passes and then not again, since every layer of both arrays
  has one size and format; and three of the pixel-store values
  `saveVolumeGlState` saved, the pack alignment and the two row
  lengths, which Chrome's client keeps but does not answer from (the
  second review found
  the alignment after the first had found the row lengths; Chromium's
  source lists all three among the values it asks the GPU process for).
  Those are now asked once a context and followed through the
  context's own `pixelStorei` (`keptPixelStore`), through which
  anything on the page sets them (three.js sets the unpack row length
  on its own context, MapLibre none of the three), so the state put
  back is still the host's to the value. It wraps again if something
  replaces the wrapper, and a lost context puts the values back to the
  defaults a restored one starts from. The parity page now changes all
  three between calls, a fault apiece proves it follows them, and a
  Vitest guard records every call on the way to a read later and
  landing it, after the first, and fails on any `getParameter` Chrome
  does not answer itself and on any call outside a short list of those
  that do not wait (a `getError` added while debugging would fail it). The uploads share `saveVolumeGlState`, so a timestep offered
  no longer asks for those three either; a transposed layout's uploads
  still ask the color mask, which waits, behind the header read that
  waits for the GPU anyway.
  `collectReads`, called once an animation frame while reads are on
  their way, polls each fence with a zero timeout (a fence's status changes
  only between tasks, so never within the one that set it) and copies a
  signalled batch out (`getBufferSubData`) into the same per-timestep
  cache `readShown` keeps, then the owner asks again and reads from it.
  A batch whose timestep is gone by then is dropped unread. A rectangle
  already on its way is not asked for twice, and no more than four
  batches are on their way at once, so a sweep across the smoke queues
  no backlog.
- **When it still waits.** Where reading later cannot answer: a fence
  unsignalled for a second, one that fails, or none made reads now for
  the rest of that atlas, until a new volume builds another (Phase 0's
  longest wait was a quarter of that); after three batches land on a
  timestep gone with no pick answered between, the rest of the next
  pick reads now; and an ask for texels that landed for this timestep
  and were trimmed from the cache since reads now. The second is
  `F = 1` at a fast playback rate, where the timestep can change every
  frame before any read lands and the readout would otherwise ask for
  good and show nothing; the first datasets play a few timesteps a
  second, and a batch lands in a frame or two. It lasts for the whole
  pick, until `VolumePass` tells the atlas the pick has its answer
  (`readoutAnswered`) or the timestep changes, and only an answer ends
  a run, not a batch landing: over a lifted floor a pick asks twice,
  the ground and then the levels, and Copilot's review of the PR found
  that a read now lasting one ask went to the ground and left the
  levels pending for good, and that a ground batch landing reset the
  run while the levels' went stale every time. The third is a backstop: two reads that trimmed each other's
  texels as each landed would otherwise pend for good. Review found
  one way to that (over a lifted floor, the trim before the levels'
  read took ground the next pick's first read wanted), closed at its
  source: the trim leaves alone every layer a read asks nothing of, and
  the levels' read asks again for all the ground the first read took.
- **What the visitor sees.** The strip a frame or two later than
  before, never cleared in between: while texels are on their way,
  nothing is said and the strip keeps what it showed. The flat globe
  polls the reads from an animation frame of its own while any are on
  their way, not by asking MapLibre for frames, which on a still globe
  would redraw the whole globe only to poll a fence (review); once a
  batch is done with, the layer says so (`onVolumeReadsLanded`), and
  `MapRenderer` reads the same point again by the frame drawn then: a
  pointer's place, or the center of the view for a keyboard reading,
  still with 4e-1's rules for what is said. A reading asked for since,
  a clear, the volume set or dropped, any camera move, or the pointer
  leaving (for a pointer's) drops the one waiting. A new timestep does
  not read the center over a pointer's reading still waiting, and a
  center reading still to be said (Enter, a keyboard move) is said when
  it lands even if a new timestep read the center again first. In the
  headset a pick still waiting reads as nothing new that tick, so what
  is held stays on its own clock, and wins over a ray that could not be
  read (it may yet read a cell); `vrVolume`'s `march` lands the reads
  each frame, and on the frame after a batch is done with the session
  probes at once rather than at its next 10 Hz tick.
- **Checked.** Vitest: the atlas's branches on a context that answers
  as the test says (one buffer a batch, each rectangle landed from its
  own offset, the completeness check made once, no buffer made, a
  context lost mid-read, the pack alignment and row lengths asked once
  and followed through `pixelStorei` (on their own context only, and
  through a wrapper put over theirs), nothing called after the first
  read that waits on Chrome's GPU process, in-flight limit, a run of stale batches, a fence
  that times out, fails, or is not made, a lost context, dispose, the
  trim leaving other layers alone and a trimmed landing read now), the
  pass passing `'pending'` on (stopping at the ground over a lifted
  floor, and asking for that ground again in the levels' read), the
  layer's poll (one at a time, stopped when nothing is on its way and
  on removal, a throw logged once), the strip's re-reads and what drops
  or keeps them, and the headset's hold. The parity harness (`npm run check:volume-parity`, SwiftShader)
  gained a check after every offer: texels nobody has read pend on a
  new timestep, land within frames as `collectReads` runs, and asked
  again read every texel right with no `readPixels`; a probe left on
  its way across the next offer reads that offer's timestep, never the
  one it was asked on; and the GL state is put back, the copy-read
  buffer included. The probe is given frames to land or be dropped
  before it is asked for: in the offer's own task its fence cannot have
  signalled, and a first cut that collected it there missed the
  timestep-gone fault. Seven faults of its own (a read later counting
  rows from the bottom, landing a level off, landing another
  rectangle's bytes, landing on a timestep gone, served before it
  lands, the copy-read buffer not put back, a read now into the page's
  pixel buffer), and the pass check's picks are
  asked again each frame until they land (a pick whose reads never land
  fails the case).
- **Measured on a device.** The spike page (`march.html`) has a
  `readback=sync|pbo` mode that reads what a moving pointer reads (one
  33 × 33 rectangle a level, 15 levels, moved each time) every 6 frames
  while the stream plays at 64 steps, and reports the time in the
  reading call, the copy out, and frames to land; the start page's
  "Run the readout's reads" runs the 4K control and the native 8K
  encode with no reads, reads that wait and reads that do not. All on
  desktop Chrome 159 on an RTX 4090 Laptop (ANGLE D3D11) and its 60 Hz
  panel, 2026-12-21 and 22. First pass, as first built (one buffer a
  rectangle), one run each:

  | Encode | Reads | In the call (ms, median / p95 / max) | Copy out (ms, median / p95 / max) | Frames to land (median / max) |
  |---|---|---|---|---|
  | 4K control | wait | 23.2 / 30.3 / 45.2 | — | — |
  | 4K control | do not wait | 0.0 / 0.1 / 0.2 | 18.2 / 20.5 / 34.1 | 3 / 3 |
  | native 8K | wait | 5.6 / 28.2 / 166 | — | — |
  | native 8K | do not wait | 0.1 / 0.2 / 0.2 | 1.2 / 18.8 / 39.0 | 2 / 4 |

  The reading call stopped waiting, but the copy out cost 18 ms of main
  thread a read on the 4K control, against 23 for the read that waits.
  Three diagnostics the page gained since then found where that went:
  - **The copy itself does not have to wait.** `probe=heavy` queues a
    draw that keeps the GPU busy just before the copy, then times a
    one-pixel read of that draw after it. In a freshly started Chrome
    the copy took 0.3 to 1.0 ms and the wait moved to the one-pixel
    read, which is Chrome serving the copy from what it brought back
    behind the fence; with one buffer a batch (`pack=1`) the 4K copy
    was 0.3 to 0.8 ms median at any window size.
  - **The frame went to the atlas's other calls.** On the 4K encode the
    first call in a frame that waits on Chrome's GPU process paid about
    a frame (0.3 ms on the native encode). Made as the atlas first made
    them (`atlascalls=each`), the row-length `getParameter`s cost
    16.8 ms median and the status checks 7.1, with 38 late frames; with
    the status checked once (`once`), the queries alone still cost
    16.7 ms. That is what "Nothing on the way waits" above removed.
  - **A long-running Chrome paid a frame on every copy.** The PC
    owner's own Chrome, open since before the tests, paid 16.8 to
    16.9 ms on every copy at 100 % zoom and in a Guest window alike
    (so neither zoom nor profile); quit and reopened, the same link
    paid 0.4 ms median, 0.9 at p95. The page reports the same build,
    GPU and ANGLE renderer in both. What puts a Chrome in that state is
    not known: a display unplugged while it ran is a guess (Windows
    still listed the 4090 driving a 4K display no longer attached).
    Visitors keep Chrome open for days, which is why the copy out stays
    one call a batch.

  Then the read path as built (`atlascalls=kept`, the calls the atlas
  now makes: only values Chrome answers itself, the status checked
  once) against the two earlier ones, reads that wait, and no reads:
  two passes of each, the second in reverse order, a freshly started
  Chrome for each page, 78 to 80 reads a run, none given up, failed or
  skipped. Pass 1 ‖ pass 2; times in ms:

  | Encode | Reads | In the call (median / p95 / max) | Copy out (median / p95) | Late frames | Dropped (browser) |
  |---|---|---|---|---|---|
  | 4K control | none | — | — | 1 ‖ 1 | 1 ‖ 1 |
  | 4K control | wait | 22.4 / 32.0 / 80.0 ‖ 21.9 / 27.7 / 55.3 | — | 32 ‖ 18 | 2 ‖ 1 |
  | 4K control | **as built** | **0.0 / 0.1 / 0.8 ‖ 0.1 / 0.2 / 0.8** | 0.6 / 17.2 ‖ 0.9 / 17.2 | **1 ‖ 2** | 1 ‖ 2 |
  | 4K control | status once, queries | 1.0 / 16.9 / 17.3 ‖ 16.8 / 18.0 / 33.4 | 0.7 / 16.9 ‖ 0.8 / 17.1 | 2 ‖ 2 | 1 ‖ 2 |
  | 4K control | as first built | 24.6 / 27.5 / 39.4 ‖ 4.6 / 10.5 / 36.8 | 0.6 / 10.8 ‖ 0.4 / 1.1 | 41 ‖ 2 | 0 ‖ 2 |
  | native 8K | none | — | — | 34 ‖ 119 | 28 ‖ 10 |
  | native 8K | wait | 4.5 / 24.7 / 109 ‖ 3.7 / 35.2 / 116 | — | 47 ‖ 30 | 20 ‖ 19 |
  | native 8K | **as built** | **0.0 / 0.1 / 0.9 ‖ 0.1 / 0.1 / 1.0** | 0.3 / 1.3 ‖ 0.3 / 0.8 | **40 ‖ 44** | 21 ‖ 14 |
  | native 8K | status once, queries | 0.8 / 17.9 / 59.0 ‖ 0.7 / 17.2 / 36.2 | 0.3 / 16.7 ‖ 0.3 / 13.8 | 75 ‖ 71 | 53 ‖ 51 |
  | native 8K | as first built | 3.9 / 28.6 / 68.8 ‖ 3.8 / 22.4 / 109 | 0.2 / 1.0 ‖ 0.2 / 11.4 | 27 ‖ 59 | 17 ‖ 29 |

  As built, the reading call is 0.0 to 0.1 ms median and at most 1 ms
  on both encodes in both passes, and every read landed within 3
  frames. On the 4K control it ran 1 and 2 late frames, the same as no
  reads at all; on the native encode 40 and 44, inside the 34 to 119
  that decoding alone ran. The earlier call patterns are bimodal from
  one fresh Chrome to the next (the row-length query 0.7 to 1.0 ms
  median in one launch, a full frame on every read in another), which
  is why the first pass could not be read from one run, and why a
  call that does not wait is worth more than a call that usually does
  not. **What is left** is the copy out's tail on the 4K control:
  17.2 ms at p95 in both passes, so at least one copy in twenty still
  waits a frame in a fresh Chrome, and in a long-running one, every
  copy did. It is one call a batch, made in the layer's own animation
  frame, a frame or two after the ask; not chased further in 4e-3.
  Not measured: the iPhone and the Quest, where the same code runs and
  Phase 0's header reads waited 17 to 18 ms on the iPhone. The run
  files are on the PC that served them (`results/`, device
  `desktop-chrome-console`, passes 10 and 11; the owner's runs under
  `desktop-chrome-zoom100`, `-guest` and `-restarted`).
- **Not changed.** `readShown` stays, for the parity harness and as the
  fallback above. `?vrStats`'s readout time now counts the issuing
  call; the copy out is inside `march`.

### 4f — first dataset

HRRR smoke over CONUS, on the node, opened from the catalog. Before it
goes live:

- the Quest 3 and desktop Chrome runs are in, and their budgets set
  the step tiers;
- its description goes past the Meteorologist and the Communications
  Clearance Officer, since on a NOAA node it speaks for the agency;
- the Scientific Visualization Reviewer looks at it on a real device,
  not SwiftShader;
- its sidecar declares a no-data band (`dataMinLuma` of 1 or more), so
  that outside HRRR's domain the readout says "No data" rather than
  "…, or no data" (4e-2), and compression cannot carry absence into
  codes that read as data;
- its atlas writer rounds to the nearest code, as
  `encode-geotiff-sequence` and zyra's 2D `luma_writer` do, since
  "at least" and "at most" start half a step inside the ends on that
  assumption (`clippedBound`, 4e-2).

**Gate:** the maintainer's go.

#### As built (4f-1)

The image, the allowlist and the template, in one PR, since each is
inert without the others. Nothing here publishes: the template is a
starting point a publisher saves against a draft dataset, and the
gate's items above are all still open.

- **The image is zyra v0.1.57**, pinned by its index digest
  (`sha256:c5462c43…`), which adds `visualize volume-atlas`
  (NOAA-GSL/zyra PRs 383, 384, 387). Its amd64 layer carries the
  ecCodes Python bindings 2.51 with the `eccodeslib` wheel (the C
  library, 2.50.2), so the command decodes GRIB2 without a system
  `libeccodes`, which the image installs on arm64 only.
  `volume-atlas` joined the `visualize` allowlist in the same change.
- **The template is `hrrr-smoke-volume`.** One HRRR cycle every six
  hours, f01–f18 (open question 3), three hours after cycle time: on
  20 December the 18Z cycle's f18 landed 1 h 18 min after it. Two
  products per hour: `wrfsfcf` for the companion's column total
  (`COLMD`, one record) and `wrfnatf` for the volume (`MASSDEN` on
  the native levels, their `HGT`, the surface height and the 8 m
  record). Both halves take their colors from the node's smoke palette
  (YlOrBr, `public/assets/palettes/smoke-organic-matter.json`), inline,
  on different scales and with its alpha used differently: the opacity
  of the 2D map (blank under about 16.5 mg m-2, faded in up to about
  81), only a gate on the volume, whose opacity follows the value. The
  dataset's dates come from a closing `scan-frames` over the
  companion's frames, not from `{{valid_iso}}`, which the runner works
  out again at publish and which names the next cycle when a cycle
  boundary falls between the run's start and its publish. The box
  is −135 to −60, 21 to 53, the RRFS CONUS datasets' box, which
  contains HRRR's grid; `--extent` and `reproject`'s `dst-bounds` name
  it in different orders, and a test holds them equal.
- **The scales are the maintainer's.** The volume runs 0 to
  100 µg m-3 (§4c). The companion runs 0 to 350 mg m-2, chosen on
  21 December from a fire-season study sampled as §4c's was (one HRRR
  hour a day, June to September 2025 and 2026, the whole domain,
  zeros included): the pooled 99.9th percentile is 325 mg m-2 (2025
  247, 2026 407); at 350, 0.087% of values clip and the heaviest hour
  (16 July 2026) 2.7%, and a code is 1.4 mg m-2. It is written as
  0.00035 kg m-2, HRRR's own unit, because zyra's `heatmap` does not
  rescale units. Viewers read mg m-2 regardless: the client restates
  the range in readable units (`toDisplayUnits`), so a clipped column
  reads "at least 349.3 mg m-2". A `--scale-factor` for `heatmap`
  would change only the stored sidecar.
- **Proven on two real hours.** The template, cut to f01–f02 of the
  20 December 18Z cycle, ran through zyra 0.1.57's pipeline runner
  (29 s for the volume, 273 MB fetched) and the runner's own checks
  (`prepareVolume`, `checkVolumeAgainstRow`) on a draft row. The
  volume's scale declares `dataMinLuma` 1, as the gate above asks; the
  companion's does not (next bullet). The
  same check refused `playback_fps` 4, the RRFS datasets' rate,
  because 4 does not divide 30: a volume dataset takes a rate that
  does (5 plays the 18 hours in 3.6 s), set by hand since both halves
  publish as frames.
- **The companion has no no-data band.** `reproject` fills the 27% of
  the box outside HRRR's grid with 0, and `heatmap` writes no-data as
  code 0 beside `vmin` with no `dataMinLuma`, so those cells read
  "less than 16.5 mg m-2, not colored, or no data" (4e-2), and where
  the encode moves them to codes 1 or 2, the same without the hedge,
  an amount over the Pacific where HRRR has no grid. The gate's
  no-data band therefore held for the volume and not for the 2D map
  until 4f-2 gave the companion one (below).
- **A column total hides a shallow layer.** On the two test hours the
  volume drew about 1,200 columns where the companion stays under its
  16.5 mg m-2 band, 16 to 26 of them with 35.5 µg m-3 or more at 8 m.
  An installation that shows the volume on the control window and the
  companion on a sphere shows both at once, so the description says so,
  and the fire-season sample should count how often it happens before
  the dataset goes live.
- **The cleared description goes in the workflow, not the form.**
  Every run PATCHes every field of the metadata template onto the
  dataset, so a title or abstract typed into the dataset form is
  replaced at the next run; the text that clears goes into the
  workflow's metadata template.
- **`playback_fps` is set by hand.** A metadata template cannot set it
  (`/validate` refuses the field, though `checkVolumeAgainstRow` would
  honor one), and nothing in the portal tells a publisher a volume
  needs a rate that divides 30; unset, the 18 hours play in 0.6 s. A
  follow-up: allow the field in templates, or warn in the volume
  checklist.
- **Not settled here:** the description, which the gate sends past
  the Meteorologist and the Communications Clearance Officer (the
  Science Communicator also suggested saying that HRRR emits smoke
  only from fires satellites have detected, for the Meteorologist to
  check); the step tiers; the companion's no-data band (4f-2); and the
  dispatched run on a preview node that §4c's gate asks for, with its
  wall time and bytes for open question 3. The node's
  `ZYRA_SCHEDULER_IMAGE` variable, when set, overrides the pinned
  image and must name 0.1.57 or later (0.1.58 since 4f-2).

#### As built (4f-2)

The companion's no-data band: outside HRRR's domain the 2D map now
reads "No data", as the volume does, and a cell the model puts at 0
reads 0 rather than "…, or no data". And the ground under a revealed
volume: base imagery, without the Earth's day and night or clouds.

- **Zyra 0.1.58** adds `heatmap --data-min-luma N` (NOAA-GSL/zyra
  #388, with the GDAL mask fix in #390, released in #389): with
  `--data-encoded`, NaN, masked and GeoTIFF-nodata cells write code 0,
  `vmin` to `vmax` map onto N to 255, codes below N mean no data, and
  the sidecar declares `dataMinLuma` N. A palette's `transparentRange`
  stays in the sidecar only where `ceil(transparentRange × 255)` equals
  the band, since `parseColorScale` refuses the sidecar otherwise;
  elsewhere it is left out, as `volume-atlas` leaves it out, and the
  stops' alpha still hides the faint codes. `zyra-run.yml` pins that
  image by digest (`sha256:573a24da…`, whose zyra reports 0.1.58, built
  from bc483a9).
- **The template turns it on.** `reproject` takes `dst-nodata: 'nan'`
  (quoted: a bare YAML `.nan` is a number that JSON writes as null,
  which Zyra's runner drops, so the fill would go back to 0 unnoticed),
  so the 27% of the box outside HRRR's grid arrives as missing rather
  than as 0, and `heatmap` takes `data-min-luma: 8`. In the frames code
  0 is exactly the NaN cells and the data starts at the band (checked
  on 20 December 18Z f01); `parseColorScale` accepts the sidecar, and
  `readCode` reads codes 0 to 7 as no data, 8 as 0 mg m-2 and 255 as
  "at least 349.3".
- **Why 8 codes, not 1.** Two real cycles, f01 to f18 each (16 July
  2026 06Z, the smokiest of the fire-season sample, and 20 August 12Z,
  a typical one), went through zyra 0.1.58 and the transcode's own
  x264 settings for a data-encoded rung (`buildFfmpegArgs`: main, CRF
  18, 25 Mb/s cap, 5 fps held to 30, one GOP), decoded by ffmpeg. The
  cap never bound (2.6 to 3.7 Mb/s). Per frame, of 2.29 million cells
  outside the grid and 6.09 million inside (July / August):

  | band | outside the grid, read as data | of those, a positive amount | data inside (mostly clean air), read "No data" |
  |---|---|---|---|
  | 1 | 3,484 / 2,629 | 532 / 211, up to 84 mg m-2 | 925 / 1,313 |
  | 4 | 82 / 13 | 82 / 13 | 1.39 / 1.37 million: every cell at `vmin` |
  | 8 | 13 / 2 | 8 / 1, up to 77 mg m-2 | 1,651 / 2,379 |

  At 1, the codec's ringing along the grid's edge lifts thousands of
  empty cells a frame into readings, a few hundred of them an amount of
  smoke where HRRR has no grid: the gate's "compression cannot carry
  absence into codes that read as data" would not hold. At 8 that falls
  to a handful. The price is the opposite error about 1.8 times as
  often, cells inside coming back under the band's end and reading "No
  data": 0.03 to 0.04% of the domain, about 90% of them clean air and
  the rest faint smoke under about 21 mg m-2, about 60% within 2 px of
  the grid's edge and the rest scattered far from it, where the codec
  moves a near-zero cell down a code. Those are drawn clear, as they
  were; of the cells outside that read as data, a handful a run land high
  enough to draw in color (21 cells summed over July's 108 frames, 9
  over August's). Band 4 shows the rule the
  choice has to keep: the untagged transcode squeezes 256 codes through
  limited range's 219 levels and back, and the 36 codes that do not
  survive (4, 11, 18, …: the 220/256 of
  [`DATA_ENCODED_VIDEO_PLAN.md`](DATA_ENCODED_VIDEO_PLAN.md) §Encoder)
  include 4, so every cell at `vmin` read "No data". 1 and 8 survive. 8
  is also the default of `scripts/encode-geotiff-sequence.ts`, chosen
  there because the codec moves codes by a step or so (that script tags
  full range, so it has no squeeze). The volume keeps 1: it encodes at
  CRF 12, its pick reads the most visible voxel, and its sidecar is its
  own.
- **The palette needs no change.** Zyra writes a data-encoded
  sidecar's stops over `vmin` to `vmax` whatever the band, and
  `buildColorScaleLut` stretches them over the data codes, so a
  palette's transparent run is an amount of smoke, not a count of
  codes. With the node palette the 2D map starts drawing at 17.0 mg m-2
  and reaches full opacity at 82.2 (before 4f-2, with no band: 17.8 and
  81.0). Both halves keep the node palette.
- **What the readout loses.** Without `transparentRange`, codes 8 to 19
  (0 to about 16 mg m-2) read as a number over a cell drawn clear,
  where 4e-2 said "less than 16.5 mg m-2, not colored". On the 2D map
  that is most of the domain on most days, so hover will often give an
  amount over an empty cell; the volume makes the same trade, but its
  pick avoids faint voxels. `readCode` could flag faint codes from the
  stops' alpha ("8 mg m-2, not colored"): a follow-up before go-live.
- **Still for the 4f gate.** The counts above are ffmpeg's decode, not
  a browser's: code 8 has to come back exact on the device gates, and
  the Quest reads 214 of 256 codes exact without a record of which six
  more it misses (`npm run check:luma-range` measures each code). No
  data and clean air both draw clear, so HRRR's domain edge does not
  show and smoke beyond it, from Canadian fires for example, looks like
  clean air; the description should say so, for the Science
  Communicator and the Communications Clearance Officer.
- **A colorbar follow-up the band makes larger.** The colorbar names
  its minimum from `valueAtPosition(…, 0)`, which is `lumaToValue(0)`
  (`src/ui/colorbarUI.ts`), so a screen reader hears about −11 mg m-2
  at band 8 (−1.4 at band 1; anything encoded at
  `scripts/encode-geotiff-sequence.ts`'s default band does the same). Its ticks are right. The name should start at the
  band's end or at `vmin`, with the Section 508 Accessibility
  Specialist; pre-existing, not changed here.
- **The ground under a volume is plain imagery.** As 4d built it, a
  revealed volume brought back the whole Earth (`enableSunLighting`):
  day and night by today's clock, city lights, sun glint and the live
  cloud feed (`clouds_8192.jpg`, rewritten about every 10 minutes).
  None of that is drawn under any other dataset, and under a forecast
  it misleads: the terminator and the clouds are the viewer's present,
  not the frame's valid hour, so a July case study showed December's
  sky, and pale cloud reads as thin smoke. The maintainer asked (21
  December 2026, from a run of a July 2026 case study) for them off
  "just like when every other type of dataset is loaded".
  `MapRenderer.showVolumeGround` now clears the 2D map and its probe,
  keeps the earth layer hidden and shows the base imagery, as around a
  regional dataset. The volume has a layer of its own, so it draws the
  same. The dev fixture (`?volumeFixture`, no dataset) keeps the full
  Earth. VR is unaffected: it draws no published volume
  (`getPanelVolume` returns none for one with a stream), so it shows
  the companion as a dataset, which already hides the Earth's effects.
  A tour step that turns day and night on still brings them back under
  a volume, as it clears a 2D dataset; that is older than this. No test
  reaches `revealDatasetVolume`'s call: the renderer's half is tested,
  the wiring was checked by hand.

#### As built (4f-3)

A playing volume on an iPhone, and a readout to find out why it did
not play. The maintainer ran the July 2026 case study on an iPhone (21
December 2026), in Safari and in Chrome, which on iOS is the same
engine: pressing play moved the time label and never the volume.
Desktop played it.

- **What the symptom rules in and out.** A paused or stuck atlas
  falls behind the clock, and the correction seeks it every few tenths
  of a second; each landing offers a frame, so that volume would be
  jerky, not frozen. A frozen one means the atlas kept time and no new
  picture got through: no frame callback while it played (seeks still
  land, which is how the first timestep showed), or pictures that did
  not change. Not reproduced: no WebKit build here plays a Media Source
  stream through AVFoundation, so everything below is read from
  WebKit's source and bug tracker.
- **Why WebKit might be silent was not settled**, and the readout
  then showed it was not silent (below). On WebKit of
  September 2024 (iOS 18.0 to 18.3) the Media Source player's frame
  callback read the display layer's last drawn frame, which "will
  always return null if the video image didn't actually get rendered"
  (WebKit 282797, fixed in November 2024 for the WebM player only), and
  `HLSService` hides its element as a 1 px box at −1 px. From mid-2025
  (the iOS 26 base, and on main) the player decodes Media Source video
  itself on ARM and calls back whether or not a layer draws, and since
  April 2026 (iOS 27) its viewport check counts that box as on screen,
  so the reason a current iPhone would be silent is open. The other
  live candidate is an atlas decoded slower than real time, two 4K
  streams at once, where late frames are dropped unshown while
  `currentTime` runs on; that freezes the picture the same way, and
  reading at the animation frame cannot fix it. An invisible-autoplay
  rule does not apply (it covers only elements with the `autoplay`
  attribute), and a refused `play()` already ends the stream as
  `blocked`. Phase 0's iPhone runs called back because their page
  played a plain MP4 (`scripts/volume-spike/march.html`) through another
  player; the 4d plan named the gap ("the delivery path is not measured
  on a device").
- **Reading at the animation frame** (on WebKit now from the start,
  below; elsewhere as first built). Once the atlas has played
  `FRAME_CALLBACK_SILENCE_S` (0.5 s, fifteen output frames) of its own
  media time with no callback, the stream cancels its callback and
  reads the atlas at each animation frame for the rest of its life,
  offering the frame `currentTime` falls in (`polledAtlasFrame`) and
  steering as a callback would. The callback has to go: while one is
  pending, WebKit's upload returns the frame gathered for it
  (`MediaPlayerPrivateRemote::videoFrameForCurrentTime`), so a callback
  that never comes would give every read the first picture. The
  silence counts only media time the atlas played while neither it nor
  the clock was paused, seeking or held (a VR session, a hidden page, a
  clock short of data), and not a seek's jump, so an engine that calls
  back does not enter it. For the same pin, a callback is asked for only
  while the clock plays: a paused volume is assembled by seeks, offered
  as each lands, and a pending callback would pin those uploads too
  (review found the first cut left one pending from load). The cancel
  stops WebKit's gathering in both processes
  (`HTMLVideoElement::cancelVideoFrameCallback` to
  `stopVideoFrameMetadataGathering`), so later uploads read the frame
  for the current time. On WebKit before the player decoded Media Source
  video itself (iOS 18.0 to 18.3), that read comes from a display layer
  that drew nothing and stays stale, so there it helps only if the
  callback was the only problem.
- **Which frame it offers.** `currentTime` runs ahead of the decoded
  picture by the decode, and in WebKit it is extrapolated from the GPU
  process's clock, so the read waits until the middle of an atlas
  frame's held copies (`floor(H/2)` in, where `atlasFrameTime` aims a
  seek). HRRR holds each frame six copies (5 fps), so the volume changes
  0.1 s after the label. With one copy a frame there is no margin. On
  `F > 1` the assembly's header check refuses a frame that is not the
  one named; on `F = 1` nothing can tell a stale picture from a fresh
  one, so a volume whose uploads do not change would still look caught
  up to the stall rule. The wait has a cost the stall rule has to allow
  for: the globe shows each timestep half a frame's copies after the
  atlas enters it, so an atlas a little behind the clock (HRRR: more
  than a tenth of a second) would never match the clock's timestep.
  While reading at the animation frame, the rule also counts the
  timestep the clock was in that long ago as shown. The wait stays on
  `F > 1` too, where an early read would be refused and offered again,
  each one a 4K upload. Below `H = 4` the margin is thin (one copy has
  none), and a 30 Hz animation frame (Low Power Mode) can fall between
  two reads.
- **A volume whose seeks hang now gives way.** The stall count
  restarted at every seek and pause of the clock, its loop included,
  and HRRR's eighteen hours at five a second last 3.6 s against a
  four-second limit, so the rule could never fire on this dataset. The
  count now adds up the clock's playing while the globe shows another
  timestep. The globe showing the clock's timestep ends it if some
  timestep completed since it began (an atlas running a little ahead
  completes each one just before the clock enters it, so the
  completion seldom matches by itself; the first rework missed this and
  called smooth playback stalled after 10 to 70 s). The clock's pause, a
  wait for data and a held atlas clear it on the same condition, so a
  volume that shows nothing new carries it across the loop (a pause at
  the end, then a seek to the start; `playbackController` calls `play()`
  in the same task, so that seek's event finds the clock playing and is
  told from a scrub by the pause just before it, in its last timestep
  or the loop's last 0.05 s, whichever is wider, and played on by hand
  is a scrub again; Copilot caught this after the first iPhone fix) and
  is called stalled within about
  two loops, and the clock passing the timestep the globe is stuck on
  clears nothing. A seek of the playing clock (a scrub) and the page
  showing again start it again: each forces the atlas to seek, which
  lands behind by its cost, and carrying the count across them called
  repeated scrubs of a two-frame atlas stalled. What this catches on
  HRRR (`F = 1`) is narrower than it sounds: every picture offered
  completes a timestep by its index, so stale pictures, and seeks that
  land with no new picture, look caught up. It catches a volume whose
  offers stop, which on HRRR means seeks that never land (the
  `ManagedMediaSource` freeze below). (A first cut capped the limit at
  three quarters of the clock; review found it failed healthy loops
  whose seeks grew costly and missed volumes stuck mid-loop.) A sibling
  panel's restart comes from the primary's (`seekSiblingsToDate`), not
  a pause of its own at its end, so there it still counts as a scrub:
  a frozen sibling volume on a short clock may never be called stalled.
- **The limit grows with what seeks cost.** A seek is aimed ahead by
  the last seek's cost, so a seek costlier than the last lands behind by
  the difference, and the rate trim, a quarter faster at most, takes
  four times that gap of the clock's playing to close it, all counted.
  With a fixed four seconds, one 0.9 s seek after a scrub, or a 0.2 s
  one at a tour's rate of four, called healthy playback stalled (both
  predate 4f-3). The limit is now eight times the last correction
  seek's cost in the clock's media time when that is more, up to 20 s
  (`playingStallLimitS`), so a seek measured long once cannot excuse a
  frozen volume for minutes.
- **The readout.** `?volumeDebug` in the address puts the stream's
  counts and both elements' state on screen twice a second
  (`volumeDebugHud.ts`): the callbacks' total and rate (the rate is 0
  by construction once reads at the animation frame begin), offers and
  completed timesteps a second, whether it reads at the animation frame,
  the animation frame's own rate, the stall count and limit, the
  timestep shown against the clock's, the seeks and what the last cost,
  and decoded and dropped frames for each element. It sits under the
  top controls (off the play button and the info panel, under every
  dialog), wraps rather than cuts a long failure line, names the panel,
  and when a stream goes keeps its last reading marked stopped. The
  next iPhone run is a screenshot of it, read in this order: the reads
  mode; the atlas's decoded frames a second and dropped, averaged over
  several screenshots, since WebKit pushes that count on its own
  interval and `totalVideoFrames` there counts frames decoded or
  skipped, not shown; the seeks; and whether the volume visibly moves
  between two screenshots a second apart, the only test of a stale
  picture on `F = 1`. "Animation frame" with the volume moving
  confirms the silent callback; dropped frames climbing on the atlas
  between screenshots where seeks did not change says the decode is
  behind, which polling cannot fix and the stall rule will not catch on
  `F = 1`; "animation frame" with the volume still frozen says the
  uploads are stale even after the cancel. One inference not checked on
  a device: `datasetLoader` waits for a frame callback on the companion
  with no deadline, so if the companion loaded on the iPhone, WebKit
  called back at least once for an element hidden the same way, which
  points at something about the atlas (its decode rate) rather than the
  viewport.
- **What the first readout showed.** Not a silent engine. The
  maintainer's screenshot (21 December 2026, the clock paused after a
  loop) read 491 callbacks, reads "frame callback", the timestep shown
  equal to the clock's (`shown 18 clock 18`, last offer `copy+`), eight
  seeks at 0.13 s, the animation frame at 59.5 a second, no failure,
  and a volume that never moved. So callbacks arrived at the full rate,
  each completed a timestep by its index (`F = 1`, where `copy+` says
  nothing of the pixels), and the picture uploaded did not change. The
  silent-callback theory was wrong; its path stays for an engine that
  is silent. Why the picture froze is not settled, and two readings of
  WebKit's source disagree. One: the pin above, which the first cut
  treated only as the hazard of a callback that never comes. The stream
  asked for the next callback from inside each one, so one was always
  pending and WebKit never stopped gathering
  (`requestVideoFrameCallback` starts it on an empty queue, and
  `serviceRequestVideoFrameCallbacks` stops it only if the queue is
  empty after the callbacks ran); while it gathers, the WebContent side
  returns the frame gathered with the callback's metadata and the GPU
  side's `videoFrameForCurrentTime` skips `updateLastVideoFrame`. Two
  (the Video Streaming Engineer's review): on WebKit main that gathered
  frame is replaced at every push, one per displayed frame, so an upload
  inside a callback gets the frame it names; but a player that is not
  decoding frames itself takes its callbacks from a 60 Hz time observer,
  with the playback clock's time and whatever buffer a layer-less
  element last drew, which fits the readout exactly and would freeze an
  animation-frame read too. What did draw on the iPhone is the guide:
  the paused volume's first timestep, and the companion, which gets one
  callback at load (`datasetLoader`) and then an upload each animation
  frame with none pending. On WebKit main a Media Source player asked
  for a callback switches to decoding frames itself and stays so (the
  default on ARM there already), which may be what that one callback
  buys the companion on an older iPhone.
- **Apple's WebKit does what the companion does.** `isAppleWebKit`
  (WebKit in the user agent, an iPhone, iPad, iPod or Mac, and neither
  Chrome nor Chromium: every iOS and iPadOS browser, Safari, a WebKit
  webview on a Mac; not Blink, whose user agent names WebKit too, and
  not WebKitGTK or WPE, whose media path is GStreamer and which keeps
  the callback and its silence fallback) makes the stream ask for one
  frame callback at load, after the first frame (`primeFrameCallback`:
  play, one callback or a second's wait, pause again), then read the
  atlas at each animation frame from its first and never ask for a
  callback while it follows, by the rules above. Under the first reading
  that removes the pin; under the second, the load callback is the
  companion's. macOS Safari is in on the strength of the shared Cocoa
  code, not a measurement. What it costs an engine that would have
  called back is the read's wait, half a frame's copies (0.1 s on HRRR),
  and the load callback's frame. The readout says which path a stream is
  on and how its load callback went: "animation frame (WebKit, load
  callback fired)", or "(after 0.52 s silent)". An Apple engine that
  claims Chrome would take the callback path, where on `F = 1` the stall
  rule cannot see a frozen picture.
- **The picture line.** On `F = 1` the readout could not say whether
  the picture changed, so it now draws the atlas into a 32 by 16 canvas
  at each refresh and hashes it (`picture <hash>, new in n of m looks`,
  over the last eight looks). WebKit's 2D draw of a video and the
  atlas's `RED` upload both call `nativeImageForCurrentTime`, as the
  source reads, so a playing atlas whose picture is never new is stale
  at the element, and one whose picture changes under a still volume
  points at the upload or the pass. It must be read while the atlas
  plays; a paused one has nothing new to show. The next iPhone run
  reads it in that order: does the volume move; if not, the picture
  line while playing; if that is not new either, the remaining
  candidates are the display-layer path above (the load callback did
  not switch the player) and an atlas decoded slower than real time
  (the dropped count). The draw converts a whole 4K frame twice a
  second (about 32 MB through the GPU process on iOS), which only
  `?volumeDebug` pays and which can nudge the counts beside it. The
  canvas is CPU-backed (`willReadFrequently`), which also keeps WebKit
  off the accelerated draw that marks the element visible for a canvas.
  Not checked: a `seeked` offer with no frame decoded yet would upload
  the picture from before the seek under the new index, which `F = 1`
  cannot catch; paused assembly drew on the iPhone, so it is rare if
  real.
- **The second iPhone run: it plays.** The maintainer ran ba111a5's
  preview on the same iPhone (21 December 2026, 21:32Z) and the volume
  moved. Two screenshots while playing read reads "animation frame
  (WebKit)", no callbacks while following, offers and completed
  timesteps 5.4 and 6.0 a second (every atlas frame at 5 fps), the
  picture new in 6 of 7 and 4 of 7 looks, the timestep shown one behind
  the clock's (the read's wait, about 0.1 s), seeks at 0.02 to 0.05 s,
  no stall, no failure. In one run the load callback fired, in the
  other it timed out, and the volume moved in both, so what fixed it on
  that iPhone is reading with no callback pending, which favors the
  first reading above over the second there; the load callback stays as
  cheap insurance for a player that is not decoding frames itself (an
  older iPhone), unmeasured. Open: the page drew at 18.1 and 29.0
  animation frames a second while playing, against 59.5 with the clock
  paused on the old path. Part of that is the readout's own picture
  draw (a 4K conversion twice a second, synchronous through the GPU
  process) and part is the atlas's software upload (`RED`, five 4K
  frames a second); the two are not separated, and the phone's frame
  rate belongs to 4f's device step-tier gate.
- **hls.js 1.6.19.** It carries a workaround (hls.js #7984) for an
  iOS and macOS 27 regression in `ManagedMediaSource`: after
  `endstreaming`, a seek outside the buffered range never fires
  `startstreaming`, and playback stays frozen (WebKit 326390, reported
  on 27.0.1, still open). `ManagedMediaSource` is the path hls.js takes
  on iOS 17.1 and later; the lock held 1.6.15.
- **Not built.** The atlas's upload is `texSubImage2D` into a `RED`
  texture, which WebKit's GPU video copy does not take, so each one goes
  through a software readback the companion's RGBA upload avoids; its
  cost on a phone is unmeasured (Phase 0's 24 ms at 4K came from the
  spike's own path). Moving the atlas into the viewport (1 px,
  transparent) is a cheap test if the readout shows callbacks still
  silent, not a fix to rely on. `volumeDecodable` asks
  `mediaCapabilities` about `media-source`, which WebKit 309965 says is
  not a reliable question on an iPhone, where Media Source means
  `ManagedMediaSource`; this one passed it.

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

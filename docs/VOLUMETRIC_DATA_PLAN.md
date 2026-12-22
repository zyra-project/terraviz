# Volumetric data: packed vertical levels, raymarched on the globe

**Status: draft for review; Phase 1 built, Phase 2 built to 2f,
Phases 3a and 3b built (the volume in a headset, and its Heights and
Opacity buttons there; not yet timed on one).** A
volume draws on the globe, flat or in VR, only over a synthetic fixture
behind the dev server; no volume dataset can be published yet. This plan proposes
carrying a 3D gridded field (smoke first) as a stack of vertical
levels packed into **one data-encoded video frame**, putting it back
together in the browser as a **spherical shell**, and **raymarching**
that shell, with a vertical exaggeration the viewer can change while
it plays. It covers both the flat-screen globe, tilted, and VR/AR.
The maintainer settled the plan's open questions on 3 December 2026
([§Decisions taken](#decisions-taken)). Phase 0's offline half reported
the same day ([§Phase 0 results](#phase-0-results)): seams and pressure
pass. The review items that followed were settled the same day too:
volumes encode at CRF 12, the engineering choices are confirmed, and
whether a dataset goes native waits on Phase 0's device timing, which
the maintainer will read.

**Last reviewed:** 2026-12-03 (first draft, from desk reading of the
render paths plus HRRR native- and pressure-level inventories, the RRFS
retrospective inventory and a GEFS-Aerosols listing read off the open
buckets; open questions settled the same day; Phase 0's offline
measurements folded in the same day; Phase 1 built and its review items
settled the same day).
**Revisit when:** Phase 3's half-resolution volume pass is timed in the
real VR scene (Phase 0's device runs reported: the iPhone 12 and 14
December 2026, the Quest 3's 2D window, desktop Chrome and the Quest 3
in stereo 14 December 2026); a first 3D source other
than HRRR is chosen, RRFS above all, which is to replace HRRR once its
3D smoke can be fetched from CI; the HEVC 8192×4096 rung
([`DATA_ENCODED_RESOLUTION_PLAN.md`](DATA_ENCODED_RESOLUTION_PLAN.md)
Phase 1) lands, since the volume's target frame depends on it; a
frame shape beyond 8192×4096 and 4096×2048 is measured across the
matrix, since the packing planner may only use measured shapes; VR
terrain displacement is built; any decision under §Decisions taken
changes.

Companion to [`DATA_ENCODED_VIDEO_PLAN.md`](DATA_ENCODED_VIDEO_PLAN.md),
whose contract (luma *is* the normalised value, palette and scale in a
sidecar) this extends from one level to many. Also leans on
[`DATA_ENCODED_RESOLUTION_PLAN.md`](DATA_ENCODED_RESOLUTION_PLAN.md)
(the frame-size and decode ceilings), [`DATA_ANALYSIS_PLAN.md`](DATA_ANALYSIS_PLAN.md)
(snapshot, transect, profile charts) and
[`VR_INVESTIGATION_PLAN.md`](VR_INVESTIGATION_PLAN.md) (the immersive
renderer).

---

## Context

### The reference

The example video is a Quest passthrough AR capture. A regional map
of North America sits on a tabletop with heavily exaggerated terrain,
and wildfire smoke rises from the Pacific Northwest and California as
lit, fluffy volumes tens of centimetres tall. Three things about it
matter here, because TerraViz does none of them today:

- **It is a volume, not a surface.** You can see plumes from the side
  and walk around them. Every TerraViz dataset is a texture on a
  sphere.
- **The height is wildly exaggerated.** At true scale on TerraViz's
  0.5 m VR globe, a 10 km smoke column is **0.78 mm** tall
  (0.5 × 10 / 6371). Nothing volumetric is visible at 1×. Exaggeration
  is required, not decoration.
- **The terrain is exaggerated too, and the smoke sits on it.** The
  2D globe has MapLibre terrain at a fixed 5× (`mapRenderer.ts`,
  `setTerrain({ exaggeration: 5 })`). **The VR globe has no terrain at
  all**: `photorealEarth.ts` draws a smooth sphere. The video is
  therefore not TerraViz's VR view, and matching its terrain is
  separate work (§Non-goals).

The video comes from a commercial product built on TerraViz. None of
its code or format is available to this project, and none is assumed.
It is a picture of the goal, and the design here is independent (the
maintainer's answer, 3 December 2026).

### What already exists to build on

- **The data-encoded contract.** Frames are grayscale, luma is the
  value normalised against a fixed `vmin`/`vmax`, and the palette is a
  256×1 LUT the shader samples (`src/types/color-scale.ts`). The
  transport is measured end to end: full-range tags, `flags=neighbor`,
  one rendition, within one code on every browser tested.
- **Raymarching on both renderers, already sharing GLSL.** The
  atmosphere is a bounded raymarch on the 2D globe
  (`earthTileLayer.ts`, the "Tier-2" atmosphere pass) and on the VR
  globe (`photorealEarth.ts`'s atmosphere shell). Both inject the same
  `ATMOSPHERE_GLSL_*` blocks from `atmosphereConstants.ts`. The 2D
  side already recovers the camera position from MapLibre's matrix
  (`computeCameraWorldPosFromMatrix`), which is the piece a volume
  march needs and MapLibre does not provide.
- **Tilt on the flat screen.** The 2D map allows `maxPitch: 85`. A
  volume wrapped around the globe and seen at a tilt needs no new
  camera.
- **A ceiling that is measured, not guessed.** 8192×4096 is the
  largest frame that decodes everywhere tested (in HEVC), and it is
  also exactly the Quest's `MAX_TEXTURE_SIZE`. A timestep has to fit
  in one frame of that size, or a few.

### The idea, in one paragraph

Resample the 3D field onto a fixed set of heights. Cut each height
into a tile of the field over the dataset's bounding box. Tile those
into one grayscale frame, the **volume atlas**, and send it through
the existing data-encoded video path unchanged. In the browser, draw
a shell between the ground and the top level. For each pixel, march
a ray through the shell. At each step, work out the height and
lat/lon, read the two adjacent level tiles, interpolate, run the
value through the palette, and accumulate colour and opacity. The
vertical exaggeration is a single uniform. It changes the shell's
thickness and how true height maps to radius, and needs no
re-encode.

---

## Decisions taken

- **Both surfaces are first-class: the flat-screen globe (tilted) and
  VR/AR.** Neither is a port of the other. One raymarch core
  (§Part 3) is shared, the way the atmosphere already is.
- **Levels travel packed into one video stream.** One decoder and one
  clock. Levels can never drift apart in time, which tiles played as
  separate streams could (`DATA_ENCODED_VIDEO_PLAN.md` §Why the frame
  is 4096×2048 explains why lockstep playback across elements is fatal
  for one field).
- **Packing is planned per dataset, aiming at native horizontal
  resolution.** Tile size follows the dataset's bounding box and grid
  spacing, and a timestep may span more than one frame when one frame
  can't hold it (§Part 1).
- **The first dataset publishes near-native, one frame per timestep;
  Phase 0 measures native.** The maintainer's decision, 3 December 2026.
  Over CONUS on HEVC 8K that is 2048×1024 tiles, within about 25% of
  HRRR's 3 km. The format and client are still built for several
  frames per timestep. Phase 0's `F = 2` measurements decide whether a
  later dataset, or a republish of this one, goes native. Offline,
  native costs about a fifth more bitrate at equal error; the device
  cost of its second frame is still owed
  ([§Phase 0 results](#phase-0-results)).
  **Superseded for the first dataset, 14 December 2026:** the maintainer
  chose to ship it at 4096×2048 H.264 (1024×512 tiles, about
  6.5 × 7.2 km) rather than wait for HEVC delivery, after the iPhone run
  measured 8K playing at 5–7 fps against 16–20 at 4K. Near-native at 8K
  follows per dataset once HEVC delivery lands
  ([`VOLUMETRIC_PHASE4_PLAN.md`](VOLUMETRIC_PHASE4_PLAN.md), open
  question 1).
- **Vertical exaggeration is live and client-side.** A uniform, not a
  publish setting.

The rest were settled by the maintainer on 3 December 2026, answering
§Open questions:

- **The first dataset is HRRR 3D smoke; RRFS replaces it when it
  can.** RRFS was the first choice, but its open bucket holds only
  2023 retrospective runs, and their smoke is all 2D (§Part 2). HRRR
  has the same 3 km grid over a similar domain, so Phase 0 and the
  first publish run on HRRR. The switch to RRFS comes once its 3D
  smoke can be fetched from CI.
- **The default look is "data".** Palette-coloured, so values stay
  legible and the palette can be changed. The lit "natural" look comes
  later (§Part 3).
- **VR shows the volume on the globe**, with a fly to the region on
  load. No tabletop: the flat screen and VR share one geometry
  (§Part 5).
- **The 2D companion is the column total** (mass per area, e.g.
  `mg m-2`). It is a standard product with readable units, published
  by HRRR and RRFS alike (§Part 1, The wire).
- **Heights are stored above ground**, with a static surface-elevation
  tile. The readout gives heights both above ground and above sea
  level (§Part 1).
- **Pressure in the readout is optional per dataset.** It costs two of
  sixteen slots, and the publisher decides whether it is worth them
  (§Part 1).
- **The standard atmosphere is refused unless the publisher opts in**,
  and heights placed by it are labelled approximate on every surface
  (§Part 2).

After Phase 0's offline results and Phase 1, the maintainer settled
the items left for review, also on 3 December 2026:

- **Volumes encode at CRF 12; 2D is unchanged.** Near-native at CRF 12
  left 5.9% of smoke texels more than a code off and a 22-code worst
  texel, at 8.9 Mbps, against CRF 18's 16.9%, 58 codes and 4.9 Mbps,
  both at `playback_fps` 3 ([§Value error](#value-error)). The planner holds that tail at the
  dataset's own `playback_fps`, since one CRF does not give one tail at
  every cadence. Whether 2D data-encoded video tightens too is a
  separate decision, not taken here.
- **Native or near-native is decided on the device numbers.** The
  maintainer reads Phase 0's device runs (desktop Chrome, an iPhone, a
  Quest 3) and decides; no rule is fixed in advance. At CRF 12's error,
  native costs 11.1 against 8.9 Mbps; its real cost is the second frame.
- **Over steep terrain the readout labels pressure approximate.** No
  extra slots for full-resolution ratio tiles. The client holds the
  elevation tile at full resolution, so it can see where the surface
  under a ratio sample's footprint spans more than a threshold, and say
  so there. The threshold is set when the readout is built, from Phase
  0's worst columns (Mount Rainier's summit and a deep valley in
  southern British Columbia, beside surfaces a kilometre or more higher
  or lower; [§Carried pressure](#carried-pressure)).
- **A reader that meets a kind of volume it does not know shows the 2D
  companion.** On the wire, `projection`, `verticalDatum` and
  `heightSource` are typed as strings, so a schema-validating peer
  accepts a later `msl` datum or native grid. The parser is the closed
  gate: it refuses a value it does not know, and the dataset falls back
  (§The wire).
- **A breaking change ships as one rule: a `schema_version` bump with
  matching schema files at `/schema/v2/`.** The protocol README, the
  federation protocol and the backend plan's versioning section, which
  had described it three ways, now state it once.
- **The engineering choices below are confirmed.** They were proposals
  until this review; Phase 1 is built on them.

After Phase 2e the maintainer settled the fifteenth, on 12 December
2026:

- **A volume with no surface tile is drawn under 3D terrain, and its
  chip says so; Phase 4 refuses one at publish time.** The maintainer's
  decision, 12 December 2026 (open question 15). Its floor cannot
  follow the terrain, so it is drawn from sea level and its levels sit
  too low near mountains; the chip adds "drawn from sea level" so a
  screenshot carries it (Part 4). Refusing to draw it was rejected:
  with no 2D companion built, the smoke would vanish when terrain
  turned on, unexplained. zyra has the model's surface height, so the
  publish check leaves the chip's case to federated volumes and a
  surface block the parser drops.

## Engineering choices (confirmed 3 December 2026)

| Decision | Choice | Section |
|---|---|---|
| Frame and codec | **HEVC at 8192×4096**, riding the delivery work `DATA_ENCODED_RESOLUTION_PLAN.md` Phase 1 already scopes | §Part 1 |
| Packing | Luma tiles in a grid, gutters, tile pitch a multiple of 64, tile size planned per dataset | §Part 1 |
| More than one frame per timestep | Allowed up to 4, the parser's ceiling; levels **interleaved** across frames, so each frame alone is a complete, coarser volume | §Part 1 |
| Pressure and hybrid sources | Converted with the model's own geopotential height; hypsometric integration when that is missing | §Part 2 |
| Back-compat on the wire | `dataLink` stays a correct **2D** data-luma companion (the column total); the atlas rides an additive `volume` field | §Part 1 |
| Interpolation | Smooth for display, exact for readout | §Part 3 |
| Picking | A CPU mirror of the march, never MapLibre's surface unproject | §Part 6 |

---

## Non-goals

- **Chroma packing.** Putting three levels in R, G and B is the first
  idea everyone has, and
  [`DATA_ENCODED_VIDEO_PLAN.md`](DATA_ENCODED_VIDEO_PLAN.md) §Why the
  chroma planes aren't spare precision already explains why it fails:
  4:2:0 subsampling, a lossier codec path, `main` profile forbidding
  4:4:4, and RGB recovery folding luma error into the other planes.
  Every level goes in luma.
- **Volumes on the multi-monitor outputs.** A raymarch is drawn from
  one eye. Baked onto a physical sphere or an equirect unwrap, it
  looks right from exactly one vantage point. That is the reason
  specular and atmosphere shells are kept off those outputs
  (`MULTI_MONITOR_PLAN.md`). Outputs show the 2D companion (§Part 7).
- **Isosurfaces and meshing.** No marching cubes in v1. The raymarch
  shows soft, translucent structure, and a threshold slider on the
  transfer function covers the "show me the 50 µg m⁻³ shell" request
  without a second renderer.
- **Vector fields.** Wind arrows or streamlines through the volume
  would need a second variable. The chroma planes' one legitimate use
  (a quarter-resolution second field) is recorded upstream and needs
  its own design.
- **Interpolating between timesteps.** Same rule as every video
  dataset: the frame on screen is a model output frame.
- **VR terrain displacement.** The video's exaggerated terrain is a
  real feature, but separable. Above-ground heights (§Part 1) put
  smoke on the ground whether or not the ground is displaced.
- **Global high-resolution volumes.** At 4096×2048 a global tile is
  ~40 km per texel (table below). Regional fields are where this
  shines. Global coarse fields work, at low resolution, but there is no
  obvious open source yet: GEFS-Aerosols on NODD carries only its 2D
  `a2d` product (listing checked for the 2026-12-01 00z cycle).
- **Rendering in pressure coordinates.** A log-pressure vertical axis
  in the 3D view is how some meteorologists would like to see a
  column. It is not v1, because the shader would have to invert
  pressure-to-height per column at every step. The optional pressure
  slots (§Part 1) carry everything it would need, so it stays possible.

---

## Part 1 — The volume atlas

### Layout

A **C × R grid of tiles** in each frame. Each tile is one height level
of the field over the dataset's bounding box, in the same
equirectangular lat/lon extent every other TerraViz overlay uses. The
grid and tile size are planned per dataset (§Packing per dataset). In
the simplest case, one frame per timestep, tiles are ordered row-major
from the **top left**, with level 0 the lowest:

```
 ┌────────┬────────┬────────┬────────┐
 │ L0     │ L1     │ L2     │ L3     │   ← ground (above-ground level 0)
 ├────────┼────────┼────────┼────────┤
 │ L4     │ L5     │ L6     │ L7     │
 ├────────┼────────┼────────┼────────┤
 │ L8     │ L9     │ L10    │ L11    │
 ├────────┼────────┼────────┼────────┤
 │ L12    │ L13    │ L14    │ L15    │   ← top of the volume
 └────────┴────────┴────────┴────────┘
   one 4096×2048 frame, 16 tiles of 1024×512
```

Addresses are in **image space**: x right and y down from the frame's
first decoded row. That is the order a producer writes rows and the
order an unflipped `texSubImage2D` puts them in a texture, so a frame
texel in the sidecar is a texture texel in the client. Within a tile
the first row is the box's north edge, `datasetProbe`'s image-space V.
An earlier draft numbered slots from the bottom left, a picture of the
atmosphere. Phase 0's packer numbered them from the top, and Phase 1's
type (`src/types/volume-layout.ts`) follows the packer, since a
convention that disagreed with its own producer would be a bug waiting.

One `ColorScale` applies to **every** level. The normalisation must
be the same across levels for the same reason it must be the same
across frames: a per-level autoscale makes a luma code mean something
different at each height, and the vertical interpolation then blends
numbers on different scales.

### Seams: why gutters, and why 64

Tiles share a frame, so the codec doesn't know where one stops. Three
things can carry one level's values into its neighbour:

| Mechanism | Reach across a seam | Mitigation |
|---|---|---|
| Transform ringing | The whole transform block: 4×4 in H.264 `main`, **up to 32×32 in HEVC** | Tile pitch a multiple of **64** (HEVC's CTU), so no transform block spans two tiles |
| In-loop deblocking (+ SAO in HEVC) | Up to 3 px each side of a block edge | **Gutter** of replicated edge texels on every side, 8 px proposed |
| Bilinear sampling in the shader | Half a texel | Clamp tile UVs to the interior, half a texel inside the gutter |

Gutters hold **replicated edge texels, not no-data**. A hard edge from
data to zero costs bits and rings into the data. A replicated edge is
continuous, so the codec spends nothing there and the loop filters
smear copies of the edge into the gutter, not the neighbour into the
data. 512, 1024 and 2048 are all multiples of 64, so the shipped
frame sizes tile cleanly. Phase 0 measured the gutter against 0, 4
and 16 px: at 8 px seam texels are no worse than the rest on HEVC or
H.264, and without one H.264 carries errors of tens of codes across a
seam ([§Seam bleed against gutter
width](#seam-bleed-against-gutter-width)).

### The codec: HEVC at 8192×4096

H.265 (HEVC) at 8192×4096 is the better target for volumes, and by
more than it is for flat datasets.
[`DATA_ENCODED_RESOLUTION_PLAN.md`](DATA_ENCODED_RESOLUTION_PLAN.md)
has already measured most of what matters:

- **Four times the texels.** A volume spends texels on levels, so 4×
  is 4× the levels, or 2× the resolution on each axis, or native
  resolution at one or two frames per timestep instead of sixteen
  (§Packing per dataset, below).
- **It decodes everywhere tested.** Seven of seven browser/platform
  pairs decode the 8192×4096 HEVC rung at native size and round-trip
  values like the shipped rung: Windows and macOS Chrome, Windows and
  macOS Firefox, macOS and iOS Safari, Quest 3.
- **Hardware decode.** Consumer H.264 hardware stops at 4096×4096, so
  an 8K H.264 stream is software-decoded and copied on the CPU (~10 ms
  a frame measured on Windows Chrome at 7200 wide, the same on an
  integrated and a discrete GPU). HEVC at 8K is decoded in hardware on
  current silicon.
- **Better compression per bit**, which an atlas needs more than a
  single field: more edges, sixteen sets of plume boundaries, tile
  seams.
- **Its block structure is what the 64-px tile alignment above was
  built for.** HEVC's CTUs are 64×64 and its transforms reach 32×32.

The costs, also already scoped there:

- **Delivery is the work, not the encode.** Apple will not play HEVC
  in MPEG-TS, so HLS has to move to fMP4 segments, which breaks the
  content-addressed incremental segment cache. The cheaper route that
  plan recommends checking first, a **progressive MP4** for
  single-rendition data-encoded rows, suits volumes just as well.
  Volumes should ride that work, not fork it, and are a strong reason
  to do it.
- **8192 is the ceiling.** The Quest's `MAX_TEXTURE_SIZE` is exactly
  8192, as is macOS Firefox's. Nothing wider allocates on either, so
  there is no 16K route.
- **Memory.** An 8192×4096 RGBA8 texture is 128 MiB, heavy on a Quest.
- **Unmeasured:** mid-range Android.

So: **target HEVC at 8192×4096.** Phases 1–3 can be built and tested
on today's H.264 4096×2048 path with a coarser plan, because the
format reads its geometry from the sidecar and nothing in the client
cares which codec delivered the frame.

### What a frame holds (fixed grids, for orientation)

Example bounding box: HRRR's CONUS domain, roughly 21–53°N and
134–60°W (74° × 32°), with texel size measured at 37°N, the box's
middle latitude. 8 px gutters each side. These are uniform grids,
before any per-dataset planning:

| Frame | Grid | Slots | Tile | CONUS texel (E–W × N–S) | Global texel (equator) |
|---|---|---|---|---|---|
| 4096×2048 (H.264, shipped) | 2×2 | 4 | 2048×1024 | 3.2 × 3.5 km | 19.7 km |
| 4096×2048 | 4×4 | **16** | 1024×512 | **6.5 × 7.2 km** | 39.8 km |
| 4096×2048 | 8×4 | 32 | 512×512 | 13.3 × 7.2 km | — |
| 8192×4096 (HEVC rung) | 4×4 | **16** | 2048×1024 | **3.2 × 3.5 km** (≈ HRRR native) | 19.7 km |
| 8192×4096 | 8×8 | 64 | 1024×512 | 6.5 × 7.2 km | 39.8 km |

A slot is a tile. The surface-elevation tile takes one, and the
optional pressure tiles take two more (§Pressure, for the readout), so
a 4×4 grid holds 15 data levels, or 13 with pressure.

### Packing per dataset, at native resolution

A fixed grid either wastes texels on a small box or throws away
resolution on a large one. Native resolution depends on the bounding
box and the model's grid spacing, so the pipeline **plans the packing
for each dataset** and writes the plan into the sidecar. The client
reads any plan the parser accepts.

**The planner**, given the bounding box, the native grid spacing, the
target heights, the ancillary slots, and a frame size:

1. **Tile raster at native spacing.** Latitude spacing is the native
   spacing in degrees. Longitude spacing is chosen at the box's
   *equatorward* edge, where a degree of longitude is longest, so no
   latitude in the box gets coarser than native.
2. **Tile pitch** is the raster plus gutters, rounded up to 64 on each
   axis.
3. **Slots per frame**: the most pitches that fit, trying the tile both
   ways round. A transposed tile is a flag the shader reads; it costs
   one swizzle.
4. **Frames per timestep** `F = ceil((levels + ancillary) / slots)`.
5. **If `F` is too high**, the planner reports the options rather than
   choosing silently: a tighter bounding box, fewer levels, or
   *near-native* spacing that fits one frame. A publisher sees the plan
   before publishing, the way the portal already previews a sidecar.

**Only measured frame shapes.** The codec level allows other shapes
with the same pixel count (a taller 6144×5632 frame, say). Hardware
decoders sometimes cap width and height separately, though, and only
8192×4096 and 4096×2048 have been probed across the matrix. The
planner may only pick from a list of shapes that have been decoded on
every platform in the matrix, and the list grows by measurement.

**Worked example: HRRR over CONUS** (bbox above, native 3 km, 8 px
gutters). Native spacing at the box's southern edge needs a
2563×1186 raster, pitch 2624×1216:

| Plan | Frame | Slots per frame | 15 levels + elevation | + pressure (18 slots) |
|---|---|---|---|---|
| Native, equirect | 8192×4096 HEVC | 9 (3×3) | **F = 2** | F = 2 |
| Near-native, 2048×1024 tiles (3.5 km N–S; 2.4–3.8 km E–W, coarsest at the south edge) | 8192×4096 HEVC | 16 (4×4) | **F = 1** | F = 2 |
| Native, equirect | 4096×2048 H.264 | 1 | F = 16: not viable | — |
| 1024×512 tiles (6.5 × 7.2 km) | 4096×2048 H.264 | 16 | F = 1 | F = 2 |

Native's pressure ratio rounds its sub-tiles down to the CTU grid,
640×256 with a 624×240 raster: its 2624×1216 pitch is 41×19 CTUs, both
prime, so no grid of more than one sub-tile divides it exactly.

Two things fall out. **Native resolution over CONUS is only
reachable in HEVC.** On H.264 at 4096×2048 one native tile barely fits
a frame. And **near-native at one frame is within about 25% of native
everywhere in the box** (worst at the southern edge, finer than native
in the north). The first dataset was to take near-native, and now
ships at 4096×2048 instead (§Decisions taken, 14 December 2026). Whether that last 25% is worth a second frame per timestep is
what Phase 0's `F = 2` measurements decide: about 1.2× the bitrate at
equal error offline, with the device half owed
([§Phase 0 results](#phase-0-results)).

**A native-grid option, later.** Equirect at native spacing costs
about 60% more texels than the model's own grid here (3.0 MP against
HRRR's 1799×1059 = 1.9 MP). Some of that is the grid's empty corners,
and some is equirect oversampling the northern rows. The alternative is
to pack each level **in the model's own projection**, Lambert
conformal for HRRR, RRFS and NAM, with no horizontal resampling at all,
and do the inverse projection in the shader (a few transcendental
operations per step, mirrored in TypeScript for picking). HRRR's grid
packs 14 to an 8K frame that way (1856×1088 pitch, transposed, 7×2), so
13 levels and elevation fit in one frame at exactly native
resolution. It adds a second projection path to the shader, the
picker and the bbox clip, which no other surface needs, so it's a
later option, not v1.

### When one frame isn't enough: several frames per timestep

A timestep can span `F` consecutive frames. Both streams are 30 fps
with the **same duration**: the transcode holds each companion frame
`30 / playback_fps` copies and each volume frame
`30 / (playback_fps × F)`, so `playback_fps × F` must divide 30, which
caps `playback_fps` at 15 for `F = 2`
([§Frames per timestep, at 30 fps](#frames-per-timestep-at-30-fps)).
Every clock in the app agrees about where a
timestep starts: the date mapping, tours' `setTime`, and the
multi-monitor outputs steering the companion by position ratio.
`videoTimeToDate` and the time label quantise to timesteps, not
frames, which they would otherwise get wrong by a factor of `F`.

**Levels are interleaved across the frames, not split into blocks.**
Frame `j` of a timestep holds levels `j, j + F, j + 2F, …`, so the slot
at a given position holds vertically adjacent levels in consecutive
frames. Two things follow:

- **Every frame alone is a complete volume** at `1/F` the vertical
  resolution. If a frame is dropped, the client shows the timestep
  coarser rather than torn. A scrub shows frame 0 at once and refines
  when the rest arrive.
- **Consecutive frames look alike** (smoke varies slowly with height),
  so the encoder can predict each frame from the one before it. A
  block split would put unrelated levels in consecutive frames and
  force the encoder to reach back `F` frames for a good reference.
  That only works for small `F` anyway: at 8192×4096 an HEVC decoder's
  picture buffer holds six pictures (the level's limit when a picture
  is near maximum size), so about five references.

**Assembly.** The client catches every decoded frame with
`requestVideoFrameCallback` (current Chromium, WebKit and Gecko;
`datasetLoader.ts` already feature-detects it). It copies each level's
tile out of the frame into that level's layer of a single-channel
`TEXTURE_2D_ARRAY`, in field orientation with row 0 north (R8, so a
frame's worth of levels costs what one R8 frame does, 32 MiB at 8K, a
quarter of keeping RGBA), and swaps a timestep onto the
screen only when it is complete and consistent. Two sets of layers
are kept, one shown and one filling, so `F = 2` at 8K holds about
128 MiB of layers. **The shader always samples the array**, with
`F = 1` as the common case, so there is one sampling path to test,
not two.

**Frames identify themselves.** A dropped callback under load (a
Quest busy raymarching is the likely case) shifts which frame the
client thinks it holds. Without a check, levels from one timestep get
assembled with the next, which is exactly the tearing a single stream
was chosen to prevent. When `F > 1`, the planner reserves a strip in
the frame's unused margin for a small header: the timestep index, the
frame index and a check value, written in 64×64 blocks of black or
white that no compression setting will confuse. The client reads it
from the frame it just copied and refuses to assemble frames whose
headers disagree. The check is four bits, the complement of the other
nibbles' sum, so it catches any one misread block and passes one
garbled header in sixteen. A header that passes tears a timestep only
if it names the very frame the fill expects next. Any other either
starts a fill that the following frames abandon or is refused as out
of order.
Phase 0 read 528 headers through the encode without one misread.

**Seeking and keyframes.** A seek lands on a frame. With a keyframe on
frame 0 of every timestep, any timestep decodes from its own start,
at the cost of more keyframes than a free-running encode would choose.
Phase 0 measured both: a keyframe per timestep doubles the steady
bitrate and costs about 1.6× at equal error, and x265 makes a forced
frame a keyframe only with `-forced-idr 1` ([§Native resolution at two
frames per timestep](#native-resolution-at-two-frames-per-timestep)).

**The cost of `F`, honestly.** The decoder runs at 30 fps whatever `F`
is, since held copies are coded as near-empty frames. What grows with
`F` is the distinct frames to copy into the array, `playback_fps × F` a
second if the client skips held copies by their media time: 6–10 8K
frames a second at `F = 2` for 3–5 timesteps a second, well inside what
hardware HEVC decoders do, but it has to be measured on a Quest. Above
`F ≈ 4` the reference-buffer limit bites, memory doubles again, and
the right answer is probably not video at all: a compressed per-timestep
volume fetched as a file and uploaded as a 3D texture is lossless,
simpler to assemble, and loses only the codec's temporal prediction.
That route is out of scope here and noted so nobody pushes `F` to 12
to avoid it.

### The vertical coordinate: above ground, plus the surface

HRRR's native levels follow the terrain near the ground and flatten
out higher up. Three ways to put them on fixed heights:

| Datum | Over the Rockies | On a sphere with no terrain (VR today) | Verdict |
|---|---|---|---|
| Pressure levels, as the atlas's own coordinate | Each level's height moves with every column and every frame | Floats | No: the shader's level lookup would change per column and per frame. Pressure-level *sources* are fine, and §Part 2 converts them accurately |
| Above sea level | Lowest levels are underground, so wasted texels | Smoke floats 1.6 km above Denver's absent mountains | No |
| **Above ground** | Every level is full | Smoke sits on the surface | **Yes** |

Above-ground heights put smoke correctly on a smooth sphere. A
renderer that *does* draw terrain needs to know how high the ground
is, so the atlas carries **one static tile of surface elevation**,
from the model's own surface height. A renderer lifts the shell floor
by that elevation times *its own* terrain exaggeration (5 on the 2D
globe with terrain on, 0 in VR). A tile that doesn't change between
frames costs close to nothing after the first frame, because the
codec predicts it from the previous frame.

**The tradeoff, stated:** smoke at 3 km above ground sits at 3 km
times the *volume's* exaggeration over terrain drawn at the
*terrain's* exaggeration. Two exaggerations in one picture mean
heights above sea level don't compare across the scene, and the error
has a direction: against the drawn ground, smoke looks higher than it
is by the ratio of the two, **ten times at the defaults** (50× over
5×). Smoke reads level with a ridge once its height above ground
reaches a tenth of the ridge's relief: Central Valley smoke trapped
under an inversion at 250–500 m above ground is drawn 12.5–25 km up,
level with or twice the height of a Sierra crest drawn at 12.5 km,
though it sits 2 km below it (and at the default zoom MapLibre draws
a crest lower than that, smoothed over tens of km, so the error is
larger; see the level-of-detail limit in Part 4), and trapped against spilling over is
what someone turns terrain on to see (Scientific Visualization
review of 2e). This is the price of keeping smoke on the ground under
any terrain setting. The readout reports true heights above the
ground (§Part 6), not above sea level, which is the number that
answers whether smoke clears a ridge; height above sea level is owed,
and when the floor is lifted the readout already reads the surface
texels it needs. The alternative, one exaggeration for both, would
force terrain to 40× whenever a volume is showing; a stop on the
exaggeration slider at the terrain's factor, where the scene is
consistent, is proposed and not built.

Levels may be **unevenly spaced**: dense near the ground, where smoke
lives, sparse aloft. For example, fifteen of them: 0, 0.1, 0.25, 0.5,
1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10, 12 km. The sidecar lists the heights. The
shader turns a height into a fractional level through a small table,
the same for every frame: 1024 R32F entries from the lowest level to
the top, read as two `texelFetch`es and a mix (R32F filtering needs an
extension many mobile GPUs lack). The CPU march reads the same table
the same way (`levelFromLut`), so the picker and the picture agree; a
height below the lowest level or above the top is refused by comparing
it, not by a sentinel entry that interpolation would smear by an
entry.

### Pressure, for the readout (optional)

Heights drive the render, but forecasters read the atmosphere in
hectopascals: "the plume tops out near 500 hPa" is how one would say
it. So the readout and the charts should be able to give pressure as
well as height. It has to be the model's pressure for that column and
that frame, *not* a standard atmosphere applied in the browser. That
would bring back, at display time, the hundreds-of-metres error that
§Part 2 removes from the heights.

Pressure at a fixed height above ground splits into two factors with
very different spatial scales, and that is what makes it cheap to
carry:

```
p(x, z) = p_s(x) · r(x, z)
```

- **Surface pressure `p_s`** follows the terrain at the grid's own
  scale: a kilometre of relief is roughly 100 hPa. It needs full
  resolution.
- **The ratio `r = p / p_s`** at a fixed height above ground depends
  only on how warm the column below is, which varies over tens of
  kilometres, not three. It survives heavy downsampling.

So the atlas can carry pressure in **two optional slots** beside the
elevation slot:

| Slot | Contents | Resolution | Range |
|---|---|---|---|
| Surface elevation | metres, static | full | already carried: the floor heightfield |
| Surface pressure | hPa | full | dataset-wide min/max |
| Pressure ratio | `p / p_s` at each target height, one sub-tile per level, 4×4 in one slot (512×256 at near-native, a 496×240 raster) | 1/4 per axis (~14 km over CONUS at near-native) | **per level**, from the dataset |

The client computes `p = p_s · r_k` at each level and interpolates
**ln p linearly in height** between levels. Pressure is close to
exponential in height, so ln p is close to linear and p is not.

**Accuracy, measured in Phase 0** ([§Carried
pressure](#carried-pressure)): a mean under 1 hPa and a 99th percentile
under 4 hPa at every height to 12 km. The worst columns, about 13 hPa,
are steep terrain, where the quarter-resolution ratio is smoothed
across a peak; there the readout labels pressure approximate rather
than spending slots on full-resolution ratios (§Decisions taken). Both tiles have to be **dilated into no-data** before
encoding, as a gutter is into the margin, or a linear sample near the
domain's edge blends in the far end of a ratio's range (up to 50 hPa
measured undilated, 5.6 hPa dilated). The reasoning
that predicted it: per-level ranges are what make 8 bits enough. At 6 km above ground `r` only spans about
0.43–0.49 between a cold column and a hot one, so a code is a small
fraction of a hPa. Surface pressure over CONUS (~600–1040 hPa) is
~1.7 hPa per code. With a code of compression error on each, and some
bilinear smoothing of `r` across sharp fronts, the total should be a
few hPa. For comparison, the standard atmosphere's hundreds of metres
aloft is tens of hPa.

**The cost is two of the sixteen slots.** With elevation, a 4×4 grid
holds 13 data levels with pressure and 15 without. Pressure is
therefore optional per dataset: a field nobody reads in hPa keeps the
levels. The shader never reads these slots in v1. Only the CPU picker
and the charts do (§Part 6).

### The sidecar

The existing `ColorScale` plus a layout. Phase 1 built it as
[`src/types/volume-layout.ts`](../src/types/volume-layout.ts), which is
the source of truth; this sketch follows it:

```ts
/** Where a tile lives: which frame of the timestep, and which grid
 *  position in that frame (row-major from the top left). */
interface SlotRef { frame: number; slot: number }

interface VolumeLayout {
  /** The format, 1. Refused when absent or unknown (below). */
  version: 1
  /** The box every tile spans, degrees. Must equal the row's
   *  `boundingBox`, or the reader shows the 2D companion. */
  box: { n: number; s: number; w: number; e: number }
  /** Frame size in texels. Must be one of the measured shapes. */
  frame: { width: number; height: number }
  /** Frames per timestep, 1 to 4. 1 unless the plan could not fit in one. */
  framesPerStep: number
  /** Tile grid per frame, and tile geometry in texels. The raster is
   *  the field without gutters; the pitch spaces the slots and must be
   *  a multiple of 64 holding the raster plus both gutters (any spare
   *  to its right and below). The gutter must be at least 8. A
   *  transposed tile is stored on its side, the pitch in stored
   *  orientation. */
  grid: { cols: number; rows: number }
  tile: { width: number; height: number; gutter: number
          pitch: { width: number; height: number }; transposed?: boolean }
  /** `equirect` only in v1. A native-grid projection would add its
   *  parameters here. */
  projection: 'equirect'
  /** One per level, ascending by height in metres above ground.
   *  Level i must sit in frame i mod framesPerStep: the interleave
   *  that makes every frame a complete, coarser volume. */
  levels: Array<{ heightM: number; at: SlotRef }>
  verticalDatum: 'agl'
  /** How the source's levels became heights (§Part 2), so the UI can
   *  say when heights are approximate. */
  heightSource: 'model-geopotential' | 'hypsometric' | 'standard-atmosphere'
  /** Provenance for the readout: how the pipeline filled the gap below
   *  the first real source level (§Part 2), from a near-surface field
   *  or by holding that level down. The client draws nothing below the
   *  lowest level it is sent. */
  nearSurface?: 'field' | 'held'
  /** The static surface-elevation tile, if present, and the range its
   *  luma maps to (metres). */
  surfaceTile?: { at: SlotRef; vmin: number; vmax: number }
  /** Optional: what the client needs to report pressure. Absent means
   *  the readout gives heights only. */
  pressure?: {
    surface: { at: SlotRef; vmin: number; vmax: number }   // hPa
    ratio: {
      at: SlotRef
      /** Sub-tiles per slot, row-major from the slot's top left. The
       *  sub-pitch is pitch / subGrid rounded down to a multiple of 64,
       *  with the tile's gutter inside it; what the rounding leaves at
       *  the slot's right and bottom is unused. */
      subGrid: { cols: number; rows: number }
      /** [min, max] of p / p_s per level, same order as `levels`. */
      ranges: Array<[number, number]>
    }
  }
  /** Where each frame's self-identifying header sits: the top-left
   *  corner of a strip of 24 blocks of 64×64 (16 bits of timestep, 4 of
   *  frame, 4 of check), on whole blocks and clear of every tile.
   *  Required when framesPerStep > 1, dropped otherwise. */
  header?: { x: number; y: number; blocks: number }
  /** Exaggeration a viewer starts at. The viewer can always change it. */
  defaultExaggeration?: number
  /** What stops light (§Part 3, Integration): the value, for an amount
   *  such as a concentration (the default), or the palette's alpha, for
   *  an intensive field such as temperature, where more of the value is
   *  not more of anything along a line of sight. */
  extinction?: 'value' | 'palette'
}
```

Parsed fail-closed, like `parseColorScale`. A layout returns `null`,
and the dataset falls back to its 2D companion, in any of these cases:
- its `version` is absent or not one this reader knows;
- its `box` is malformed (not finite, `n <= s`, no width, or more than
  a turn; `w == e` is refused as ambiguous, and `{ w: 180, e: -180 }`
  has no width);
- its frame is not a measured shape;
- its tiles don't fit the frame;
- its levels aren't ascending or aren't interleaved;
- its pitch isn't aligned, or its gutter is narrower than the 8 px
  Phase 0 measured;
- its slots collide;
- it spans more than four frames;
- it spans several frames with no header, or with a header that is not
  on whole blocks or crosses a tile;
- its `extinction` is present and neither `value` nor `palette`.

It never draws a volume from a half-understood layout. A malformed
`pressure` or `surfaceTile` block alone is dropped and the volume kept,
the same distinction `parseColorScale` draws between a field that only
costs a feature and one that would make every number wrong. A dropped
block's slot still counts for collisions, since two claims on one slot
mean the producer was confused about which tile is which.
`verticalDatum` and `projection` are enums of one so that `msl` and a
native grid can be added later without overloading a field. An unknown
`heightSource` is refused, because the readout could not say whether
its heights are approximate. An unknown `extinction` is refused rather
than read as the default, because a later mode drawn as `value` would
look plausible and be wrong.

**Why a version, when unknown keys are already ignored.** Ignoring
unknown keys keeps an *additive* field safe: an old reader that skips
it misreads nothing. It cannot protect a reader from a field that
changes how the others are read. Examples: a no-data band on the coded
tiles (the `dataMinLuma` precedent), another slot order or interleave,
another header bit layout, a projection's parameters. An old parser
would skip that field and draw levels in the wrong place. So the rule
is:
- a field an older reader can ignore without misreading anything is
  added at the same `version`;
- anything else bumps it, and an older parser refuses the layout and
  shows the companion.

The marker has to be in the first published layout, since a parser
that ignores unknown keys would ignore one added later. Version 1
fixes the header at 24 blocks of the spike's bits.

`extinction` joined version 1 in Phase 2, before any volume could be
published. Had it come after publication it would bump the version: a
reader that skipped it would read the palette's alpha as a gate where
the producer meant it as the opacity, and would pick a different
sample under the pointer, since the readout reports the sample that
contributed most. It also changed what absence means (the palette's
alpha before, the value now). It joins version 1 only because no
layout has been published, so it is part of version 1's first
definition rather than a change to it (found in federation review).

**Why the layout carries its box.** The tiles span a box, and the row
has one. They can disagree in two ways:
- the wire omits `boundingBox` when a corner is NULL, and readers then
  default it to the whole globe, which would stretch a CONUS atlas
  over the planet;
- a publisher can edit the box after the atlas was packed.

So the layout records the box it was packed over, and a reader shows
the volume only when the row's box is present and equal to it
(`layoutMatchesBox`). The volume has its own image-space orientation,
so it ignores the row's `lonOrigin` and `isFlippedInY`, and it is
Earth's: a reader refuses a volume on a row with `celestialBody` set.

### The wire: why the atlas is not `dataLink`

`renderEncoding` is `const: "data-luma"` in
`public/schema/v1/dataset.schema.json`, and every reader today, from
`dataService.dataEncodingFromWire` to the serializer to a federated
peer, treats any other value as "a picture". An atlas published as an
ordinary dataset with a new encoding value would be read by every
existing reader as an equirectangular image of the whole globe. The
result is sixteen tiny grayscale Americas tiled across the planet,
which is exactly the confidently wrong failure the data-encoded
contract exists to prevent.

So the proposal is graceful degradation by construction:

- **`dataLink` stays a correct 2D data-luma dataset**: the vertically
  integrated column, the total mass per area (§Decisions taken). Every
  existing reader, peer and surface shows it correctly with no change.
- **The atlas travels in a new, optional `volume` object** (manifest
  link, `VolumeLayout`, its own `ColorScale`). Readers that don't know
  it ignore it. Under `docs/protocol/README.md` that is an additive
  change.

This costs a second encode per timestep. The companion is small and
compresses well. It also serves every surface that can't raymarch
(§Part 7), so it is not wasted work. The row needs a migration in the
`render_encoding` / `color_scale` style (0042): a volume asset
reference and the layout JSON. That follows the `lon_origin` precedent
through its sixteen layers, and has to go past the **TerraViz
Federation Reviewer** and a regeneration of the WordPress plugin's
`src/Contract/*`.

| Alternative | Old readers see | Cost | Verdict |
|---|---|---|---|
| New `renderEncoding` value on `dataLink` | A tiled mosaic, wrong | Nothing extra | **Rejected** |
| Separate dataset row with a new `format` | Nothing (unplayable format skipped) | Two catalog entries per field, drift between them | Workable, worse |
| **Companion `dataLink` + additive `volume`** | A correct 2D field | Second encode | **Proposed** |

**What Phase 4 owes the contract** (from the federation review of the
Phase 1 type, 3 December 2026). The `volume` object is additive under
the reader test: an old reader ignores it and every companion field
keeps its meaning. That holds only if the following are done when it
reaches the wire.

**How the discriminators are typed on the wire: decided by the
maintainer, 3 December 2026, as option one.** A reader that meets a
kind it does not know shows the companion, so `projection`,
`verticalDatum`, `heightSource`, `nearSurface` and `extinction` cross
the wire as strings and the parser is the closed gate. `version`
crosses as a number, not the constant 1, so a version-2 layout makes a
validating reader show the companion rather than reject the row (the
last three found in the federation review of `extinction`, the first
two missed by the Phase 1 one). Breaking changes ship as a `schema_version`
bump with matching `/schema/v2/` files, and the protocol documents now
state that one rule. The question as it was put:
- *The conflict.* `docs/protocol/README.md` calls a new enum value an
  additive change, but the schema generator publishes TypeScript
  literal unions as closed `const`/`enum`. A validating reader
  enforces those.
- *The consequence.* If `WireDataset.volume` reuses `VolumeLayout` as
  `colorScale` reuses `ColorScale`, then the first `msl` datum, native
  grid or new height source makes such a reader reject the whole
  dataset, and in `catalog.schema.json` the whole response. That
  growth path is exactly the one this section plans for.
- *Option one.* A wire type whose discriminators are `string`, with
  this parser as the closed gate ("refuse a value you do not know and
  show the companion").
- *Option two.* Closed enums, with any new value a versioned break.
- *A second conflict.* The README and `CATALOG_FEDERATION_PROTOCOL.md`
  describe different processes for a breaking change (a `/schema/v2/`
  versus a `schema_version` bump). That decides how any later break of
  `volume` would ship.

**For the serializer.**
- Emit `volume` only when all of these hold:
  - the layout, its `ColorScale` and its asset all parse or resolve;
  - the row has a `boundingBox` equal to the layout's;
  - `playbackFps × framesPerStep` divides 30.

  Note that `playbackFps` defaults to 30 when absent, so an `F > 1`
  volume needs it set.
- Never throw: a throw holds the whole row at peers.
- Make the link absolute like `dataLink`. (*As built, 4a:* `dataLink`
  turned out to be a path to the manifest route, not absolute; the
  volume's `atlasLink` is the atlas's own absolute URL. See
  `VOLUMETRIC_PHASE4_PLAN.md` §As built (4a).)
- Enforce the 16 KB layout cap at write time as well as on read.
- Refuse a `value` volume whose scale does not start at 0, or whose
  units are mass per mass (a mixing ratio), at publish time as the
  client does at draw time (§Part 3, Integration).
- Omit an absent optional field, never write `null`: the parser
  refuses `extinction: null` as it refuses `transposed: null`, so a
  serializer writing `null` for absent would refuse every such layout.
- Add a migration in the 0042 style.
- Regenerate the three schemas, write a CHANGELOG entry, and move the
  snapshot key. (*As built, 4a:* the key stays, since no existing row
  serializes differently; see `VOLUMETRIC_PHASE4_PLAN.md` §As built
  (4a).)
- Add a feed conformance fixture with a volume row.

**For the volume manifest.**
- It offers one rendition, at exactly `frame`, and a reader refuses the
  volume when the decoded size differs: an ABR rung would silently move
  every tile.
- The `volume` object declares its codec, so a peer that cannot decode
  8K HEVC falls back without fetching.
- The companion and the atlas share `startTime`, `period` and
  duration.

**For `wireToDataset`.**
- Copy `volume` inbound.
- Accept it only against the wire's own box, read before the
  whole-globe default is applied, and only when the timing rule holds.
- Run its `ColorScale` through `toDisplayUnits` at the
  `dataEncodingFromWire` seam.
- The web output (`webDataset.ts`) keeps ignoring `volume` (§Part 7).

**For peers and the plugin.**
- Any renderer of mirrored rows runs the same parse and box rule.
- Volume media sit outside the feed signature, so show them for vetted
  peers only.
- The WordPress plugin regenerates `src/Contract/*`, and its cards
  ignore `volume`.

**Written semantics, and review routing.**
- The schema strips comments and cannot express integer-ness, ranges,
  ordering or cross-field rules. The layout's rules therefore need a
  protocol document, not only this draft and the code: units, the
  coded-tile mapping, orientation, interleave, collisions, header
  placement and bits, and the rules above.
- `extinction` in that document: absent means `value`, an unknown
  value is refused, and `value` is linear in the code above the
  volume `ColorScale`'s `dataMinLuma` (in proportion to `value − vmin`,
  which is the value itself only when `vmin` is 0), zero where the
  palette's alpha is 0. Its meaning therefore moves if `ColorScale`
  ever changes how luma maps to value.
- `CLAUDE.md`'s Federation Reviewer row should name
  `src/types/volume-layout.ts` once `WireDataset` reaches it.

---

## Part 2 — Producing the atlas (zyra)

### A first source: HRRR native levels, on open S3

Read off the open bucket for the 2026-12-01 00z cycle (`noaa-hrrr-bdp-pds`,
`hrrr.t00z.wrfnatf01.grib2.idx`):

- `MASSDEN` (smoke mass density, kg m⁻³) on **50 hybrid levels**, plus
  `8 m above ground`.
- `HGT` (geopotential height) on the same 50 levels, which is how
  native levels become geometric heights.
- Fetched by byte range from the `.idx`, `MASSDEN` is ~0.63 MB per
  level and `HGT` ~2.3 MB, so **~146 MB per forecast hour** against a
  707 MB file. CI runners can reach the bucket (no Cloudflare wall:
  see the `terraviz-data-video` skill's data-sources reference).
- Lambert conformal at 3 km, 1799×1059. The pipeline's existing
  `reproject` step handles it.

HRRR's pressure-level file (`wrfprs`) does **not** carry smoke in 3D:
its only `MASSDEN` record is the 8 m one. So HRRR smoke takes the
hybrid-level path below. GEFS-Aerosols on NODD has no 3D product at
all, only `a2d`.

RRFS was the maintainer's first choice. Checked on 3 December 2026,
its open bucket (`noaa-rrfs-pds`) holds only 2023 retrospective runs
(`retro_output_final/`), and only pressure-level files (`prslev`, for
CONUS, Alaska, Hawaii and Puerto Rico). Their smoke is all 2D:
`MASSDEN` at `8 m above ground`, `COLMD` for the column and `AOTK` for
optical depth. There are no native-level files, and no smoke record
sits on a pressure level. Real-time RRFS is not on the bucket.
NOMADS, NOAA's own download server, returned empty directory listings
from the drafting environment. So HRRR goes first, and RRFS replaces
it once its 3D smoke can be fetched from CI (§Decisions taken). The
skill's `.idx` recipe is how to re-check.

### Pressure and hybrid levels: converting to height accurately

Many models write their 3D fields on **pressure levels** (the GFS and
GEFS `pgrb2` products, reanalyses, RRFS's `prslev` files), or on
**hybrid levels** whose pressure is `a_k + b_k · p_s` (HRRR's
`wrfnat`, ECMWF model levels). The atlas is on heights, so every one
of these goes through a conversion. The accuracy of that conversion
is the accuracy of every height the volume draws and the readout
prints, so it gets three tiers and an explicit refusal:

| Method | Needs | Error | Use |
|---|---|---|---|
| **The model's own geopotential height** on the same levels | `HGT` per level | The model's own: the heights its dynamics used | **Default** |
| **Hypsometric integration** up from the surface | `PRES:surface`, `HGT:surface`, `TMP` and `SPFH` per level | RMS 0.5–16 m by level against HRRR's `HGT`, 95th percentile within 25 m (Phase 0) | When `HGT` is not published |
| **A standard atmosphere** (US Standard Atmosphere 1976) | Nothing | Hundreds of metres aloft | **Refused by default.** Opt-in, recorded as `heightSource: 'standard-atmosphere'`, and the UI calls the heights approximate |

The standard atmosphere is the conversion everyone reaches for, and
it is the wrong one here. It assumes one temperature profile for the
whole planet. 500 hPa sits at 5,574 m in it, while real 500 hPa
surfaces sit hundreds of metres above that in a warm air mass and
below it in a cold one. A plume drawn on it would rise and fall with
the weather pattern rather than with the smoke.

**Geopotential height is not geometric height.** GRIB's `HGT` is
geopotential height, defined against standard gravity
`g0 = 9.80665 m s⁻²`. Geometric height above the geoid is

```
z = R(φ) · Z / ( (γ(φ) / g0) · R(φ) − Z )
```

with `γ(φ)` normal gravity at the surface and `R(φ)` the effective
radius that makes gravity fall off correctly with height, both
latitude-dependent in the forms given by the Smithsonian
Meteorological Tables. At a geopotential height of 12 km the
correction comes out at about +55 m at the equator, +23 m at 45° and
−9 m at the poles, on this draft's arithmetic. The common
latitude-free form (one Earth radius, `g0` throughout) gets 45° right
and is ~30 m off at the equator and the poles. None of this is
visible in the picture: it is a fraction of one level's thickness. It
is done anyway, because the readout prints a height and the correct
form costs nothing. The implementation pins the coefficients in a test
against published table values.

**Hypsometric integration**, when a model publishes temperature but
not height. Start at the surface (`p_s`, `z_s`). Each layer between
pressures `p1 > p2` adds

```
ΔZ = (R_d / g0) · T̄_v · ln(p1 / p2),    T_v = T · (1 + 0.608 q)
```

with `R_d = 287.05 J kg⁻¹ K⁻¹` and `T̄_v` the layer mean. It has to be
**virtual** temperature: in a moist boundary layer, plain temperature
under-reads the thickness by about 1% (`T_v − T` is ~3.6 K at 300 K
and 20 g kg⁻¹). The first layer runs from the surface to the first
level above it, never from an underground level. The result is
geopotential height and goes through the geometric correction above.

**Measured, not assumed.** HRRR's `wrfprs` publishes the inputs and
the answer side by side: 40 isobaric levels from 1013.2 to 50 hPa,
each with `HGT`, `TMP` and `SPFH`, plus `PRES:surface` and
`HGT:surface` (2026-12-01 00z f01 inventory). Phase 0 integrated
heights from temperature and humidity and compared them, column by
column, with HRRR's own `HGT`: RMS 0.5–16 m by level, 95th percentile
within 25 m, growing with height
([§Pressure to height](#pressure-to-height)).

**Underground levels.** A pressure level higher than the surface
pressure is underground: 1000, 925 and 850 hPa beneath the Rockies.
GRIB still carries values there, extrapolated by the producer, and
nobody measured them. They are masked (`p_level > p_s`, or `HGT`
below `HGT:surface`) and never interpolated from. That leaves a gap
between the ground and the first real level above it, up to one level
spacing (25 hPa in HRRR's file, a couple of hundred metres). It is
filled by interpolating up from a near-surface field when the model
has one. Otherwise the lowest real level is held down to the ground.
The sidecar's `nearSurface` records which, because a reader studying
surface smoke needs to know whether the bottom of the volume was
measured or held. HRRR's `MASSDEN:8 m above ground` looks like such a
field and is not: Phase 0 found it equal to hybrid level 1 to GRIB
packing precision in every hour, so a planner checks a near-surface
record against the levels and records `held` when it repeats one
([§A finding about HRRR's near-surface smoke](#a-finding-about-hrrrs-near-surface-smoke)).

**Hybrid levels** are the same problem one step earlier: each level's
pressure is `a_k + b_k · p_s`, and HRRR's `wrfnat` publishes it
directly as `PRES` on every level, next to `HGT`. HRRR smoke therefore
takes the default path and needs neither integration nor coefficients.

**Onto the target heights.** With a geometric height for every source
level in a column, the field is interpolated **linearly in height**
to the target heights above ground. When pressure is carried for the
readout (§Part 1), it is interpolated **linearly in ln p**, and the
ratio `p / p_s` is written per level.

### A value-exact packing step

The same principle as the luma writer in `DATA_ENCODED_VIDEO_PLAN.md`
Part 1: never through matplotlib, never resampled by a figure
pipeline.

1. Load the field and give every source level a geometric height, by
   the tiers in §Pressure and hybrid levels above. Mask underground
   levels.
2. **Interpolate each column onto the target heights above ground**,
   linear in height, from the model's own levels, filling the
   near-surface gap as recorded in `nearSurface`. This happens in the
   pipeline, not the browser, so the browser always receives the same
   fixed heights.
3. Normalise against a fixed `vmin`/`vmax` (**required, never
   autoscaled**). Choose them from p99.9 across *all* levels and
   timesteps. `sample_grib_range.py` would grow a multi-record mode.
4. Nearest-neighbour regrid each level to the tile's raster over the
   bbox.
5. Write tiles into the frame with replicated gutters. Write the
   surface tile.
6. Emit the sidecar: palette and range from the existing palette spec,
   plus the layout.
7. Emit the 2D companion: column integral (kg m⁻², the same quantity
   as the model's own `COLMD`) through the existing luma writer, with
   its own sidecar.

A new zyra command (`visualize volume-atlas`, name to taste), with the
four parity surfaces the luma writer needed (parser, handler, API
model, regenerated manifest and OpenAPI snapshots) and the same
round-trip test: write, read back, MAE within one code, **per level**.

### Transport: the data-encoded path, with three additions

An atlas is a grayscale PNG sequence. The existing data-encoded
transcode path (single rung, `flags=neighbor`, full-range tags) takes
it with three changes, none specific to volumes in kind:

- **HEVC at 8192×4096**, through whichever delivery route
  [`DATA_ENCODED_RESOLUTION_PLAN.md`](DATA_ENCODED_RESOLUTION_PLAN.md)
  Phase 1 settles on (fMP4 HLS or progressive MP4). The bitrate cap
  has to scale with the pixel count; that plan measured a 25 Mbps cap
  corrupting values at 8K.
- **An input rate of `playback_fps × F`** when a timestep spans `F`
  frames, still written at 30 fps, so each frame is held
  `30 / (playback_fps × F)` copies and both streams have the same
  duration. The planner refuses a combination that does not divide 30:
  above 30 the output drops frames, which for a volume drops levels.
- **Keyframes on frame 0 of every timestep** when `F > 1`, if their
  cost is accepted: Phase 0 measured about 1.6× the bitrate at equal
  error. With x265 they need `-forced-idr 1`, or each forced frame is an
  I-frame that is not a seek point. With it, under x265's default open
  GOP, they are CRA rather than IDR; in Phase 0's encodes no picture
  led one, so a seek decodes from it as from an IDR, and `open-gop=0`
  makes them IDR outright if a packager insists.

Value fidelity tracks bits per pixel, and an atlas has more edges than
one field (tile seams, sixteen sets of plume boundaries). Phase 0
measured it ([§Value error](#value-error)): at CRF 18 the atlas's
tail matches today's 2D encode's, a sixth of smoke texels more than a
code off; CRF 6 brings that to one in ninety at under a fifth of the 8K
cap, and the cap never binds. The CRF also has to be chosen at the
dataset's own `playback_fps`, since fewer held copies give a timestep's
frame fewer bits. **Volumes encode at CRF 12** (§Decisions taken): one
smoke texel in seventeen more than a code off and a 22-code worst, at
8.9 Mbps, measured at `playback_fps` 3 (ten held copies a timestep).

---

## Part 3 — The shared raymarch core

One module, `src/services/volumeRaymarch.ts`, split the way
`equirectRtt.ts` and `datasetProbe.ts` are. The GLSL is strings. A
pure TypeScript mirror of the same maths exists so the geometry can
be unit-tested without a GL context, and so picking (§Part 6) can run
the identical march on the CPU. Both renderers inject the same GLSL,
as both already inject `ATMOSPHERE_GLSL_*`.

**One dialect: GLSL 3.00.** The atmosphere has two because the VR
side patches a `MeshStandardMaterial` through `onBeforeCompile`,
which ties it to GLSL 1.00. The volume is its own `ShaderMaterial`,
and three r183 takes `glslVersion: GLSL3`. So the 2D and VR passes
can share text, not only maths.

### Geometry

- **The shell** runs from the floor, radius 1 plus the terrain lift,
  to `1 + e · (h_top / R)`, with `e` the exaggeration and `R` 6371 km
  (as built, the top is raised by the highest terrain lift too; Part 4).
  The ray is intersected analytically with both spheres. The mesh
  only gets fragments onto the screen.
- **Draw back faces, start at `max(0, t_enter)`.** The camera can be
  inside the shell: in VR when you put your head into the smoke, and
  on the 2D globe at a low camera altitude with a large exaggeration
  (12 km × 50 is a 600 km shell). The atmosphere shells draw front
  faces because they are thin. This one is not.
- **Clip to the bounding box.** A regional volume occupies a patch of
  the shell. Intersecting the ray with the bbox's lat/lon wedge
  tightens the march to the part that can hold data, which on a
  CONUS dataset viewed globally is most of the saving.
- **A step's sample:** world position → (lat, lon, displayed height
  above the floor) → true height = displayed / `e` → fractional level
  from the heights table → atlas UVs in the two adjacent tiles.

### Interpolation: smooth for display, exact for readout

**This departs from a rule the 2D path states, and the reason has to
be recorded.** `applyDataEncodedFiltering` samples data-encoded
textures `NEAREST`, because a bilinear tap across a data/no-data edge
reports a value nobody measured and paints a fringe of invented
colour. That rule is right for a surface. For a volume, nearest
sampling in three dimensions draws slabs of Minecraft smoke, terraced
at every level boundary kilometres apart, and that hides the
structure the picture exists to show.

Proposed:

- **Display interpolates.** The atlas array texture (§When one frame
  isn't enough: its own texture, separate from the 2D dataset's)
  samples `LINEAR`, bilinear within
  each tile, and the shader blends the two levels linearly in height.
  For a field whose absence *is* zero (smoke: clean air is 0, which is
  also `vmin`), the interpolation reconstructs a concentration
  gradient, not a fiction.
- **A `palette` volume whose sidecar declares a no-data band
  (`dataMinLuma > 0`) takes an absence-aware path.** Eight
  `texelFetch`es per step, codes below the band dropped, weights
  renormalised over the samples that are present, opacity scaled by
  the present fraction. Four times the taps, paid only where a
  separate no-data code exists. A `value` volume keeps the plain path
  even with a band (Eric's decision of 20 December 2026): its no-data
  code sits below its data and draws as nothing, so blending it in
  only fades an edge, as zero smoke does, and Quest stereo has no
  headroom for four times the reads. Zyra's `volume-atlas` writes
  such a band (code 0 for no data), so smoke takes the plain path.
- **The readout never interpolates** (§Part 6). It reports one voxel's
  exact code (the nearest, unless that one draws nothing, then the one
  of the eight it blended that adds most), so what the globe *says* is always a
  measured number even where what it *draws* is smoothed.
- **A "show voxels" toggle** switches display to nearest, for anyone
  who wants to see the data's real resolution, the way the 2D globe's
  texel edges show it.

The **Scientific Visualization Reviewer** should rule on this split
before Phase 2 ships.

### Integration: the amount is the data's, not the drawing's

Two rules, both the maintainer's decision of 3 December 2026, after
the Phase 2d review found that the first version of each let the
picture claim more than the data holds.

**Opacity follows the value.** A step stops light in proportion to
the decoded value's share of the scale above its cut, which is in
proportion to `value − vmin` (the value itself for a scale that starts
at 0, as a concentration's does):

```
amount = clamp((code − lo) / (255 − lo), 0, 1)   // lo = dataMinLuma, else 0
amount = 0 where the palette's alpha is 0          // the transparent cut
σ      = densityPerKm × amount × present           // per km
```

The palette gives colour only. The first version took opacity from
the palette's alpha, and a smoke ramp reaches full alpha early and
stays there, so a column at half the scale's top drew as dark as one
at the top: twice the smoke looked the same. Extinction in proportion
to concentration is the physics (Beer–Lambert with a mass extinction
coefficient). For an intensive field (temperature, relative humidity)
more of the value is not more of anything along a line of sight, and
its sidecar says so with `extinction: 'palette'`, which keeps the
palette's alpha as the opacity.

What the rule needs, from the Phase 2 review (Scientific Visualization
Reviewer):
- **A scale from 0.** Opacity follows `value − vmin`, which is the
  amount only when `vmin` is 0. A temperature that left out
  `extinction: 'palette'` (`vmin` near 200 K) would draw warm air
  opaque and cold air clear, and a signed anomaly its most negative
  values clear: plausible pictures, and wrong ones. So the client
  refuses a `value` volume whose scale does not start at 0
  (`volumeScaleProblem`; `VolumePass` reports it as its `failure`),
  and Phase 4 makes the same check at publish time.
- **An amount per volume of air.** A concentration in µg m⁻³ is; a
  mixing ratio in µg kg⁻¹ is not, and would over-draw smoke aloft by
  the fall in air density, about 2× at 6 km and 4× at 12 km. The
  producer converts it (Part 2), and the publish check should refuse a
  mass-per-mass unit for a `value` volume.
- **What it does not do.** A value above `vmax` is coded 255, so
  extinction stops growing at the top of the scale and a plume's core
  above the p99.9 cut draws no darker for having more. The palette's
  alpha is a binary gate, so a palette's gradual fade-in counts as the
  full amount from its first non-zero step; and a wide transparent
  band gives a hard step in opacity where it ends, an honest picture
  that reads as a skin at that level.
- **The legend says so.** The volume's colorbar draws its colours
  solid wherever the palette shows one (drawn as the palette's
  translucency, a smoke ramp solid from a fifth of the way up would
  say everything above that is equally solid), with a caption: colour
  shows the value, and how solid the layer looks follows how much of
  it lies along each line of sight. A `palette` volume keeps the
  translucent bar, captioned as a drawing choice.

**Exaggeration thins as it stretches.** A step's length in kilometres
is its displayed length divided by `e`:

```
Δs = Δs_displayed / e
```

A layer stretched `e` times is drawn `e` times thinner, so a line of
sight through a stretched volume is never more opaque than the true
field seen at the same angle. (Not the same camera ray: one passing
just above the true volume's top at 1× crosses the stretched one at
50×.) For a layer wide enough that the ray leaves
through its top or bottom, it is exactly as opaque: a thin layer
crossed at 42° reads 0.326 at 1×, 10× and 40×, and 0.325 at 200×
(the mirror's test pins it). Straight down nothing changed. The first
version held that too, by dividing only the *vertical* component back
by `e` and counting the horizontal at full length, so exaggeration
changed the shape and not the amount only for a viewer looking
straight down. Tilted, a ray through a stretched layer travels a long
way sideways inside it, and all of that counted, so the 50× plume
tilted at 50° drew nearly opaque where at 1× it was faint. A slider
that makes smoke look denser as it makes it taller claims more smoke
than there is, and now it cannot, from any angle.

**The price is that a narrow feature seen at a slant draws fainter
than at true scale** (found in review of this change). A ray at `θ`
from vertical through a feature `W` wide and `h` deep counts
`min(h / cos θ, W / sin θ)` of path at 1× and
`min(h / cos θ, W / (e · sin θ))` stretched: the depth term is kept,
but the stretched ray leaves through the feature's side after a
displayed path that counts `1/e` of itself. So the rule is exact for
features wider than `e · h · tan θ`, about 715 km for a 12 km deep
plume at 50× and 50°, and below that it under-draws: a 100 km wide
plume at the opening view counts 2.6 km of path against 18.7 km at 1×,
about seven times fainter. Under-drawing is the error this rule
chooses over the one it replaced, because a stretched picture has no
true counterpart to match at every angle, and fainter than the data
is the side that makes no claim. Straight down, and for widespread
smoke, it is exact. The Phase 2 review (Scientific Visualization
Reviewer) ruled that the screen should say so, and the exaggeration
hint does, in one clause: "from the side, a narrow plume looks
fainter".

One part of the stretch is not thinned: shells are stretched about
the Earth's centre, so the horizontal spread at height grows by
`(1 + e·h/R) / (1 + h/R)`: at 12 km, 9% at 50×, 19% at 100× and 37%
at 200× (1.89 times the area); at 4 km, 3% at 50× and 12% at 200×.
Along any one ray this still counts less path than at true scale, so
the claim above holds per line of sight. What it costs is the
**footprint**: a high layer is drawn over a little more ground than it
covers, so a pixel at its edge can show smoke over ground that is
clear at 1×. The step length could be corrected (the first build did,
scaling the sideways step to the true radius), but the footprint
cannot be without bending the geometry the readout picks through, and
at the default, boundary-layer smoke spreads by 3% or less, so it is
left alone and disclosed here.

`DEFAULT_VOLUME_VIEW.densityPerKm` is 0.4 per kilometre at the top of
the scale: **a drawing choice tuned on the fixture**, not a physical
constant. On the fixture at 50× tilted to 50° the median drawn pixel
is 0.37 and the plume's core 0.78, with nothing saturated. It is set
per scale top, so one concentration draws at different opacities in
two volumes whose scales end in different places, side by side in a
two-globe layout included, and no legend says so. Real smoke at a
mass extinction near 4 m² g⁻¹ (a fair middle for dry smoke at 550 nm)
gives 0.4 per km at the top only of a scale ending at 100 µg m⁻³, the
fixture's; HRRR's case ends at 335, where it would want 1.34. Deriving
the default from the data (mass extinction × `vmax` for a mass
concentration) would make opacity comparable across datasets and is
the alternative; either way readability on a real atlas is owed
before Phase 4, since HRRR's codes are nothing like the fixture's (83%
of its texels are zero).

An **Opacity** control (a gain on extinction, disclosed like the
exaggeration) is the knob for the rest. Phase 2d built it as
**Opacity**, not density: the gain changes how strongly the field is
drawn, not what was measured, and "density ×2" reads as twice the
smoke, which is the claim the rules above exist to avoid.

Front-to-back accumulation with early exit at transmittance < 0.01. A
per-pixel jittered start offset hides banding at low step counts.
TerraViz has no temporal antialiasing, so jitter shows as fine noise,
which reads better than bands.

### Step budgets (to be measured, not believed)

| Surface | Steps (start) | Notes |
|---|---|---|
| Desktop 2D | 128 | Fill-rate is rarely the limit at desktop resolutions |
| Mobile web 2D | 48 | Same tiering idea as `ATMOSPHERE_STEPS_MOBILE` |
| Quest 3 VR/AR | 64 | Stereo at 72–90 Hz; foveation via `renderer.xr.setFoveation`. Holds 90 Hz only at half resolution per eye (measured, §Quest 3 in stereo) |

A ray never takes more steps than the shell needs: a view straight
down crosses a thin shell in a few steps. The cap matters at grazing
angles. Phase 6's **occupancy skipping** (a small per-frame GPU
max-reduction over the tiles, so rays skip columns with no smoke)
comes only if Phase 0 says the plain march misses budget.

### Looks

- **"Data" (default).** Colour from the palette, opacity from the
  value (§Integration). No lighting. The volume's palette is its
  scale's own: the colour controls' palette swap, stretch and
  threshold reach a surface dataset under it, never the volume, whose
  LUT is built from its `ColorScale` alone. A sample's colour means
  its value, but a **pixel's does not**: it blends every sample along
  its line of sight and the ground behind, so on review (2d), when
  opacity still came from the palette, a pixel read against the bar
  came out at about 0.6 of the largest value its ray crossed, and over
  ocean nearer 0.5 (not re-measured since opacity follows the value,
  which weights the larger values more). The volume's bar is therefore
  captioned, and values come from the readout, which ships before a
  volume dataset can be published (§Phases).
- **"Natural" (later).** Grey-white albedo, single scattering from the
  real sun direction (both renderers already compute it), with a few
  shadow steps or a density-gradient normal. This is what the video
  looks like. Shading gives depth cues the data look lacks, but the
  colour no longer encodes the value, so the colorbar has to hide or
  say so.

---

## Part 4 — The flat-screen globe, tilted

A new pass in `earthTileLayer.ts`, modelled on the atmosphere pass:
the existing sphere geometry scaled to the shell, the camera position
from `computeCameraWorldPosFromMatrix`, one ray per fragment from the
interpolated shell position, and premultiplied output blended
`ONE, ONE_MINUS_SRC_ALPHA` over whatever the globe already drew.

**As built (Phase 2c, `volumePass.ts`): one triangle over the screen,
not the shell mesh.** The march intersects the shell analytically, so
the mesh would only have put fragments on the screen, and it would have
done that badly in two places: a shell's back faces lie beyond the
globe, where MapLibre's far plane may clip them, and a tessellated
sphere's chords cut inside the true sphere at the limb, so the volume's
silhouette would have followed the mesh. A pixel the shell misses costs
one ray–sphere test. Each pixel's ray comes from the double copy
MapLibre keeps of its globe's matrix (`modelViewProjectionMatrix`; the
`mainMatrix` the tiles draw with is float32), inverted in double,
rather than from `computeCameraWorldPosFromMatrix`'s single-precision
ray convergence: the camera is the point the matrix sends to infinity,
`inv · (0, 0, 1, 0)`, and a pixel's direction, taken before the near
plane's point is divided through, is linear in its normalised device
coordinates for any projective matrix, so three vectors carry every
ray exactly. That is the parity page's camera with its basis read off
the matrix, so the shader runs the arithmetic the parity harness
checked. MapLibre's globe puts longitude 0 on +z and 90°E on +x, the
march's frame the other way round, and the pass swaps them. The pass
module is imported on the first volume, not at start-up. It draws in a
custom layer of its own, the last (below), and draws nothing once
MapLibre's globe-to-Mercator transition starts, which this app's zoom
limit (8, against a transition from 11) never reaches: past it the
matrix is Mercator's, and its "camera" would put rays through a sphere
that is not there.

- **What sits underneath.** Today a dataset replaces the Earth (the
  render function returns before every Earth effect). A volume
  dataset is not a surface dataset, so the ground stays: imagery and
  terrain. Not the Earth's own effects: day and night, city lights and
  the live clouds show the viewer's present, not the data's hour, and
  are drawn under no other dataset either (the maintainer, 21 December
  2026; the dev fixture, with no dataset, keeps them; Phase 4 plan
  §As built (4f-2)). A column total drawn on the surface under the
  volume is an option for a later toggle, not a default. If it is
  built, it is **summed from the atlas on the GPU, never played from
  the companion video**: a second video element beside the volume is
  the lockstep problem the single stream exists to avoid. The
  companion is for readers that can't raymarch, not for this one.
- **Order.** Volume last: after the surface, the atmosphere, the
  labels and the stars, in a layer of its own (`earth-volume-layer`).
  This plan first put it before the atmosphere, so the scattering would
  tint distant smoke as it tints distant ground, and 2c built it that
  way, inside the globe's layer. The Web GIS review found what that
  cost: the stars are drawn after the globe's layer, opaque, wherever
  the globe left the depth buffer empty, and a volume writes no depth,
  so every part of a column rising past the limb was painted over. At
  50× the top of a 12 km field stands about 600 km up, so in a tilted
  view most columns in the middle distance rise against space. The
  tint was also the wrong physics for an exaggerated column: it
  integrates the path to the ground through a 100 km shell the column
  rises far out of, so smoke below the limb would have taken the full
  ground haze and the part above none, a seam at the limb. And
  anything on the ground that a column covers on screen lies behind
  it, so labels and borders under the volume are right. Seen on
  SwiftShader with the fixture's `?volumeFixture=limb` view (the plume
  over the northern limb) and the tilted one (its top above the
  horizon). **As built in 2d, two consequences of drawing last.**
  MapLibre's own atmosphere glow (`atmosphere-blend`) is turned off
  while a volume shows: it draws after every layer over its own 100 km
  shell, so it washed the foot of each column rising past the limb and
  not the rest, the same seam the order above avoids; the globe
  layer's own halo stays, under the volume. And ground overlays (a
  region outline, contours, any custom layer added with no position)
  go **under** the volume's layer, since an outline drawn on top
  would cover smoke standing in front of it.
- **Terrain.** With MapLibre terrain on, the shell floor lifts by the
  surface tile × 5, read from `mapRenderer` rather than restated. The
  custom layer does not read MapLibre's depth buffer, and does not
  need to: the march stops when a sample falls below the floor
  heightfield, so a mountain in front of a plume hides it by the
  volume's own arithmetic. The model's 3 km terrain and MapLibre's DEM
  will disagree in places, so a plume can clip a ridge or stand off it.
  Accepted, though "slightly" understated it: at globe zooms
  MapLibre's terrain is far the coarser (the limits below).

  **As built (2e, 4 December 2026).** The surface tile is a layer of
  the volume's own array, the one after the levels (`surfaceLayer`),
  copied with the frame that holds it every timestep, so it is
  double-buffered with the levels and cannot show under another
  timestep's. The layer hands the pass the terrain's exaggeration from
  the same call that sets the globe's terrain (`setTerrainExaggeration`:
  5 with terrain on, 0 with it off), and the march samples the tile at
  every step, bilinearly from four fetches in the mirror's order rather
  than through the sampler's `LINEAR` (the floor ends a ray, so a weight
  held to 8 bits would move where; found in review), lifting the floor
  by `max(0, elevation) × exaggeration / R`. Below sea level the floor
  holds at the sea: the march already ends a ray at the sphere, and air
  over water starts at its surface whatever lies beneath (the globe's
  own DEM carries bathymetry, and at 5× draws the sea floor sunk). On
  land the cost is a floor a few hundred displayed metres above a 5×
  Death Valley, a sliver against a column. Over the sea it is not a
  sliver: the deep Pacific, about 4 km down, is drawn some 20 km below
  the smoke's floor, the displayed height of the 400 m level at 50×,
  and with no depth test nothing ties the smoke to the drawn surface,
  so in a tilted view offshore smoke seems to lift off at the coast,
  which reads as real lofting over the marine layer. The floor is
  right and the drawn sea is wrong for this purpose; clamping the
  globe's elevation at sea level while a volume shows (a transformed
  raster-dem source, say) would make it look as honest as it is, and
  is not built (Scientific Visualization and Web GIS reviews of 2e).
  Heights are measured from
  that floor, so each level keeps its true height above the ground
  under it, and a sample below a raised floor ends the ray: a ridge in
  front of a plume hides what is behind it. Below an unlifted floor
  (sea, or no terrain) a sample is passed over, as before terrain: the
  march already ends a ray at the sphere, and only a camera within the
  ground tolerance or inside the Earth starts one under it. Ending those
  too, as the first build did, lost a near-horizon speckle of rays by
  jitter value (found in review). The shell's top is raised by the
  highest lift the tile's scale allows, so a column over a mountain is
  not cut off at the unlifted top. That raise is the scale's top (code
  255), not the tile's highest code, so the steps of the march are
  spread over a taller shell than the ground needs: a few percent at
  the defaults (22 km of lift on a 600 km column) and about three
  times sparser at 1×, which the readout's step count now allows for
  and the picture accepts. Taking the raise from the tile's actual
  highest code at assembly would narrow both, and is not built (Code
  Reviewer). With **Show grid cells** on the levels are sampled
  nearest, while the floor stays smooth: it is the ground, not a cell.
  A globe whose layer is built after terrain was turned on hands the
  layer the exaggeration as it is made: a style reports loaded a frame
  before `load`, and terrain turned on in that frame (a Tools click, or
  `?terrain=on`, which clicks it) reached MapLibre with no layer to
  tell (Web GIS review; a new panel's own terrain sync waits for
  `load`, after the layer is built, so it was never the way in).

  The limits, by design or on MapLibre's side (the last four from the
  Web GIS review of 2e, sizes estimated from the source):

  - A mountain outside the box is drawn by MapLibre and hides nothing
    of the volume, since the march knows only the box's tile.
  - A mountain inside the box hides only up to the model's smoothed
    surface. A 3 km grid lowers peaks and raises narrow valley floors
    by several hundred metres, a few km displayed at 5×, about the
    gap between the 0 and 100 m levels at 50×: slight against the
    column, not against the near-surface smoke the lift exists for.
  - `R` is 6,371 km where MapLibre's is 6,371.0088, 6 cm at the top of
    Everest at 5×.
  - **No terrain tiles, no drawn terrain.** Until MapLibre has a
    terrain tile it draws the bare sphere (a tile that fails to load
    is drawn from a coarser loaded ancestor if one is cached, from
    about zoom 7 up, otherwise flat), while the floor is lifted from the volume's own
    tile, by up to about 21 km over HRRR's continental US. So briefly
    after every toggle, and for good on an offline or air-gapped
    install or wherever the elevation tiles are blocked, the plume's
    base hovers over flat ground and is cut off by ridges nobody can
    see. Gating the lift on MapLibre actually having elevation (its
    `queryTerrainElevation` at the tile's highest point, say) is an
    option not yet tried.
  - **MapLibre's level of detail.** At this app's zooms the drawn
    terrain is far coarser than the floor: about 0.7° between
    elevation samples at the default zoom (about 60 km at 40°N),
    0.35° at zoom 3 and about 1 km only at zoom 8, against about 3 km
    for HRRR's surface. So the plume is cut along the model's ridge
    line some km (at 5×) above the drawn, smoothed ridge, valley smoke
    is painted on drawn slopes, and the mismatch changes with zoom,
    its sign flipping at high zoom where the drawn terrain is the
    sharper.
  - **The polar caps.** MapLibre's elevation stops at ±85.05° and its
    globe caps the poles at zero, so a global volume whose tile holds
    Antarctica lifts its floor about 14 km near the South Pole over a
    cap drawn sloping down to the sea: the plume hovers and rays stop
    at an invisible ice dome.
  - **Coasts at low zoom.** Elevation samples on a steep coast average
    the land with the continental slope, so the drawn coastline can
    sink several km at 5× while the floor stays at or above the sea.
    Only a gap at grazing angles, since the volume draws over
    everything.

  The dev fixture carries a coarse elevation (the coast, the Sierra
  and Cascades, the Rockies and the plateaus), so the floor can be
  seen on the dev globe, but only in a low view: at the default 50×
  the lift is under 4% of the column, and the Scientific Visualization
  review found 7 and 28 of 14,400 rays changed by more than 8/255 in
  45° views from the east and west, against 8.6% in a grazing view
  from about 380 km up.

  A volume **without** a surface tile cannot be lifted. Under terrain
  it is drawn on the sphere: its floor stays at sea level, below the
  mountains the globe draws. The volume is drawn last with no depth
  test, so its low levels are not hidden inside the terrain (the first
  version of this paragraph said they were; review found otherwise):
  they are **painted over** the mountains' faces, smoke behind a drawn
  ridge shows through it, and every level stands short of its drawn
  ground by the whole lift, so the chip's "above ground" is visibly
  false there. At 50× and 5× that is every level below a tenth of the
  elevation above ground (HRRR's 0, 100 and 250 m levels anywhere in
  the Rockies), and on the Colorado Plateau, about 2 km up, a 10 km
  displayed shortfall, the height of the 200 m level. The layer logs
  it (`VolumePass.floorUnlifted`) and draws it anyway, and its chip
  says so (open question 15, decided 12 December 2026: see the chip
  below).

  The readout follows the floor. Over a lifted floor it reads the
  surface tile's texels along the ray first (`floorFootprint`, in
  rectangles at most 64 texels a side, since a slanted ray's footprint
  on the ground is a thin diagonal), then the levels' (`marchFootprint`,
  which needs the floor to know where the ray stops), and reports the
  level's height above the ground, as before. Each read is held to the
  cap, the second not counting the ground the first took; the step
  count counts the most the floor is lifted (without it, 1× over 5×
  terrain tripled the step and named the 100 m level over most ground);
  and the readback keeps what a read asks for again, since the second
  read asks again for ground the first took and a plain trim read it
  afresh on every pick (both found in review).
- **Tilt.** Pitch already reaches 85°. Loading a volume eases the
  camera to the dataset's bbox at about 50° pitch, unless the viewer
  has already tilted. A **3D view** toggle in the volume controls
  eases between flat and tilted, because MapLibre's tilt gestures
  (right-drag, Ctrl-drag, two-finger drag) are not discoverable.
  **As built (2d):** "already tilted" is a pitch of 10° or more, the
  toggle is labelled **Tilted view** (the panel itself is titled "3D
  view") and its hint names the gestures, and both camera moves jump
  rather than ease for a viewer whose browser asks for reduced
  motion.
- **Controls.** Beside the colorbar: **exaggeration** (log slider
  1×–200×, starting at the sidecar's `defaultExaggeration`),
  **opacity** (built as that rather than density, below), **show
  voxels**, **3D view**. All are uniforms, so all
  are instant. New strings go through `t()`. Accessibility routes
  through the **Section 508 Accessibility Specialist** (sliders need
  value text, not only position). **As built (2d,
  `volumeControlsUI.ts`):** a popover opened from the chip as the
  colorbar opens the colour controls (the two replace each other),
  placed above the chip so the chip and the Tools bar stay in sight,
  and closed when focus moves on to another control (not to the
  globe, which a tilt drag focuses). Exaggeration and **opacity** (a
  gain of 0.1× to 10× on the volume's own extinction, see Part 3) are
  logarithmic, so a factor of two costs the same travel anywhere, and
  both are rounded to two significant figures before they reach the
  globe, as a sidecar's `defaultExaggeration` is, so the chip prints
  the number the shader draws with; their value text reads "50 times
  true scale", and an arrow key moves on to the next value that reads
  differently. Then **Show grid cells** (the voxels mode, named for the
  public), the tilt toggle, whose pressed state follows the globe
  rather than its last press, and **Reset 3D settings**, which
  restores the view the volume opened at and not the tilt. A change
  applies to every panel showing a volume, as the layout's camera
  lockstep does.
- **Disclosure.** Whenever the volume is visible at anything but 1×,
  the screen says so: a persistent "Vertical ×40" chip. Exaggeration
  is to a 3D view what colour limits are to a 2D one, and a
  screenshot without it misleads. **As built (2d):** the chip reads
  "Heights ×50 · 0–12 km", the factor and the span it applies to,
  since a factor alone leaves no way to recover a real height, with
  "above ground" in its description (a hover and a screen reader get
  it; the chip has no room). It shows at 1× too (a fact worth
  stating, and a chip that vanished at one setting would read as a
  missing legend), adds "Opacity ×2" whenever the opacity is not the
  volume's own, and stays on screen when the Legend toggle hides the
  colorbars beside it. Those bars are named on screen ("3D: …",
  "Surface: …"), since two can stack under one chip, and the volume's
  carries the line-of-sight caption (§Looks). Canvas-only captures
  (Orbit's view of the globe) do not carry the chip; see Phase 4.
  **Since the 2e review,** while 3D terrain is on the chip adds the
  terrain's factor ("Heights ×50 · 0–12 km · Terrain ×5"), the other
  half of the vertical scale, which a screenshot without it misses as
  much. It wraps between its parts rather than being cut off in a
  narrow panel. For a volume whose floor stands on the terrain its
  description, and a note in the 3D view controls that touch and
  keyboard reach (a title is shown to neither), say what the two do
  together. The ratio is exact for a layer's depth above the ground
  against the terrain's relief, not for altitude against a peak: a
  layer is drawn at `terrain × ground + volume × height`, so "So
  compared with the terrain, the 3D layer is stretched 10 times as
  much, and can be drawn above a ridge it really sits below" (smoke
  300 m deep in a valley at 1,500 m, its top 2.2 km below a 4,000 m
  ridge, is drawn at 22.5 km against a ridge drawn at 20), "stretched only 20% as much … below a ridge it really rises
  above" the other way, or the same scale when the two factors print
  alike (the ratio near 1 given to three figures). An earlier wording,
  "looks 10 times higher than it is", pointed at altitude, which the
  ratio does not give, and read as more of the data (Scientific
  Visualization and Science Communicator reviews). A volume with no
  surface tile shows the terrain's factor, true of the ground on screen
  either way, and no comparison, which would be false for a floor left
  at sea level. Its chip says where the drawing starts instead,
  "Heights ×50 · 0–12 km · drawn from sea level · Terrain ×5", as a part
  of its own so the chip wraps before it, and worded as how the picture
  is drawn, since "0–12 km from sea level" read as a claim about the
  data, whose heights are above ground. Its description and the
  controls' note say, in the comparison's place, "Its heights are
  measured from the ground, but this dataset does not carry the
  ground's elevation, so with 3D terrain on they are drawn from sea
  level. Near mountains that puts the 3D layer too low: its levels are
  drawn into the mountainsides, more of them the lower the Heights
  factor." Every level falls short of the drawn ground by the whole
  lift, so at ×50 over a 2 km plateau the levels below 200 m are inside
  the drawn ground and at ×1 those below 10 km are, which is why the
  sentence does not say "lowest levels" (Scientific Visualization,
  Science Communicator and Section 508 reviews of the first wording).
  Open question 15, decided 12 December 2026. The words are on the
  chip, not only in its description, so a screenshot carries them. The Tools menu's terrain toggle still does not give its
  factor.
- **Multi-globe layouts** work without special cases: each panel's
  layer draws its own volume from its own single decoder, the same
  cost as any video dataset.

Scale on screen: with CONUS filling ~1000 px, about 4.4 km per pixel,
a 10 km column at 1× is ~2 px tall. At 50× it is ~115 px. That is the
range the slider has to cover.

---

## Part 5 — VR and AR

Planned as a `THREE.Mesh` shell with the shared GLSL in a
`ShaderMaterial` (`side: BackSide`, `transparent`, `depthWrite: false`),
in a new `src/services/vrVolume.ts`. Phase 3a built it differently, for
the reasons Part 4 found on the flat globe; [§As built
(3a)](#as-built-3a) says how. Phase 3 is split in four, one pull
request each (the maintainer added 3d on 15 December 2026):

| Sub-phase | What | Gate |
|---|---|---|
| **3a — the volume in the headset** | The half-resolution pass per eye and its composite, the disclosure strip above the HUD, a dev frame-time readout (`?vrStats`), and HTTPS on the dev server so a headset can open the fixture | The Quest's frame time in the real scene, against Phase 0's 11.1 ms at 64 steps |
| **3b — controls** | Heights and opacity as stepped buttons on the HUD, and the thumbstick when the pointer is over the volume (built over the strip instead: [§As built (3b)](#as-built-3b)) | 508 on the buttons; a press changes the strip's words |
| **3c — finding it** | Fly-to-region on load (needs a zoom limit above today's 2.5×), and what the near plane does with your head in the smoke (built with the globe growing away from you past 1×: [§As built (3c)](#as-built-3c)) | Seen on the Quest |
| **3d — reading it** | The value under the controller's ray, as the flat globe's readout (Part 6) gives it under the pointer: the ray through `pickVolumeRay`, on the HUD's readout line (built through `pickVolumeAlong`, the same readout for any ray, on a bar of its own above the volume strip's controls for legibility: [§As built (3d)](#as-built-3d)) | The flat readout's own tests, from a ray rather than a pixel |

### As built (3a)

- **The flat globe's pass, not a three.js material.** `vrVolume.ts`
  runs `VolumePass` itself on three.js's WebGL2 context: one triangle
  over each eye, the shell intersected analytically, as Part 4 settled
  for MapLibre (a shell mesh's back faces fall to the far plane and its
  chords cut the silhouette at the limb). The two globes then draw one
  shader from one set of numbers. Each eye's rays come from
  `globeClipMatrix`, the eye's projection and view times the globe's
  world matrix times a basis from MapLibre's globe frame (longitude 0
  on +z, 90°E on +x) to three's `SphereGeometry` (longitude 0 on +x,
  90°E on −z), so `pixelRays` reads a headset's off-centre frustum
  exactly as it reads MapLibre's. A unit test puts every vertex of the
  VR globe's sphere through both and compares them, and fails on a
  flipped axis.
- **Half resolution per eye from the start** (`VR_VOLUME_SCALE`,
  0.5), as Phase 0's stereo run asked: each eye's viewport halved and
  rounded up, the two side by side in one `RGBA8` texture, sampled
  bilinearly and half a texel inside each eye's rectangle so neither
  reads the other. Steps are capped at 64 (`VR_VOLUME_STEPS`); the 48 a
  playing volume needs at 90 Hz comes when a VR session reads a
  published volume's atlas, which 4d-1 left out: there a published
  volume shows its companion.
- **The composite** is a quad per eye in the scene graph, over the
  box the shell can cover on that eye's screen (the projected corners
  of its bounding cube), since a shader that writes its depth gets no
  early depth test and smoke on a small globe is a small part of the
  view; `renderOrder` 2: after the globe, its atmosphere and borders,
  before the tour overlays, the browse panel and the HUD. It blends
  premultiplied as the flat pass does and writes no depth, but it is
  depth-tested at the point each ray enters the shell's outer sphere,
  so a controller in front of the smoke stays in front of it. A hand
  *inside* the smoke is covered by the whole column on that line of
  sight, not only the part in front of it: an approximation that costs
  one sphere test a pixel.
- **GL state.** `VolumePass.draw` leaves its state set, which
  MapLibre tolerates and three's state cache does not, so the march
  ends with `renderer.resetState()` and binds the frame's render target
  again. It runs just before the frame's `renderer.render`, from the
  XR camera's eyes as `updateCamera` leaves them, and never throws,
  since a throw there would leave every later frame unrendered.
- **The shader compiles in the background.** The march's program is
  long enough for a driver to stall a frame on it for a good part of a
  second, which in a headset is a visible hitch. The session starts it
  on the first frame with a volume (`beginVolumeProgram`) and builds
  the pass once `KHR_parallel_shader_compile` says it is done; until
  then the globe shows no smoke and the HUD no strip. Without the
  extension the first frame waits, as the flat globe does.
- **The primary globe only.** A multi-globe layout's other globes
  show no volume in 3a.
- **Disclosure.** The flat globe's chip, in its terrain-off words, on a
  strip just above the HUD (`vrVolumeStrip.ts`); the data notice's text
  panel and the AR Place button move up above it. It shows only while
  the last frame drew the volume, so in VR the chip never discloses a
  volume that is not on the globe, which Phase 4 still owes the flat
  globe.
- **Loaded on first use.** The session imports `vrVolume` on the first
  frame the primary globe has a volume, never at entry.
- **Seen so far only in headless Chromium** (SwiftShader), on a
  two-eye harness with off-centre frusta over a latitude–longitude
  grid: the plume sits over its source and leans east as the fixture
  makes it, and a box between the eye and the plume stays in front of
  it. Nothing has run on a headset.

**Timing it on the Quest.** The fixture is dev-server only, and WebXR
needs a secure page, so the dev server serves HTTPS when
`DEV_HTTPS_KEY` and `DEV_HTTPS_CERT` name a key and a self-signed
certificate (with the machine's LAN address in its subject alternative
names) and `VITE_HOST=0.0.0.0` exposes it. On the headset open
`/?volumeFixture&vrStats`, click past the certificate warning, and
enter VR: a panel left of the HUD reads the frame interval's median and
95th percentile over the last two seconds, the frame rate delivered
and how many frames ran long (a missed deadline each), the march's
size and steps, and its GPU time where the browser offers a timer
query. `?vrVolumeScale=` (0 to 1) and `?vrVolumeSteps=` (the steps
every ray takes, past the 64 cap too) time other settings in the same
scene. The first seconds after the smoke appears are not steady state:
the atlas has just been uploaded, and without parallel compilation the
shader's compile lands in one of those frames.

Not yet: the flat globe's own pass is not paused while a session runs.
On the Quest the page is out of sight during an immersive session and
its animation frames are expected to stop (not yet checked), so it
should not matter there; on desktop Chrome driving a
PC headset, a flat globe that repaints (auto-rotate, a playing volume)
marches at full resolution on the same GPU as the headset's frames.

### As built (3b)

- **Stepped buttons on the strip**, a − and a + either side of each
  half: "− Heights ×50 · 0–12 km +   − Opacity ×1 +". A ray cannot
  hold a slider steady, so a press moves to the next of a few round
  factors, 1-2-5 steps (heights 1, 2, 5, 10, 20, 50, 100 and 200×;
  opacity 0.1, 0.2, 0.5, 1, 2, 5 and 10×), whose ends are the flat
  sliders' ends, so the headset reaches what the sliders reach and
  the strip prints its factor exactly. A factor set between stops on
  the flat screen goes to the nearer stop in the direction pressed,
  never past one. Opacity is a gain on the extinction the volume
  opened with, read to two figures as the chip reads it. The opacity
  is said at 1× too, since it has buttons beside it.
- **The flat controls' rules.** A step changes every panel's volume,
  as the flat controls do (`setVolumeView` in `main.ts`, shared with
  them), and closes the flat controls if they were open, since they
  hold a copy of the view and their next change would put it back.
- **A button at the end of its range is dimmed** and does nothing:
  no box and a hollow glyph, a shape apart from a live button's as
  well as a colour. The strip is solid to the controller: a press
  anywhere on it stays on it, so a dimmed button or the words never
  grab the globe or open a browse card behind them, which the strip
  draws over.
- **The thumbstick over the strip, not over the volume.** The plan
  asked for it "when the pointer is over the volume", but over the
  globe the thumbstick zooms, and a volume covers most of a regional
  globe once 3c flies to it, so zoom would be lost exactly where it is
  wanted. A push that starts with the ray on the strip steps the half
  the ray is on: forward up, back down, past 0.6 of its travel (a stick
  drifting off rest does not step), once per push and every 450 ms
  while held, as the browse panel takes the stick to scroll when the
  ray is on it. What a push is for (a step, a browse scroll or a zoom)
  is decided when the stick leaves rest and kept until it returns: a
  ray that drifts onto the strip mid-zoom steps nothing, one that slips
  off it mid-step does not zoom, and a browse scroll no longer turns
  into a zoom when its ray leaves the panel.
- **Sizes**, after the Section 508 review held the first ones (3.3 cm
  buttons in a 4.2 cm strip, about half Meta's minimum for a ray) to
  Meta's guidance of 2.5 to 3 degrees and 12 mm apart: the strip is
  7.5 cm tall and its whole height takes a press, and each button's
  collider reaches past its drawn 4.2 cm box into its words and the gap
  between the halves, 7.5 cm wide, with 1.2 cm between the halves. The
  HUD is 1.46 m from a seated eye and 1.65 m from a standing one, so
  that is 2.9 degrees seated and 2.5 standing. Since a collider wider
  than its box needs to show what a press will hit, the button under
  each ray is lit, which the HUD's own buttons are not yet. The words
  are 34 px on the 1024 px canvas, shrink to 30 px, then wrap where the
  language allows rather than lose any of the disclosure to an
  ellipsis, smaller only if the lines would run off the strip. Right
  to left, the halves swap and each − stays left of its +, as on a
  number line.
- **Seen so far only in unit tests**, through the real raycasts: a
  press on each button, the dimmed button over the browse panel, the
  stick's threshold, repeat and re-arm, and a held stick that crosses
  onto or off the strip. Owed on the Quest, with the data notice's
  legibility pass: each button pressed by controller and by hand
  tracking, seated and standing, and the glyphs against passthrough in
  a bright room, where a live glyph's contrast falls to about 3.5:1.
- **Telemetry:** none added or changed. A press on the strip counts
  as the existing `hud_tap`, as the HUD's own buttons do (the data
  notice's presses are `notice_tap` since #591); a thumbstick step
  emits nothing. Noted beside `hud_tap` in
  `docs/ANALYTICS_QUERIES.md`.
- **Not in 3b:** no Reset in the headset (a factor set between stops
  on the flat screen cannot be had back in VR), no haptic pulse on a
  step or at the end of a range, and no hover on the HUD's own buttons.

### As built (3c)

- **The globe grows away from you.** Zoom was about the globe's
  centre, so its 2.5× limit already put the surface at a standing
  viewer's head, and a regional volume could come no closer. Past 1×
  the globe now recedes as it grows: its centre moves back along the
  line from the head through where it stands at 1× (its *home*), by as
  much as its radius has grown, so its nearest point stays where 1×'s
  was (`vrGlobeView.ts`). The limit is 20×, for every dataset, in VR
  and AR (the maintainer, 17 December 2026): a 10 m planet whose
  surface is still about a metre off. Up to 1× nothing changed. The
  line is the head's as it last stood with the globe at 1× or smaller,
  and is held above that, so the globe does not swing round as the
  viewer moves and never jumps when the line is taken up.
- **The panels hang from the home.** The HUD, the browse panel, the
  tour strip and overlays, the time label and the Place button hang
  from the home rather than the globe's centre, so they stay in reach
  of a globe ten metres back. They draw with no depth test, so a globe
  grown round them does not hide them, and they take the controller's
  ray first, as before. In AR the anchor and the Place button set the
  home, lifted as at 1× at most: past 1× the globe's bottom sinks
  through the table rather than the globe growing up off it, so the
  ground shadow fades out between 1× and 1.25×, where it would
  otherwise darken the passthrough far below. The sun stands off the
  grown surface (at its fixed 10 m a 20× globe reached it) and grows
  with its distance. A multi-globe layout's neighbours recede with the
  primary, their spacing turning over 1× to 2× to lie across the line
  it recedes along, so they stay side by side as seen. A two-hand twist
  turns a globe past 1× less in proportion, so its surface moves past
  the viewer no faster than at 1×, and is measured afresh whenever that
  share changes, so spreading the hands with a twist held turns
  nothing, and after every quarter turn of the hands, so cranking on
  past a half turn never swings the globe; the one-hand drag is pinned
  to the surface and needed nothing.
- **Fly-to-region on load.** The first frame a new volume draws on
  the primary globe, the globe turns the box's middle to the head with
  north up and zooms until the top of the smoke over the box's
  farthest corner is 30° off the middle of the view, over 2.5 s with
  the zoom eased in its logarithm, as the flat globe frames a volume
  on load (`frameVolume`, also 2.5 s). A volume already up when the
  session starts is flown to as well, each volume once. The smoke's
  top, not the ground, because a tall volume on a large globe stands
  a good way toward the eye: from a standing viewer, framing the
  ground puts CONUS (the HRRR test box) at 2.5× and a box about a
  state across at the 20× limit, while the fixture's smoke at the
  default 50× heights (its 12 km top then 0.094 of the globe's radius
  up) frames
  CONUS at 2.09× and Colorado at about 10.2×, the smoke over the near
  point then 0.56 m from the eye. The smoke is never framed nearer
  than 0.25 m, measured from where the globe's centre will stand,
  since past 1× its line is held and a viewer who has stepped aside is
  no longer on it. A box a hemisphere wide or tall is not flown to, by the
  flat globe's threshold (`VOLUME_WHOLE_GLOBE_DEG`, now shared with
  it). One larger than the globe shows is framed by its limb,
  the visible disc filling those 60°, since the corner's sight line
  holds only while the corner is this side of the limb. Not during a
  tour, whose own fly-tos say where to look and which this one would
  cut short. On a CONUS globe at 2.5×, 10 km at 30× is about 6 cm, not
  the ~19 cm the note below supposed; the viewer zooms on from there.
- **Every fly-to is north up**, a tour's too: the meridian through the
  point runs up the view. The flat globe keeps whatever bearing its
  viewer has turned it to; the VR globe has no bearing apart from its
  whole orientation, and the turn was the shortest from no turn at
  all, which for a point on the far side from 90°W rolled the globe as
  far as upside down. Seen from nearly overhead (an AR globe on the
  floor, the viewer standing over it) world up says little about
  which way is up the view, so between 35° and 15° from vertical it
  gives way to the view's own up.
- **The fly-to gives way to the viewer.** A turn that would sweep a
  large globe's surface past the eye is taken at a smaller scale, at
  most π over the turn times 1× (a 20× globe turned a quarter round
  shrinks to 2× for it and grows back, and half round to 1×), as
  MapLibre's `flyTo` zooms out over a long pan. A grab, a pinch or a
  stick zoom (or phone AR's zoom slider) cancels a fly-to, checked
  every frame, so one already
  under way when a tour step flies cancels that too, and the globe
  never fights the hands; the region's fly-to waits while the viewer
  has hold of the globe. A tour step waiting on a cancelled fly-to goes
  on at once. A fly-to stops a spin still coasting from a release,
  which would otherwise carry the globe off its target afterwards.
- **Your head in the smoke needed no new code.** 3a's march already
  starts at the eye when the eye is inside the shell, and sees out
  through the Earth from inside it (`marchSpan`, tested in
  `volumeRaymarch.test.ts`); the composite's quad is then the whole eye
  (`shellScreenBounds`, tested), and its depth is the near plane's, so
  nothing in the scene is drawn over smoke the head is in. A hand held
  up inside the smoke is covered by it, the approximation 3a chose.
  The near plane (1 cm) clips only the globe's own surface, which is
  not drawn from inside. Since the surface stays a metre off at any
  zoom, the head is in the smoke only by stepping or leaning in, with
  the Heights factor standing the smoke that tall.
- **Seen so far only in unit tests** (`vrGlobeView.test.ts`,
  `vrInteraction.twoHand.test.ts`): the nearest point held at every
  scale, the line held past 1×, CONUS's framing, a corner and the
  smoke's top over one at exactly 30° on a receded globe, the limb at
  30° for a region past it, north up wherever the point was and from
  overhead, the fly-to's zoom schedule, the gaze read on a receded
  globe, and a twist held while the hands spread. Owed on the Quest:
  the fly-to on the fixture, and whether its turn and zoom are
  comfortable; a zoom to 20× and back by stick and by pinch; AR
  placement then zoom; the head in the smoke; and the march re-timed
  at the framed view and at 20×, where 3a's numbers no longer hold,
  since the composite then covers the whole eye. Expected, not a bug:
  the base map is soft at 20×, its texture stretched over a 10 m
  globe.
- **Telemetry:** no event or field added. The VR `camera_settled`
  `center_lat` / `center_lon` are now the point under the gaze: they
  were cast against a sphere twice the globe's size, which read the
  far side once the head was inside it, and the longitude came out as
  90° minus the true one. `vr_interaction` `thumbstick_zoom`'s
  magnitude, the log2 of the scale ratio, now reaches about ±6.1
  rather than ±3.1, the limits being 0.3 and 20; a `pinch` released on
  a globe past 1× reads fewer rad/s, since the twist turns it less;
  and a `drag` past 1× more, since the surface stays a metre off. The
  VR `camera_settled` zoom is a log of the globe's size against the
  distance to its centre, which past 1× now barely moves, since the
  centre recedes as the globe grows; it was never MapLibre's zoom, and
  a better proxy (the distance to the surface) is a telemetry change
  for its own pull request. All of it, with how to read rows from
  either side of the deploy, is in `docs/ANALYTICS_QUERIES.md`;
  `TELEMETRY_SCHEMA_VERSION` is unchanged, the maintainer's call.

### As built (3d)

- **The flat globe's readout, along the controller's ray.**
  `pickVolumeRay` now makes a pixel's ray and hands it to
  `pickVolumeAlong`, which reads along any ray in MapLibre's globe
  frame by Part 6's rules: the sample that shows most names one cell by
  its exact code, a ray the volume barely changes reads nothing, and
  where it may show but cannot be read the answer is "not available"
  rather than the surface behind. The pass's `pickAlong` reads by the
  view the last frame was drawn with, and `vrVolume`'s `pick` takes a
  ray in the scene into the globe's frame (`globeFrameRay`) with the
  globe's world matrix as the last march drew it, so the readout reads
  the volume where the viewer sees it. The gate's test puts a camera at
  a controller outside a placed, turned, 1.7× globe, aimed obliquely at
  smoke, and finds its centre pixel and the controller's ray read the
  same cell; the ray starts at the controller, so smoke behind it is not
  read.
- **Not from inside the Earth.** A controller reached into a globe
  grown past 1× meets no mesh there (the sphere is drawn from outside),
  so its ray counts as open, and the march's rule that a camera inside
  the shell sees out would read smoke on the far side, through the
  planet. `readableGlobeRay` refuses a ray that starts inside the
  Earth, aimed in or back out alike; one that starts in the smoke over
  it still reads. Starting such a ray where it leaves the sphere would
  read outward too; a hand is rarely in there, since the grown globe's
  near side stays a metre off.
- **Which rays.** `vrInteraction`'s `openRays`: each controller whose
  ray's dot ends on the primary globe, or on nothing (smoke stands past
  the limb, where a ray meets no mesh), in controller order, as the
  last frame aimed them. Not a ray on a panel, its blank middle
  included, since panels draw over the smoke; not one on a secondary
  globe, which has no volume; not a controller three has hidden for
  want of a pose. A cell either ray reads is the reading, the first
  controller's where both read one; only where neither reads a cell do
  the words for a value not read stand, so one hand on the smoke's
  unreadable edge never hides what the other reads.
- **Volume first, then the surface, along the same rays.** While a
  volume is drawn on the primary globe, the probe (still 10 Hz) reads
  it before the surface, as the flat readout does; where no ray reads
  it, the surface's value stands, read where the first open ray meets
  the primary globe (`openGlobeUv`), not through the HUD's open middle
  as a press is. A pick that throws is logged once a session and reads
  as not available.
- **A bar of its own, not the HUD's readout line.** The plan put the
  reading on the HUD's readout line. Built there first, it failed the
  Section 508 review: the title's column is a third of the HUD wide
  with a video loaded, which every volume will have once Phase 4d plays
  them, so its lines had to shrink to 30-40 px, under Meta's 14 sp text
  minimum (0.875 degrees, about 44 px at the HUD's distance from a
  standing eye), and still be cut; and the title jumped between three
  heights as a ray crossed the smoke's edge, hiding the data-missing
  notice. So the reading has a bar of its own on the volume strip
  (`vrVolumeStrip.ts`), above the controls, the HUD's full width and
  9.4 cm tall, its text at weight 600: the value at 56 px in the
  readout's face over its level's height ("2.5 km above ground",
  `formatVolumeLevel`) at 52 px in the text's; or the flat globe's "3D
  value not available here" at 52; or, while no ray reads anything, a
  dimmed "Point at the 3D layer to read its value". Nothing is under
  48 px, near Meta's 18 sp comfortable size, since the level says where
  the value is. The words for a value not read and the hint wrap to a
  second line at 48 px before anything is narrowed, and a line too long
  even then is narrowed by the canvas, never cut. The bar is there
  whenever the strip is, so nothing above it moves as a ray crosses the
  smoke's edge, and the HUD's title stays lifted while the strip shows,
  so it holds still too; otherwise the title's column is as it was
  before 3d, the notice included. The bar stops a ray as the strip
  does: a press on it does nothing rather than grab a globe hidden
  behind it, and the thumbstick there does nothing either, neither a
  zoom of that globe nor a step of a half the ray is not on. The AR
  Place button and the notice's text panel rise above it with the
  strip.
- **No place.** The flat readout begins with the cell's coordinates;
  in a headset the ray points at the cell, and the surface's readout
  there is a value alone.
- **Held, and kept while pointed at.** A reading stays up 450 ms after
  the rays stop reading anything (`holdVolumeReadout`; to the readout's
  next 10 Hz tick, so 450 to 550 ms), so a hand drifting off a wisp, or
  sweeping across thin smoke, does not flash the bar between a value
  and the hint; a new reading replaces it at once. A ray on the bar
  itself keeps the reading for as long as it stays there, since a
  viewer may point at what they read (WCAG's content on hover, in a
  headset). The surface's readout returns to the HUD only once the bar
  has nothing to show, so two numbers from two layers, in one face and
  colour, never stand at once. A volume coming or going is read at
  once, not at the next tick, so the bar is never drawn empty.
- **A laser, not a line of sight.** The cell read is the one that shows
  most along the controller's ray, which is not the eye's: aimed from
  the hip at a plume, the ray can meet its side where the eye sees its
  top, or read smoke the eye sees past. The ray's dot still lands where
  the ray ends, on the globe or nowhere, so at a large zoom it can sit
  well below the cell read. Moving the dot to the cell is a follow-up
  to weigh on the Quest: the readout runs at 10 Hz, so a dot placed
  from it would trail the ray.
- **Cost.** A cell along a ray is a few hundred samples on the CPU;
  each rectangle of texels the ray needs anew is read on three's
  context into a pixel buffer behind a fence and copied out by the next
  frame's `march`, kept until another timestep is shown, as on the flat
  globe (Part 6, "a readback that does not stall a playing volume",
  built in Phase 4e-3). `?vrStats` now shows
  the readout's wall-clock time, median and longest of the last 20, so
  the Quest pass can see whether a sweep across the smoke costs frames.
- **Telemetry:** none added; the readout emits nothing in 2D or VR.
- **Left for later**, from the accessibility reviews: a pinned reading
  marked as such (a ray on the bar keeps it, unmarked); a haptic tick
  when the ray first reads the smoke; preferring the hand that last
  pressed or moved where both rays read a cell (the first controller's
  wins now, so an idle hand's ray across the smoke can take over);
  scaling the HUD, strip and bar with distance where an AR placement
  stands them past 1.7 m (the HUD's text has never scaled); value lines
  that do not shift sideways as the digits change; and mipmaps on the
  HUD's own canvas, which the strip and its bar have and the HUD (since
  before 3d) does not.
- **Checked** in vitest: a pixel's ray and `pickVolumeAlong` agree;
  the controller's ray against a camera there; nothing read behind a
  ray's start, along a ray with no direction, or from inside the Earth;
  the pass reading a ray by the frame drawn; `globeFrameRay` against
  `globeClipMatrix`'s eye and a point of smoke; the open rays and the
  globe's point under them, on the globe, on nothing, on the HUD's blank
  middle, on a secondary globe and with no pose; the rays' priority, the
  hold, the keep while aimed at and the hint; the bar's sizes, its
  wrapping and narrowing, its redraws, its place above the controls,
  the ray, press and thumbstick it stops (against a globe behind it),
  and the title held still; and the `?vrStats` readout line. Owed on
  the Quest: a sweep across the fixture's smoke with `?vrStats`; the
  bar's legibility at the HUD's distance on Quest 2 and 3, and the
  monospace face Quest Browser falls back to (it has no `ui-monospace`)
  with its weight and its µ; how much AR passthrough shows through the
  bar; whether the dot below the cell read confuses; and whether the
  stack hides smoke someone wants to read, since at 1× the bar's top
  stands about 0.40 m below the globe's centre (0.15 m nearer the
  viewer) and the globe's bottom at 0.50, so it covers the lowest few
  degrees of the disc and stops rays there. If it does, lower the HUD
  by the bar while the strip shows.

### The plan's notes, and where they went

- **A child of the globe.** The atmosphere shell is deliberately *not*
  a child, because air doesn't spin with the planet. Smoke data is
  attached to the ground, so this shell rotates and pinch-zooms with
  the globe. *Built (3a)* by putting the globe's world matrix into each
  eye's matrix (`globeClipMatrix`) rather than by parenting a mesh.
- **Scale.** On the 0.5 m globe, 10 km at 50× is 39 mm. Zoomed so that
  CONUS spans a tabletop (a ~4 m-radius globe), 30× gives plumes of
  ~19 cm, which is roughly the video. Regional volumes in VR therefore
  want a **fly-to-region** on load (scale and turn the globe so the
  bbox faces the viewer), or nobody finds them. *Built (3c)*, with
  the globe growing away from the viewer past 1× so a 20× limit keeps
  the surface out of their head.
- **Your head in the smoke** is a normal case, not an edge case. The
  back-face start handles it. The near plane still clips, and how that
  looks is owed with Phase 3's VR path (the march page has no headset
  view). *Phase 3c:* nothing to build (the march starts at the eye and
  the composite's depth is the near plane's); seeing it is owed on the
  Quest.
- **No terrain in VR**, so the floor is the sphere and above-ground
  heights sit on it correctly. If VR terrain displacement is built
  later, it lifts the floor the same way the 2D path does.
- **Controls.** Exaggeration and opacity on the VR HUD (`vrHud.ts`)
  as stepped buttons, plus the thumbstick when the pointer is over the
  volume. *Built (3b)*, with the thumbstick over the strip rather than
  the volume, so it still zooms the globe.
- **Budget.** Quest 3, stereo, 72–90 Hz: step cap, early exit, bbox
  clip, foveation. **Measured 14 December 2026: that is not enough.**
  At the headset's full resolution 64 steps take 21.8 ms a frame
  (§Quest 3 in stereo), so render the volume to a half-resolution
  target per eye and composite from the start, which three's XR camera
  array makes possible but not pleasant. *Built that way in 3a.*
- **Phone AR** (screen-tap, `vrZoomOverlay.ts`) takes the mobile step
  tier.

---

## Part 6 — Reading values out of a volume

### Picking is a march, not an unproject

The 2D readout asks MapLibre where the cursor hits the globe
(`e.lngLat`) and samples the texel there. **For a tilted, exaggerated
volume that answer is wrong.** The surface point under the cursor is
*behind* the smoke you are pointing at. With 50× and 60° of pitch, it
can be hundreds of kilometres away.

So picking runs the TypeScript mirror of the march, on the CPU, for
the one ray under the pointer, over a snapshot of the assembled
timestep. The snapshot is read back from the array the pass samples,
not from the frames: with `F > 1` a timestep's earlier frames have
left the video element by the time it is shown. And it is read only
where the ray goes. The march's sample positions need no texels, so
they are found first, and only the rectangle of texels they touch
(and the one beyond, for interpolation) is read from each level,
`L` reads per new rectangle, kept until another timestep is shown.
Reading whole layers would be about half a
gigabyte a timestep at native resolution, where a tilted ray's
rectangle is a few hundred texels across. It reports the sample that
contributed most (its opacity × the transmittance so far): **lat, lon,
its level's height, value**, from one voxel's exact code (as built, below).
Height is
given above ground and above sea level (the surface tile turns one into
the other). When the dataset carries pressure, it is given as well:
"3.1 km above ground · 4.7 km above sea level · 563 hPa". When the
heights came from a standard atmosphere, the readout says they are
approximate. One ray of
240 samples (up to 4096) against a typed array is well under a
millisecond. The same function
serves the VR controller ray (`pickVolumeAlong`, Phase 3d), and because it is the same maths as the
shader, picking and drawing agree about what is along the ray. They do
not sample it at the same points: the picture jitters each pixel's
samples and the readout takes the middle of finer steps, so near a
sharp edge the two can favour neighbouring cells (as built, below).

Building it comes before any volume can be published (the
maintainer's decision, 3 December 2026; Phase 2f): a picture a person
cannot read numbers from is not one to put in front of them. The
first slice reports height above ground and the value. Height above
sea level needs the surface tile, which the assembly keeps since 2e
and the readout does not yet read for it; pressure needs the pressure
tiles, which the assembly copies nowhere yet.

**As built (2f's first slice, revised after its review, 4 December
2026).** `marchFootprint` finds the texels per level, one rectangle per
stretch of the ray that meets the level: a ray past the limb meets each
level above its lowest point twice, going down and coming up, a
thousand kilometres apart at 50×, and one rectangle over both read
millions of texels where one per crossing reads a few hundred thousand.
`VolumeAtlas.readShown` reads them, 16 texels wider each side, and keeps
up to eight readbacks a level until another timestep is shown, which
with `F = 1` is every decoded frame while a volume plays.
`pickVolumeRay` is the readout's pure half (`VolumePass.pick` hands it
the rays and view it last drew with and the readback), so its rules are
unit-tested rather than held only by the parity harness:

- **Steps fine enough to name every level.** The picture's 64 steps
  over 12 km are 187.5 m tall, so the middle of the lowest sat 94 m up,
  nearer the 100 m level than the ground's: no reading could name the
  ground level, where a smoke plume is densest, while the jittered
  picture drew it at a quarter of pixels. The readout takes at least
  twice the column's height, plus the most a lifted floor raises it,
  over its closest level spacing in steps (`volumePickSteps`, 240 for
  the plan's levels with no terrain, capped at 4096).
- **A drawn cell, never "No data" over drawn smoke.** The reported cell
  is the nearest level's nearest texel, unless that code draws nothing
  under the opacity rule (`sampleOpacity`: in the transparent band, or
  the bottom of a value volume's scale, which is clear air whether or
  not a band is declared) while the sample was drawn smoothed: then it
  is the cell, among the eight the sample blended, that adds most to
  the sample's opacity (its weight in the blend times its own opacity).
  Still an exact code, never an interpolation. The one exception is a
  palette that hides codes on both sides of codes it shows: a blend of
  two hidden codes can land on a shown one, no tap adds opacity, and
  the nearest is reported. With grid cells shown, the cell drawn is
  reported, its level from the height table as the march takes it.
- **Four 8-bit steps of the mirror's alpha.** A pixel the volume
  changes by less looks like what is behind it, and is left to the
  surface's readout. That is the readout's own mid-step alpha, not the
  drawn pixel's, which jitter moves a little.
- **"Not available", never the surface behind.** Where a ray would read
  back more than a million texels with the margin, or the read or the
  pick fails (a throw is logged once a volume), the strip says the 3D
  value is not available there, with no place:
  the surface point under the pointer is the answer this section rules
  out. Over a volume the readout is tried before the surface and off
  the globe too, since a column can rise past the limb, but not off the
  canvas, where a dragged finger is still reported. Near the cap the
  same words can appear over clear air, since what the ray would cross
  is counted before anything is read. On a lost context there is no
  reading at all.
- **Read again where the pointer rests.** After a camera move ends the
  readout is taken again at the last pointer position, on the next
  frame MapLibre paints rather than at `moveend` itself, so it reads
  the picture the person sees. A mouse drag moves no pointer event
  (MapLibre takes them while it drags), so the release is what records
  where the pointer rests. A finger is read once where it lifted and
  then forgotten, since nothing is resting there afterwards, and the
  mouse events a browser sends after a tap count as the finger's. The
  readout is not taken while a finger is moving the camera, where each
  read can wait for the GPU. Promoting another panel moves the strip
  to the new primary globe and hides it until the pointer moves.

The place reported is the voxel's centre, and the height its level's,
rounded to the metre before the unit is chosen and given to two decimals
of a kilometre above one, so a level at 1,250 m is named as itself; the
level at the ground (one that rounds to 0 m) reads "near the ground",
unhedged, or, for a volume whose layout says the gap under the
lowest real level above the ground was held, "near the ground (value
from the lowest data level above it)"; a lowest level above it is named by its height. The readout names one
cell, at the point on the line of sight that shows most, which is not
always the cell that adds most to the pixel over the whole line (the
review found the two the same in about half of readings on the
fixture). Which cell that is depends on the drawing: on the fixture at 240 steps, the review found
58% of readings naming a different cell between opacity ×0.5 and ×2,
and 33% a different level. The strip names each reading as the "most
visible grid cell", and the chip's description, the colorbar's caption and
both controls' hints say which settings move it (4e-2). A reading that did not
move with the drawing would sometimes name a cell that is not what
shows; the vertical profile (Phase 5) is the answer to the column.
`check:volume-parity` holds the readback byte for byte against the
layers, a level read in two places included, and the readout against
`pickVolumeRay` over the frame's own texels, a lifted floor included,
with fourteen deliberate faults between them.

**Not yet, and owed before a volume is published (Phase 4):** (the
keyboard reading, the strip's room and what Orbit is told are built in
4e-1, [`VOLUMETRIC_PHASE4_PLAN.md`](VOLUMETRIC_PHASE4_PLAN.md#as-built-4e-1),
and the wording, from saturation to the dependence on the drawing, in
[4e-2](VOLUMETRIC_PHASE4_PLAN.md#as-built-4e-2); the readback that does
not stall in [4e-3](VOLUMETRIC_PHASE4_PLAN.md#as-built-4e-3), its
measurement on a device still owed)

- **A keyboard way to read a volume** (WCAG 2.1.1). Today only a
  pointer reads one; Analyze and Orbit's `probe_value` reach a 2D
  dataset's values without one, and neither reads a volume. The
  smallest fix reads the centre of the canvas after a keyboard move and
  announces it once through the page's announcer.
- **A readback that does not stall a playing volume.** Each new
  rectangle was a synchronous `readPixels` on MapLibre's own context,
  which waits for the globe's frame to finish, and with `F = 1` the
  cache empties on every frame of playback. Built in 4e-3: read a frame
  or two late through pixel buffers and a fence (`requestShown`,
  `collectReads`), the strip keeping what it showed meanwhile; the
  measurement on a native atlas is still owed.
- **The strip's room.** A volume reading is about half as long again as
  a 2D one, and from 600 to 757 px wide it covers the data's time
  label; with `dir="rtl"` the strip already does at every width
  (pre-existing: its inline `left` is a physical side).
- **What Orbit is told.** Orbit's view context copies the strip's text
  under the label "Globe center", which was already wrong for a
  pointer's place and now carries a voxel's height and value.
- **Saturation and the transparent band in words.** A code of 255
  prints `vmax`, which for HRRR is the p99.9 cut where plume cores
  read; and a code in the transparent band reads "No data" where for an
  amount it is data too faint to draw. Both are the 2D readout's
  wording too, so the change is to both. So is the quantisation step
  each reading carries: it is `(vmax − vmin) / 255` where a declared
  no-data band leaves `255 − dataMinLuma` codes for the scale.
- **The held near-surface level.** `nearSurface: 'held'` is provenance
  for the readout, and the readout does not report it yet; for HRRR the
  held gap is about 10 m, for pressure-level sources up to a couple of
  hundred metres.
- **The chip's hedge.** Heights from a standard atmosphere are
  approximate "on every surface" (Decisions), and the chip's span is
  not yet marked as such where the strip's heights are.
- **The readout's dependence on the drawing, where a reading is seen.**
  A reading is one cell at the most visible point on the line of
  sight: not the column's total, its maximum, or the cell that adds
  most over the whole line. That is said in the colorbar's caption,
  which shows only with the legend on, and in the opacity hint; not on
  the chip, the strip, or the exaggeration control's hint, though
  exaggeration moves which cell shows most as well.

### Analysis that only a volume allows

All drawn from the same snapshot, reusing `analyzeCharts.ts`:

- **Vertical profile at a point**: value against height, the volume's
  "sounding". `renderZonalChart` already draws a profile against a
  vertical axis.
- **Curtain along a transect**: the existing two-point transect tool,
  but the result is an image of distance × height, not a line. This is
  the most useful thing to build after the volume itself. A plume's
  injection height becomes something a person can read.
- **A pressure axis** on both, when the dataset carries pressure:
  height above ground, height above sea level, or pressure on a log
  scale, the way soundings are drawn. On the curtain, a pressure axis
  is computed column by column from the carried pressure, so isobars
  bend over terrain and through warm and cold air as they really do.
- **Statistics** weighted by volume (cell area × layer thickness), not
  area. `datasetStats.ts` already weights by true spherical cell area,
  so this extends it rather than replacing it.

Orbit answering questions about heights is out of scope for v1. It
belongs in [`LLM_INTEGRATION_OPPORTUNITIES.md`](LLM_INTEGRATION_OPPORTUNITIES.md)
once the readout exists.

---

## Part 7 — Surfaces that show the 2D companion instead

| Surface | Why no volume | Shows |
|---|---|---|
| Multi-monitor outputs (`sos-equirect`, `projector-warp`) | No viewer; a march baked for one eye is wrong on a physical sphere | Companion |
| Web output page (Second Life) | Same | Companion |
| Publisher thumbnail | A thumbnail is a 2D globe | Companion (an oblique render is a later nicety) |
| A device that misses the step budget at the lowest tier | Better a correct 2D field than a slideshow | Companion, with a notice |
| A reader that doesn't know `volume` | It ignores the field | Companion, by construction |

---

## Phases

| Phase | What | Gate |
|---|---|---|
| **0 — spike** | Offline atlases from a few HRRR forecast hours (a script, not zyra), in two plans: near-native at `F = 1` and native at `F = 2`, both HEVC 8192×4096, plus a 4096×2048 H.264 control. Encode through the repo's exact data-encoded argv, with HEVC swapped in. In the browser: per-level round-trip error, seam bleed against gutter width (0/4/8/16 px), and a standalone march page (like `/luma-check/`) timed on desktop Chrome, an iPhone and a Quest 3. For `F = 2`: bitrate against `F = 1` at equal error, with and without per-timestep keyframes; header reads surviving encode; how often assembly drops a frame on a loaded Quest; seek-to-timestep latency. Offline, from HRRR `wrfprs`: hypsometric heights against HRRR's own `HGT`, and carried pressure against HRRR's own after encode/decode | **Gating.** Seam bleed or Quest frame time can sink the design. The `F = 2` numbers decide whether native resolution is worth a second frame. The pressure measurements decide whether the fallback tier and the pressure slots are worth building. **Offline half reported 3 December 2026** ([§Phase 0 results](#phase-0-results)): seam bleed passes at 8 px, both pressure measurements pass, `F = 2` costs about 1.2× in bits. **Device half reported 12–14 December 2026** (iPhone 16 Pro Max, Quest 3 in its 2D window, desktop Chrome): every device meets its step budget in a flat window, assembly drops nothing outside the phone's jitter, a keyframe per timestep cuts seeks 2–4×. In stereo the Quest holds 90 Hz at 64 steps only at half resolution per eye |
| **1 — format** | `src/types/volume-layout.ts` (type, fail-closed parse, level lookup, slot addressing across frames, header decode, pressure reconstruction) and the TS mirror of the march. Pure, unit-tested | Federation Reviewer on the type. **Built 3 December 2026** (`src/types/volume-layout.ts`, `src/services/volumeRaymarch.ts`). The Federation Reviewer's gate items are in: the layout is versioned and carries its own box. Whether its closed choices (`projection`, `verticalDatum`, `heightSource`) cross the wire as strings or as closed enums is escalated to the maintainer and recorded as "What Phase 4 owes the contract" under [§The wire](#the-wire-why-the-atlas-is-not-datalink). The Code Reviewer's findings are fixed: ratio sub-tiles round down to the CTU grid so the native plan keeps its pressure, the march reads the shader's level table, and a camera on the ground no longer sees through the planet |
| **2 — flat screen** | The array-texture assembly (`F = 1` first, then `F > 1` with headers), the `earthTileLayer` pass, controls, disclosure chip, tilt on load, terrain lift. Develops against static atlas fixtures behind a dev-only flag. The march's GLSL and its WebGL parity harness are built (2a, 3 December 2026; §Testing), and so is the assembly, `F = 1` and `F > 1` with headers (2b, `volumeAtlas.ts`; §Testing), and the pass on the globe over a synthetic fixture behind the dev server's `?volumeFixture` (2c, `volumePass.ts`, `volumeFixture.ts`; Part 4), drawn last in a layer of its own after review found the stars painting over it, and held to the mirror on WebGL through its own program, rays, units and blend (§Testing). The controls, disclosure chip and tilt on load are built (2d, `volumeControlsUI.ts`, `volumeView.ts`; Part 4), shown on the fixture through the path a volume dataset will take, with the atmosphere glow off and ground overlays under the volume. The pointer readout is built (2f, Part 6), ahead of Phase 4 by the maintainer's decision of 3 December 2026, and revised after its review (4 December 2026). After the 2d review the march thins a layer as it stretches and takes opacity from the value, not the palette, with `extinction: 'palette'` for an intensive field (the maintainer's decisions of 3 December 2026; Part 3, Integration). Seen so far only on SwiftShader, which is minutes a frame at desktop size; it draws nothing once MapLibre's globe-to-Mercator transition starts. The floor follows the globe's terrain (2e, 4 December 2026; Part 4): the surface tile is a layer of the array, the march stops at it, and the readout reads it first; a volume with no surface tile is drawn unlifted under terrain, and its chip says its heights start at sea level (open question 15, decided 12 December 2026) | Sci Vis Reviewer on interpolation and disclosure; 508 on controls; Web GIS on the pass |
| **3 — VR/AR** | `vrVolume.ts`, HUD controls, fly-to-region, split into 3a–3d (Part 5). **3a built 15 December 2026**: the flat globe's pass at half resolution per eye on the primary VR globe, composited and depth-tested at the shell, its chip on a strip above the HUD, a dev frame-time readout and HTTPS on the dev server ([§As built (3a)](#as-built-3a)). **3b built 15 December 2026**: stepped Heights and Opacity buttons on that strip, and the thumbstick on it ([§As built (3b)](#as-built-3b)). **3c built 17 December 2026**: the globe grows away from the viewer past 1× to a 20× limit, and flies north up to a regional volume as it loads ([§As built (3c)](#as-built-3c)). **3d built 17 December 2026**: the readout along the controller's ray, through the flat globe's readout, on a reading bar above the volume strip's controls ([§As built (3d)](#as-built-3d)) | Quest frame time measured in the real scene (3a); seen only in headless Chromium so far |
| **4 — pipeline and wire** | Sequenced into sub-phases 4a–4f in [`VOLUMETRIC_PHASE4_PLAN.md`](VOLUMETRIC_PHASE4_PLAN.md); **4a, the wire contract, is built** (migration 0063, `src/types/volume-wire.ts`, [`protocol/VOLUME.md`](protocol/VOLUME.md)), and so is **4b**, the publish path (the publisher API's volume fields and publish-time checks in `functions/api/v1/_lib/volume-publish.ts`, the atlas upload and transcode, the portal's volume step). **4d-1** loads a published volume on the flat globe from its catalog row (`src/services/volumeStream.ts`), withholds the chip until a timestep is drawn, falls back to the 2D companion with a notice, and skips framing for a tour or a camera someone moved ([§As built (4d-1)](VOLUMETRIC_PHASE4_PLAN.md#as-built-4d-1)); **4d-2** tells Orbit the volume's exaggeration and span, has Analyze say why it has nothing to measure while a volume replaces its companion, and tests that outputs, the web output page and the publisher thumbnail show the companion ([§As built (4d-2)](VOLUMETRIC_PHASE4_PLAN.md#as-built-4d-2)). zyra step (planner, height conversion, packer), companion, publish scraper, migration, serializer, schema, `wireToDataset`. HEVC delivery comes from `DATA_ENCODED_RESOLUTION_PLAN.md` Phase 1, not from here. The three things the 2d reviews left for the first real load are done (4d-1, 4d-2): Orbit's view context names a volume's exaggeration and span, since a canvas-only capture has no chip; framing on load is skipped for a tour or a camera someone moved; and the chip is withheld until the pass draws. And the publish check refuses a volume without a surface tile (open question 15; the layout admits only heights above ground, so this is every volume), since zyra has the model's surface height; the chip's sea-level wording then covers only federated volumes and a surface block the parser drops. The readout's own list (Part 6, "Not yet"): a keyboard way to read a volume, a readback that does not stall playback, the strip's room, what Orbit is told, saturation and the transparent band in words, the held near-surface level, and the chip's hedge | Can run beside 2–3 once Phase 1 fixes the sidecar, but publishes nothing until the readout (2f) is built. Native resolution over CONUS waits on HEVC delivery |
| **5 — analysis** | Vertical profile, curtain, volume stats. CPU picking moved to 2f | |
| **6 — performance and looks** | Occupancy skipping and half-res if Phase 0 needs them; the "natural" lit mode | |

Phase 0 comes first for the same reason the luma range check came
first upstream: it is cheap, and a seam-bleed or frame-time failure
is total rather than partial.

## Phase 0 results

**Status: offline half measured, 3 December 2026; device timing owed.**
The encodes, the round trips and the pressure checks ran in a Linux
container (4 cores, 15 GB, ffmpeg 6.1 with libx264 and libx265). The
march page that times desktop Chrome, an iPhone and a Quest 3 is built
and checked in headless Chromium, but a cloud container is not on a
network those devices can reach, so the devices were run from a PC on
their Wi-Fi (§iPhone 16 Pro Max onward); only the Quest in stereo is
still open (§Still owed on devices). The spike is
[`scripts/volume-spike/`](../scripts/volume-spike/spike.py); every
number below is in its `out/results.json` and `out/pressure.json`.

### The case

HRRR's 15z run on 7 June 2023, forecast hours 1–12: the Canadian
wildfire smoke over the Northeast, aloft and at the surface, over
terrain. `MASSDEN` and `HGT` on 50 native levels, fetched by byte range
from `noaa-hrrr-bdp-pds` (~150 MB an hour), are put on the plan's
fifteen heights above ground with HRRR's own geopotential height (the
default tier, through the latitude-dependent geometric correction).
`vmax` is the 99.9th percentile across every level and hour,
3.35×10⁻⁷ kg m⁻³ (335 µg m⁻³, so a code is 1.31 µg m⁻³); `vmin` is 0.
Each level is regridded nearest-neighbour onto its tile raster, step 4
of [§A value-exact packing step](#a-value-exact-packing-step). "Smoke texels" are those at or above the palette's
transparent range (code 12): 2.8% of all level texels; 83% are exactly
zero.

Four packings, each with the elevation tile:

| Plan | Frame | Codec | Grid | Level raster | Frames a timestep |
|---|---|---|---|---|---|
| near-native | 8192×4096 | HEVC | 4×4, pitch 2048×1024 | 2032×1008 at an 8 px gutter (~3.3 km) | 1 |
| native | 8192×4096 | HEVC | 3×3, pitch 2624×1216 | 2563×1186 (HRRR's 3 km) | 2, with header |
| control | 4096×2048 | H.264 | 4×4, pitch 1024×512 | 1008×496 at 8 px | 1 |
| today's 2D | 4096×2048 | H.264 | one level as the whole frame | 4096×2048 | 1 |

The encode is the repo's (`buildFfmpegArgs` for a data-encoded
rendition: `flags=neighbor`, `main`, `yuv420p`, `-preset slow`,
`-crf 18`, `-r 30`, a 180-frame GOP, no scene cuts), HEVC swapped in as
`encode-geotiff-sequence.ts` does it, the cap scaled by pixel count
(100 Mbps at 8192×4096; never reached, but it changes the stream's
signalled tier, §Still owed on devices). Frames are held as production
holds them: at
`playback_fps` 3 each timestep is ten copies at 30 fps. Decoding is
ffmpeg's; H.264 and HEVC decoding are bit-exact by specification, so its
Y plane is what any conforming browser decoder produces, and the
browser's limited-to-full expansion is applied after it. Errors are in
8-bit codes on the first copy of each timestep over the second half of
the run, after the rate buffer has settled. Bitrates are the steady
window's, from the packets: a 12-timestep clip's single opening keyframe
is 6–16% of its bytes, and a production GOP is 180 frames.

ffmpeg's gray-to-Y′CbCr conversion squeezes 0–255 into 16–235 and the
browser expands it back, so 36 of the 256 codes come back one off before
the codec touches anything
([`DATA_ANALYSIS_PLAN.md`](DATA_ANALYSIS_PLAN.md) §The transport
lattice). Every error below includes that lattice; "within one code" is
this transport's floor, not zero.

### Seam bleed against gutter width

The real case is a poor seam test: the bbox's edges are outside HRRR's
domain, so no smoke touches a seam. A second box (31–47°N, 100–66°W)
fills every tile edge with data. Seam texels are those within 4 px of a
tile edge that has another tile or the frame's margin across it (the
picture boundary has no neighbour and is left out):

| Gutter | 8K HEVC seam MAE | worst | 4K H.264 seam MAE | worst |
|---|---|---|---|---|
| 0 px | 0.72 | 12 | 1.15 | 56 |
| 4 px | 0.65 | 12 | 1.10 | 24 |
| 8 px | 0.62 | 12 | 1.04 | 16 |
| 16 px | 0.63 | 8 | 1.10 | 50 |
| all smoke texels, for comparison (8 px) | 0.69 | 17 | 1.06 | 63 |

Without a gutter, seam texels are about 4% worse than smoke texels as a
whole on HEVC and 10% worse on H.264, and H.264 carries a 56-code texel
across a seam. At 8 px they are no worse than the rest on either codec. The
gutter costs nothing measurable in bitrate. The design's 64-aligned
pitch and 8 px replicated gutter stand; seam bleed does not sink it.

### Value error

At the repo's CRF 18, smoke texels on every level:

| Plan | MAE | > 1 code | worst | Steady bitrate |
|---|---|---|---|---|
| near-native 8K HEVC | 0.79 | 16.9% | 58 (76 µg m⁻³) | 4.9 Mbps |
| native 8K HEVC, `F = 2` | 1.05 | 24.8% | 29 | 4.0 Mbps |
| control 4K H.264 | 1.34 | 34.2% | 62 | 2.2 Mbps |
| **today's 2D**, one level, 4K H.264 | 0.93 | 21.3% | 64 | 2.1 Mbps |

Per level, near-native's MAE runs 0.68–0.92 on the levels that carry
smoke; the elevation tile is 0.27 codes (4 m). Three things follow.

- **The plan's gate (per-level MAE within one code) passes for
  near-native, and is the wrong gate.** One smoke texel in six is more
  than a code off, and the worst are tens of codes, on the plume edges
  that nearest-neighbour regridding makes sharp. Across all texels,
  smoke or none, the MAE is 0.07, which is why a mean hides this.
- **The volume is no worse than what ships.** The same level encoded the
  way a 2D data-encoded dataset is encoded today has the larger tail
  (21% and 64 codes). The tail is CRF 18's, not the atlas's.
- **The cap never binds.** Every 8K encode in the matrix sits between 4
  and 33 Mbps against a 100 Mbps cap, so CRF alone sets the quality, and
  the 4K-against-8K rows compare two codecs at one CRF, which is not one
  quality target (`encode-geotiff-sequence.ts` says the same).

CRF sets the tail directly (near-native, steady window):

| CRF | MAE | > 1 code | worst | Steady bitrate |
|---|---|---|---|---|
| 18 | 0.79 | 16.9% | 58 | 4.9 Mbps |
| 12 | 0.46 | 5.9% | 22 | 8.9 Mbps |
| 6 | 0.18 | 1.1% | 6 | 17.7 Mbps |

At CRF 6 the codec's own error (before the lattice) is more than one Y′
step for one smoke texel in 46,000; nearly all that remains is the
lattice. That is 18% of the 8K cap.

**Cadence matters as much as CRF.** At 15 timesteps a second (two held
copies, or one at `F = 2`) the same CRF 18 gives near-native 1.21 codes
and 29% over one, native 1.27 and 31% with a 112-code worst texel, the
control 2.16 and 49%. The likely reason is x265's and x264's lookahead
giving more bits to a frame that many later frames copy: ten held copies
earn a timestep's first frame a lower quantiser than two do. Whatever
the mechanism, a CRF chosen at one `playback_fps` does not hold at
another, and the per-dataset planner has to measure at the dataset's own
cadence. (The 15-a-second clips are 0.8 s, so their bitrates are
indicative only.)

### Native resolution at two frames per timestep

At equal error (interpolated in log bitrate between CRFs), native costs
about **1.2× near-native's bitrate** (5.9 against 4.9 Mbps at
near-native's CRF 18 error; 11.1 against 8.9 Mbps at its CRF 12 error),
for 1.48× the texels per level: HRRR's own 3 km against ~3.3 km. Its
cost is not bits but the second decoded and uploaded 8K frame per
timestep, which is the device question below. The decoder runs at
30 fps whatever `F` is (held copies are coded as near-empty frames);
what grows with `F` is the distinct frames to copy into the array,
`playback_fps × F` a second, if the client skips held copies by their
media time. The march page uploads every presented frame, since reading
the header needs it, copies only the first of each frame into the
array, and times the two apart.

**Headers survive.** 0 bad of 528 header reads (every copy of every
frame, across the six native encodes at CRF 6–18, 3 and 15 timesteps a
second, with and without keyframes), and again after a second lossy
generation through VP9 in headless Chromium. The four-bit check passes
one corruption in sixteen; the format should spend more of the strip on
it.

**A keyframe on every timestep roughly doubles the steady bitrate**
(8.3 against 4.0 Mbps for native at 3 a second; 33 against 15 at 15 a
second). It also lowers the error (1.05 → 0.86 codes), so at equal
error the cost is about 1.6×. A production stream without them carries
one keyframe per 180 frames: spreading the clip's own opening keyframe
over a GOP puts that at about 0.3 Mbps over the steady rate (4.3 against
4.0 Mbps for native, 5.2 against 4.9 for near-native). **x265 needs
`-forced-idr 1`** for `-force_key_frames` to make keyframes: without it
each forced frame is a non-IRAP I-frame and every seek still decodes
from the GOP's start. With it, under x265's default open GOP, the forced
frames are CRA rather than IDR; no picture led any of them here, so a
seek decodes from one as from an IDR, and `open-gop=0` makes them IDR
outright. Nothing in the repo forces keyframes today, so nothing
shipped is affected; Phase 4's transcode will need it if it keeps
keyframes per timestep.

### Frames per timestep, at 30 fps

The plan said the stream runs at `F` times the companion's frame rate.
The transcode does not work that way: it reads frames at
`-framerate playback_fps` and always writes 30 fps, holding each frame
`30 / playback_fps` copies. With `F` frames per timestep the volume's
input rate is `playback_fps × F`, each frame is held
`30 / (playback_fps × F)` copies, and both streams stay at 30 fps with
the same duration. Two consequences. `playback_fps × F` must divide 30,
or the hold rounds and timesteps drift against the companion; and above
30 the `-r 30` output **drops** frames, which for a volume means dropped
levels. The planner has to refuse such a combination, not only the
client. At `F = 2` that caps `playback_fps` at 15.

### Pressure to height

Hypsometric integration up from the surface, against HRRR's own `HGT`
on its 40 isobaric levels, 1.9 million columns, forecast hours 1 and 6
(f06 shown; f01 within a few metres, except where noted):

| Method | Bias by level | RMS | 95th percentile | Worst column |
|---|---|---|---|---|
| Virtual temperature, 2 m anchor | +0.1 m (1013 hPa) to +15 m (50 hPa) | 0.5–16 m | ≤ 25 m | 53 m (66 m at f01) |
| Same, anchored on the first level above ground | the same to under a metre | | | 52 m |
| Plain temperature (no moisture) | +0.3 m to −12 m (400 hPa) | 0.5–15 m | ≤ 26 m | 49 m |
| US Standard Atmosphere 1976 | +13 m to −337 m (200 hPa) | 29–373 m | ≤ 575 m | 686 m |

The fallback tier is metres to tens of metres, as the plan expected, and
growing with height as an integration does. The 2 m anchor buys almost
nothing over the first level's own temperature. Leaving out moisture
changes where the error sits more than how large it is (−12 m at
400 hPa instead of +15 m at 50 hPa); the virtual-temperature form stays
the one to build, and the top's residual is a question for whoever
builds the tier, not a reason to drop it. The standard atmosphere's
hundreds of metres confirm refusing it unless opted into.

### Carried pressure

Thirteen heights, 0–12 km, packed the way §Pressure describes: surface
pressure in slot 14 of the near-native layout, and each height's ratio
`r = p / p_s` in a 4×4 grid of 496×240 sub-tiles in slot 15, a quarter of
the level raster's resolution, each on its own range. The client's
reconstruction (`p = p_s · r`, `r` sampled bilinearly) was compared with
HRRR's own pressure at the same heights (its native levels, ln p linear
in height), forecast hours 1–6 at CRF 18, over in-domain texels at least
two sub-texels (8 px) from the domain edge:

| Height | Mean | 99th percentile | Worst | Without the codec: mean, worst |
|---|---|---|---|---|
| 0 m | 0.96 hPa | 3.9 hPa | 10.9 hPa | 0.38, 0.8 hPa |
| 1 km | 0.87 | 3.6 | 10.2 | 0.37, 4.3 |
| 3 km | 0.75 | 3.3 | 10.5 | 0.38, 9.3 |
| 6 km | 0.60 | 3.2 | 12.7 | 0.36, 12.0 |
| 8 km | 0.53 | 3.3 | 13.6 | 0.35, 13.1 |
| 12 km | 0.35 | 2.4 | 11.1 | 0.25, 10.5 |

- **"A few hPa" holds for the bulk**: a mean under 1 hPa and a 99th
  percentile under 4 hPa at every height, against tens of hPa for the
  standard atmosphere. Near the ground the codec dominates: surface
  pressure spans 628–1020 hPa, 1.54 hPa a code, and its worst texel is
  about seven codes off.
- **The worst columns are terrain, and not the codec.** All six worst
  sit on Mount Rainier's summit or in a deep valley in southern British
  Columbia, and the no-codec maxima are the same size: a quarter-resolution
  ratio sampled bilinearly across a peak mixes a column with neighbours
  whose surfaces are a kilometre or more higher or lower. 13 hPa at 8 km is about 260 m of
  height. Fronts do not appear. Over steep terrain the readout should
  either carry the ratio at full resolution (more slots) or say that
  pressure there is approximate.
- **Pressure tiles have to be dilated into no-data.** Outside HRRR's
  domain the fields are no-data, which encodes as code 0, and code 0 in a
  ratio tile decodes as that height's lowest ratio. 12,679 in-domain
  texels (0.84%) give part of their bilinear sample's weight to a
  sub-texel outside the domain. A control run left those tiles undilated
  and changed nothing else: there, those texels err by a mean of 3–12 hPa
  between 1 and 12 km and by up to 50 hPa at 8 km, about a kilometre of
  height, so the domain's edge owns the worst list. Filled with the
  nearest valid value before encoding, the same texels err by a mean of
  0.20–0.69 hPa and at most 5.6 hPa, no worse than the core. The core's
  means are the same in both runs; its maxima move by under 1 hPa, the
  codec answering the fill rather than the fill itself. The planner rule:
  any tile the client samples linearly is dilated into no-data, as a
  gutter is into the margin.

### A finding about HRRR's near-surface smoke

`MASSDEN:8 m above ground` is hybrid level 1 again: equal in every hour
fetched to within GRIB packing precision (at most 1.6×10⁻¹⁰ kg m⁻³, an
eighth of a code), while level 1 sits 10–11 m above ground (1st–99th
percentile). So for HRRR `nearSurface: 'field'` is `held` in effect: the
0 m level is level 1 carried down. The planner should notice a
near-surface record that repeats a level, and record `held`.

### iPhone 16 Pro Max (12 December 2026)

The first device run, from the bundle served off a Windows PC on the
same Wi-Fi, in Safari and then in Chrome for iOS. Both are WebKit on
iOS, so the second run is a repeat on the same engine rather than a
second browser, and it agreed with the first. The raw results are on
the serving machine, in the bundle's `results/` folder; they are not
in the repository.

| What | Result | Against |
|---|---|---|
| Streams that decode | All four, both 8K HEVC streams among them | — |
| March, `src=png`, 48 steps at 3× | ~19–20 ms a frame | 16.7 ms for 60 fps: just misses |
| March, 32 steps at 3× | Holds 60 fps | — |
| Upload per presented frame, 8K | 100–155 ms | Playback at **5–7 fps** |
| Upload per presented frame, 4K | — | Playback at 16–20 fps |
| `F = 2` timesteps dropped by assembly | 0–8 of 40, varying run to run (Chrome for iOS: 1 and 1) | — |
| Seek, keyframe per timestep (`native8k_g8_key`) | ~632 ms, steady | — |
| Seek, production cadence (`native8k_g8`) | ~1,200 ms, varying | — |
| Bad headers | 0 of 376 | — |

What it says, so far as one device can:

- **The march is not the problem on a phone.** 48 steps at full
  device resolution lands a few milliseconds over a 60 Hz frame, and
  32 steps fits. A phone's budget is 32–48 steps, or 48 at a lower
  render scale.
- **The texture upload is.** An 8K frame costs 100–155 ms to put on
  the GPU, so an 8K volume presents 5–7 frames a second, whatever the
  march costs, against 16–20 at 4K. The bundle changes timestep three
  times a second, so at `F = 1` both keep up with it; what the upload
  caps is how smooth the globe stays while it plays, and the fastest
  playback rate a volume can be given. That is the
  number the native-or-near-native decision turns on for phones, and
  it says a phone wants the 4096×2048 rung (or a lower one), not
  native at 8K.
- **`F = 2` drops are not a keyframe effect.** They vary from 0 to 8 of
  40 between runs of the same stream, which is jitter in when frame
  callbacks land, not the GOP. The threshold at which a volume says it
  is not keeping up was measured on 14 December (below).
- **A keyframe per timestep halves seek and steadies it**, as the
  offline encodes predicted, for the ~1.6× bitrate measured above.
- **Headers survive the device decoder** as they survived the encode.

### iPhone 16 Pro Max again, with the two `F > 1` numbers (14 December 2026)

The page gained the two measurements the gate below asks for: the
header readback timed on its own (`headerReadMs`) and the longest run
with no timestep completed, in frames and in milliseconds
(`maxFramesSinceShown`, `maxMsSinceShown`). Six of the seven runs
reported at first; `native8k_g8_key` stalled once and was rerun
cleanly the next evening. The march matched 12 December: 17 ms at 32
steps, 19 at 48, 24–25 at 64, 44–47 at 128.

| Stream | Upload | Header read | Longest gap (frames / ms) | Dropped | Seek |
|---|---|---|---|---|---|
| `ctrl4k_g8` | 24 ms | — | 7 / 429 | 0 of 41 | 510 ms |
| `near8k_g8` | 118 ms | — | 3 / 494 | 0 of 40 | 1,043 ms |
| `native8k_g8` | 103 ms | 18 ms (p95 19) | 3 / 467 | 2 of 38 | 1,196 ms |
| `native8k_g8_key` | 99 ms | 17 ms (max 20) | 3 / 666 | 1 of 39 | 634 ms (613–648) |

- **The header read costs the phone 18 ms a frame** on top of its
  ~103 ms upload. The first run's 18 ms array copy (in its raw
  results) was mostly this read, which `copyMs` includes; the copy
  itself is close to free.
- **No stall outlasts about 1.5 timesteps.** The longest gap was
  430–490 ms against 333 ms a timestep, on every stream, 8K included.
- **Count the gap in milliseconds, not frames.** The page's frame
  callback handled about half the frames the phone presented, so the
  frame count reads low (3 against a timestep's 10). The "not keeping
  up" threshold should be set in time. (These runs timed each gap from
  the first frame after a completion, not from the completion itself,
  so every millisecond figure here and below reads up to a frame
  interval short; the page now times from the completion.)

### Quest 3, 2D browser window (14 December 2026)

Quest Browser (Chromium 156) on the Adreno 740, `MAX_TEXTURE_SIZE`
8192, from the same bundle. All seven runs reported, no errors, the
page visible throughout. **This is the flat browser window, not
immersive mode**: a 1280×670 canvas at 1× (0.86 megapixels, about a
quarter of the iPhone's), where stereo draws roughly ten times the
pixels. It says what the device's decoder and upload path do; the
frame-time gate for the Quest is stereo and still waits on Phase 3.

| What | Result | Against |
|---|---|---|
| Streams that decode | All four; the browser rates the 8K HEVC streams smooth and power-efficient | — |
| March, 32, 48 and 64 steps | 13.9 ms (p95 14), every plan | 13.9 ms for 72 Hz: holds |
| March, 128 steps | median 13.9–14, p95 27.8 | about 50 fps |
| Same, with a stream playing | unchanged through 64 steps; 128-step p95 42–56 ms | — |
| Upload + header read per frame | ~6 ms typical, ~40 ms p95 (header max 46) | iPhone 100–155 ms |
| Timesteps dropped / skipped / bad headers | 0 / 0 / 0 on all four streams (39–41 timesteps each, 375–383 header reads on the `F = 2` streams) | — |
| Longest gap without a timestep | 10 frames on every stream; 375 ms (4K), 477–529 ms (8K) | 333 ms a timestep |
| Seek, keyframe per timestep (`native8k_g8_key`) | 319 ms (290–326) | — |
| Seek, production cadence (`native8k_g8`, `near8k_g8`) | 1,138 and 1,090 ms, varying | 4K control: 330 ms |

- **The Quest handles 8K far better than the phone.** Upload alone reads
  0.4–0.5 ms, which is the driver deferring the work into the header's
  `readPixels`, as SwiftShader did; the sum is the per-frame cost, and
  it is a fraction of the iPhone's.
- **Assembly is not a problem on a loaded Quest**, at least at this
  render load: nothing dropped across about 160 timesteps, and the page
  handled about 90% of presented frames on the two-frame streams.
- **Keyframes per timestep make seeks 3.5× faster and steady** here
  too.
- **For the threshold**, the worst gap on any device so far is about
  1.6 timesteps (529 ms at 333 ms a timestep). A volume that has
  completed nothing for several timesteps' worth of time is not keeping
  up; three timesteps is a starting point with room over everything
  measured.

### Desktop Chrome, RTX 4090 Laptop GPU (14 December 2026)

Chrome on Windows, ANGLE over Direct3D 11, a 1920×1031 canvas at 1×,
on a 60 Hz display. All seven runs reported, no errors, the page visible
throughout. (A first attempt with the PC locked throttled the frame
clock to once a second and was discarded; its GPU timer read about
three times the figures below, likely the laptop GPU at low clocks.)

| What | Result | Against |
|---|---|---|
| Frame time, every step count, every run | 16.7 ms (p95 16.8); worst single frames 33–83 ms | 60 Hz display: holds at 128 |
| GPU time for the march, 32 / 48 / 64 / 128 steps | 0.5–1.6 / 2.3–3.6 / 3.3–4.6 / 4.4–4.8 ms | 16.7 ms |
| Same at 128 steps, stream playing | 2.6–3.3 ms | — |
| Upload per frame, 8K included | 0.2 ms (p95 0.3–0.4) | — |
| Header read, `F = 2` streams | 7.4 ms (`native8k_g8`) and 19.1 ms (`_key`) median, p95 ~30, one spike each to ~250 ms | — |
| Timesteps dropped / skipped / bad headers | 0 / 0 / 0 on all four streams, 41 timesteps each | — |
| Longest gap without a timestep | 10 frames on every stream; 384–467 ms | 333 ms a timestep |
| Seek, keyframe per timestep | 167 ms (165–237) | — |
| Seek, production cadence | 479 ms (4K), 616 ms (`near8k_g8`), 732 ms (`native8k_g8`) | — |

- **Desktop's 128-step target is met with room to spare**: under a
  third of a frame of GPU time. The GPU time barely grows from 64 to
  128 steps at this size, so the step count is not what bounds it here.
- **The header read's one ~250 ms spike** on each `F = 2` stream cost
  no timestep. Chrome rated the keyframe 8K stream not smooth (the
  other two 8K streams smooth), and it played without a drop, which
  points at the higher bitrate in its description rather than the
  decoder.

### The three devices together

| Device | 128-step frame | 8K cost per frame | `F = 2` drops | Keyframe seek |
|---|---|---|---|---|
| iPhone 16 Pro Max | 44–47 ms (60 fps only at 32 steps) | 100–155 ms upload + 18 ms header | 0–8 of 40 | ~630 ms |
| Quest 3, 2D window | ~50 fps (72 Hz through 64 steps) | ~6 ms, ~40 at p95 | 0 | 319 ms |
| Desktop, RTX 4090 | 60 fps, display-capped | ~8–19 ms | 0 | 167 ms |

A keyframe per timestep cut seek time on every device, by between 2×
and 4.4×, and the worst gap without a timestep was about 1.6 timesteps
on any of them.

### Quest 3 in stereo (14 December 2026)

The page gained `xr=1`: an immersive-vr session, entered on a press,
drawing the same march once per eye into the headset's framebuffer and
timed by the session's frame clock, with the globe 2 m in radius in
front of the viewer and held still. WebXR needs a secure page, so the
bundle's server also served HTTPS with a self-signed certificate. The
session ran at 90 Hz with fixed foveation at its maximum. Full
resolution was 1680×1760 per eye (5.9 megapixels a frame across both,
about seven times the 2D window); half was 840×880.

| What (median, p95) | 32 steps | 48 | 64 | 128 |
|---|---|---|---|---|
| March, full resolution | 11.9 (15.3) | 16.5 (23.4) | 21.8 (24.5) | 40.7 (46.4) |
| March, half resolution | 11.1 | 11.1 | 11.1 (11.5) | 16.2 (18.1) |
| Full resolution, native 8K stream playing | 15.0 | 19.4 | 24.8 | 44.7 |
| Half resolution, native 8K stream playing | 11.3 (14.2) | 11.4 (16.1) | 14.0 (19.2) | 22.8 (33.6) |

A 90 Hz frame is 11.1 ms, a 72 Hz one 13.9 ms.

- **The 64-step VR budget fits only at half resolution.** At full
  resolution 32 steps fits 72 Hz and nothing fits 90; at half, 64 steps
  holds 90 Hz with p95 11.5 ms, and 128 steps runs at about 60 fps. The
  cost scales with pixels times steps, about 0.055 ms per step per
  megapixel at full resolution. Phase 3 should build the half-resolution
  pass the budget bullet above named as a fallback.
- **A playing volume costs about 3 ms a frame more**, which at half
  resolution leaves 48 steps at 90 Hz and puts 64 steps on the 72 Hz
  line (14.0 ms against 13.9). So a playing volume in VR wants half
  resolution and either 48 steps at 90 Hz or 64 with the headset at
  72 Hz.
- **Under stereo load assembly drops a timestep now and then**: 3 of 37
  at full resolution and 2 of 38 at half, against none in the 2D
  window. The longest gap was 566 and 506 ms (1.5–1.7 timesteps).
  Upload plus header read was about 6.6 ms median at full resolution
  (21 ms p95) and 5.1 at half (14 ms p95). One run of each, so the drop
  counts are indicative.
- **Frame callbacks keep firing inside the session**: 4 of 246 frames
  at full resolution and 1 at half needed the page's fallback poll, so a volume's assembly can
  rely on `requestVideoFrameCallback` in VR.

Not measured: the 72 Hz mode itself, and the other streams in stereo.
Seeks stay with the 2D runs.

### Still owed on devices

Nothing for Phase 0. Phase 3a's half-resolution pass is built and owes
its timing in the real VR scene on the Quest 3 (Part 5, "Timing it on
the Quest"); the 72 Hz mode and the other streams in stereo were not
run.

**What headless Chromium showed** (`spike.py page --headless`; its
renderer is SwiftShader, so its timings say nothing about a device):
every plan loads from its decoded frames and draws the same volume, the
native plan assembled from its two frames. The video path ran through VP9
copies, since that Chromium has no HEVC decoder (it plays the control's
H.264, which went the same way for a like-for-like check; an earlier
version of this paragraph said it played neither). On the 4K control it
assembled 17–18 timesteps in playback, across runs, with none skipped,
and all five seeks landed. (An earlier version of this paragraph said 54
timesteps with none *dropped*: the 54 counted completions during the
seek pass, and a one-frame timestep cannot be dropped, only skipped
whole, which the page now counts.) On the
native plan's two-frame stream it played at a sixteenth of real time
(software cannot decode 8K faster) and assembled 9 timesteps from both
frames, none dropped or skipped, no bad header. Seeks on the two-frame
stream were not timed there; the per-timestep-keyframe encode is in the
page as `native8k_g8_key` for the devices to time them.

**The device bundle.** `python3 scripts/volume-spike/spike.py page
--bundle` zips the page, its seven runs and its server into
`out/volume-spike-devices.zip` (23 MB), which needs nothing but
Python 3 (the bundle's server ran on 3.11; building the bundle needs
3.11 or newer, with the libraries `spike.py` lists): unzip it on a machine the devices can reach, run
`python3 serve.py`, open the address it prints on each device, name the
device and press **Run all**. Each run posts its result back to the
server, since over plain HTTP on a LAN the browser withholds the
clipboard and a headset has no other way to hand numbers over; each
gives up after three minutes and moves on. The flow was checked end to
end in headless Chromium against the unzipped bundle: seven results
saved, the H.264 stream played, and the three HEVC runs failed cleanly
with the browser's own error and the probe's answer recorded.

The bundle's 8K streams are the matrix's production-cadence encodes
again at a 30 Mbps cap: identical to them but for two bytes, the tier
flag. With the buffer at twice the cap, the matrix's 100 Mbps overflows
level 6.0 Main tier's 60 Mb buffer, and x265 signals **High tier**
(`hvc1.1.6.H180.90`) for a stream that never comes near the cap. The
8192×4096 HEVC variant that decoded on all seven devices in
[`DATA_ENCODED_RESOLUTION_PLAN.md`](DATA_ENCODED_RESOLUTION_PLAN.md)
§Phase 0b was uncapped, which x265 signals Main tier (`L180`), and the
copies match it. (Its 7200×3600 clip at a 77 Mbps ceiling signals High
tier, reproduced from its settings, and Windows Chrome, iOS Safari and
the Quest 3 played it, so High tier is probably not a refusal on these
devices; Main tier keeps it from being a question.)

The numbers the gate needs:

- **Frame time** at 32, 48, 64 and 128 steps (`src=png` times the march
  alone): desktop Chrome against 128, the iPhone against 48, the Quest 3
  against 64, in stereo for the Quest once Phase 3 exists.
- **Upload and assembly** with `src=video`: upload time per presented
  frame and array-copy time per distinct frame, timesteps dropped by
  assembly (a timestep superseded before every frame arrived) and
  skipped outright on a loaded Quest, bad headers. With `F > 1`, also
  the header readback's GPU wait, paid on every offered frame, and the
  longest run of frames with no timestep completed (`VolumeAtlas`'s
  `framesSinceShown`): a device whose frame callbacks keep landing on
  the same frame of every timestep completes none, and the volume stops
  without an error, so a video volume needs, before one plays, the
  threshold at which it says the volume is not keeping up.
- **Seek to timestep**, timed to the target's assembly, with and without
  per-timestep keyframes (`native8k_g8_key` against `native8k_g8`).
- **Whether the volume's own 8K streams play.** No longer the open
  question it was: `DATA_ENCODED_RESOLUTION_PLAN.md` §Phase 0b found
  8192×4096 HEVC decoding on all seven browser/device pairs it tried,
  the iPhone and the Quest 3 among them. Each run also records the
  browser's own answer (`canPlayType`, `decodingInfo`) before it tries.
- **Your head in the smoke** in VR (Part 5): how the near plane's clip
  looks, which waits on Phase 3's VR path rather than this page.

### What this changes, and what is for review

Made in this revision: the 8 px gutter is measured rather than guessed
(§Seams); both streams run at 30 fps with held copies, and
`playback_fps × F` divides 30 (§When one frame isn't enough, §Transport);
per-timestep keyframes need `forced-idr` and cost about 1.6× at equal
error; the pipeline's criterion gains a tail term and a cadence
(§Verification); pressure tiles are dilated into no-data, and the
fallback tier's accuracy is measured (§Pressure, Part 2); the
near-surface choice is detected, not assumed.

**For review** (all settled 3 December 2026; §Decisions taken):

- **Which CRF a volume uses.** *Settled: CRF 12, 2D unchanged.* CRF 18 matches what 2D ships and leaves
  one smoke texel in six more than a code off; CRF 6 leaves one in ninety
  at under a fifth of the 8K cap. Holding a volume to a stricter tail than
  2D is a choice about the readout, not about seams or bits, and it
  would raise the question for 2D too.
- **Native or near-native.** *Settled: the maintainer decides on the
  device numbers.* Native's cost in bits is about a fifth, for
  HRRR's own grid against ~3.3 km. Its real cost is the second frame on a
  device, which the device runs answer.
- **Full-resolution ratio tiles** for pressure over steep terrain, or a
  readout that says pressure is approximate there. *Settled: labelled
  approximate.*

## Verification

- **Format:** table tests for the layout parser: misaligned pitch,
  non-ascending levels, tiles off the frame, surface tile out of
  range, colliding slots, all `null`; a `pressure` block whose ranges
  don't match `levels` drops pressure and keeps the volume. Plus
  round-trip of atlas addressing against a synthetic atlas whose texels
  encode their own (frame, level, row, column).
- **March:** the TS mirror against hand-built volumes (a single lit
  voxel, a uniform slab, a column), including camera-inside-shell,
  grazing rays, the property that a layer's opacity, straight down or
  slanted, doesn't change with exaggeration, and opacity in proportion
  to the value for an amount and to the palette for an intensive field.
- **GLSL against the mirror on real WebGL**: the differential harness
  `projectorWarp.ts` used. Render a synthetic atlas through the pass,
  compare every pixel with the mirror's prediction, and confirm that
  deliberate faults (a swapped level order, an unclamped tile UV, a
  missing `/ e`) fail it by many pixels. **Built in Phase 2a**
  (`scripts/volume-parity`, `npm run check:volume-parity`): twenty-two
  cases on SwiftShader, among them a 1× overhead view, a grazing limb,
  a camera inside the shell, one on the ground, one a hair under it
  (inside the ground tolerance, looking along the horizon) and one
  inside the Earth, a box across the antimeridian, a wedge wider than a half turn,
  a cap to the pole, the whole globe, voxels, the no-data path, a
  layout drawn with `extinction: 'palette'`, a scale hiding everything
  below code 96 (smooth and as voxels), a camera four radii out at
  1×, and since 2e two over a surface tile with terrain at 40× (a
  ridge in front of the plume, seen low from the east, and a coast
  coded below sea level, from above). The median pixel agrees exactly and the worst within 3 eight-bit steps, but for the
  far camera, where 7 pixels at the shell's edge reach 5; the pass bar
  is a p99 of 1 step and at most 0.1% of pixels over 4. The plan's
  three faults and twenty more (a flipped V, the spike's longitude,
  the ground ignored, no-data blended, a dropped bound, a wide wedge
  intersected, levels linear in height, REPEAT in place of the clamp,
  an unused bound applied, the inside of the Earth not seen out of,
  the cancelling ray–sphere form, the extinction flag read backwards,
  a value's opacity not gated by the palette's transparent band, and
  seven on the floor: not lifted, not held at sea level, the ground read
  from the top level or sampled half a texel off, seen through rather
  than ending the ray, a ray ended below a floor that is not raised
  (found in review: over sea or no terrain, a camera under the sphere
  lost the near-horizon rays its first samples started below it), and
  the shell's top not raised by it) each fail at least one case, most by
  thousands of pixels. A unit
  test holds every fault's text to occurring once, so the list cannot
  drift unseen while the browser job sits outside CI. It found what a
  unit test could not: WebGL refuses `?:` on structures, which desktop
  GLSL accepts; a ground tolerance of 1e-9 squares to exactly 1 in
  float32, so the mirror's tolerance is now 1e-6 (about 6 m); and the
  textbook ray–sphere form cancels for a far camera, putting the ground
  tens of metres off at eight radii (found in review), so both sides
  now meet the sphere from the foot of the perpendicular. Float32 still
  resolves positions eight radii out to about 3 m, below a pixel at
  that distance. The bar is SwiftShader's; a GPU that holds bilinear
  weights to 8 bits would need a looser one, measured there.
- **Assembly against the texels the march reads**, built in Phase 2b
  (`scripts/volume-parity/assembly.ts`, in the same npm script): the
  real `volumeAtlas.ts`, bundled into headless Chromium, is fed frames
  of noise (gutters and margins included, so a copy one texel off
  cannot pass by luck) from luma planes (one strided), a canvas,
  `ImageData` and `VideoFrame`s, for one frame a timestep, two with
  headers, and transposed tiles, the last two with a surface tile (in
  the second frame, for the two-frame layout). After every frame each
  layer, the surface tile's included, must
  equal `frameTexels` byte for byte, the decision must equal the pure
  rules fed the true headers (a header misread on the GPU shows there),
  and the GL state, set beforehand to values nobody would choose
  (separate read and draw framebuffers, every capability flipped, a
  texture on each of eight units), must come back unchanged, after the
  constructor as after each frame. The two-frame sequence includes an
  out-of-order frame, a held copy carrying a different picture, a
  half-filled timestep that must not show, a dropped frame 0 and a
  corrupt header; a narrow or short frame in mid-timestep must throw
  with nothing assembled, and a frame offered on a lost context must be
  skipped without throwing. Twenty faults each fail it, three of them
  on the surface tile (not copied, copied over the top level, no layer
  for it). The
  march's check samples arrays built from `frameTexels`, so the two
  compose into frames-to-pixels without a third harness.
- **The pass's rays**, Phase 2c (`volumePass.test.ts`): the camera and
  the ray through a projected point are recovered from centred,
  off-centre, inside-the-Earth and keystoned matrices to 1e-9 (the
  keystoned one, whose `w` takes a share of `x`, fails the first
  version, which divided near-plane points through), an orthographic
  matrix has no camera, and the axis swap takes MapLibre's globe onto
  `latLonToDirection`. The fixture is read back through `frameTexels`
  (`volumeFixture.test.ts`).
- **The pass on WebGL**, Phase 2c (`scripts/volume-parity/pass.ts`, in
  `npm run check:volume-parity`): the march's own check runs the GLSL
  in a shader of its own, so this one bundles the real `VolumePass`
  and draws through it, its program, rays, uniforms, units, atlas and
  blend, from a perspective matrix built in MapLibre's frame, over a
  canvas cleared to a known colour and left in GL state that would spoil
  the draw (depth and stencil tests that pass nothing, a one-pixel
  scissor, both faces culled, rasterizer discard, a subtracting blend,
  colour writes off). Every pixel is compared with `marchRay` from the
  same matrix, composited over the same colour. Six cases (oblique,
  overhead, a camera inside the shell, the whole globe, show voxels,
  and since 2e a ridge in front of the plume over a surface tile at
  40× terrain) agree to half an 8-bit step at p99, and six faults each
  fail all six: a ray vector or the camera left in MapLibre's frame,
  the palette and level table on each other's units, the inherited
  state, the inherited blend equation, and premultiplied colour
  blended by its alpha again. A seventh, the volume drawn without the
  terrain, fails the terrain case. The terrain is set to 0 after the
  draw, as the view is changed, so a readout must use the terrain its
  frame was drawn over.
- **The layer's handling of a volume** (`earthTileLayer.volume.test.ts`,
  the pass replaced by a recorder): the latest frame offered before the
  pass exists is held and offered into the volume once it does; a view
  the pass refuses is logged and ignored, before its module loads and
  after; nothing is built after the layer is removed; a pass that could
  not be built holds no frames and is tried again on the next volume; a
  held frame whose source went away is logged rather than thrown; the
  volume layer draws with the globe's double matrix and not once
  the Mercator transition starts; and the terrain's exaggeration
  reaches the pass whether set before it exists or after, a refused
  one leaves it alone, and a volume with no surface tile under terrain
  is logged. On the globe it has been looked at,
  not measured: in headless Chromium on SwiftShader, overhead and
  tilted, the plume stands where it was built (rising over central
  California, drifting east and a little north to the Great Lakes),
  which a swapped or mirrored frame would not, and on the limb its
  columns rise against the stars.
- **Pipeline:** per-level MAE within one code through the full
  encode/decode **and** a bounded tail: the share of data texels more
  than one code off, and the worst texel, at the dataset's own
  `playback_fps` (Phase 0 found a mean of 0.79 hiding 17% over one code
  and a 58-code worst texel). Seam error reported separately from
  interior error, over edges with a neighbour across them.
- **Pressure to height:** the geopotential-to-geometric conversion
  against published table values at the equator, 45° and the poles;
  hypsometric heights against HRRR's own `HGT`, error reported by level;
  underground levels never contributing to an interpolated value; a
  standard-atmosphere conversion refused unless opted into, and
  recorded in `heightSource` when it is.
- **Pressure in the readout:** carried pressure against the model's
  own after encode/decode, reported in hPa by level, with the worst
  columns (fronts, steep terrain) listed separately from the mean, and
  texels near the domain's edge reported apart from the rest.
- **Planner:** the worked HRRR example reproduced exactly (pitch,
  slots, `F`); every plan it emits accepted by the parser; a frame
  shape outside the measured list never chosen; a plan over the `F`
  cap reported as options, not emitted.
- **Several frames per timestep:** a synthetic stream with one frame
  dropped, and one with two timesteps' frames swapped, never displays
  a torn volume (the header refuses it), and a timestep missing a
  frame displays at reduced vertical resolution rather than mixing
  timesteps. The time label advances once per timestep, not per frame.
- **Back-compat:** a volume dataset loaded by a build without this
  feature shows the companion, and a row without `volume` renders
  byte-identically to today.
- **Gates:** `npm run type-check`, `npm run test`, and a visual-report
  `Scene` for the tilted volume with the globe masked. Built as
  `volume-controls` (2d): the fixture, framed with camera moves
  jumping (reduced motion, so the load's framing cancels no tile
  requests), the chip and its bars shown over the report's hidden
  globe in the full shot, and the opened controls as the crop.

## Open questions

None is open. The first fourteen were settled on 3 December 2026 and
the fifteenth, from Phase 2e, on 12 December 2026; all are recorded
under §Decisions taken, and the list stays here as the record of what
was asked. The first nine were asked before
Phase 0, the next five after Phase 0's offline results and Phase 1.

1. ~~**What made the reference video?**~~ **Decided 2026-12-03:** a
   commercial product built on TerraViz. None of its code or format is
   available, and the design is independent (§The reference).
2. ~~**First dataset.**~~ **Decided 2026-12-03:** HRRR 3D smoke first.
   RRFS was preferred, but its open data carries no 3D smoke; it
   replaces HRRR once it does (§Part 2).
3. ~~**Default look.**~~ **Decided 2026-12-03:** "data",
   palette-coloured; "natural" later.
4. ~~**VR presentation.**~~ **Decided 2026-12-03:** on the globe, with
   fly-to-region. No tabletop.
5. ~~**The 2D companion.**~~ **Decided 2026-12-03:** the column total.
6. ~~**Native, or near-native in one frame?**~~ **Decided 2026-12-03:**
   near-native first, native measured in Phase 0 (§Decisions taken).
7. ~~**Above-ground datum.**~~ **Decided 2026-12-03:** heights above
   ground, plus the surface-elevation tile.
8. ~~**Is pressure in the readout worth two of sixteen slots?**~~
   **Decided 2026-12-03:** optional per dataset.
9. ~~**The standard atmosphere, refused by default.**~~ **Decided
   2026-12-03:** refused unless the publisher opts in, with heights
   labelled approximate everywhere.
10. ~~**Which CRF a volume uses.**~~ **Decided 2026-12-03:** CRF 12;
    2D data-encoded video unchanged.
11. ~~**Native or near-native, once devices report.**~~ **Decided
    2026-12-03:** the maintainer decides on the device numbers.
12. ~~**Pressure over steep terrain.**~~ **Decided 2026-12-03:** the
    readout labels it approximate; no full-resolution ratio tiles.
13. ~~**A kind of volume a reader does not know.**~~ **Decided
    2026-12-03:** it shows the 2D companion; the discriminators are
    strings on the wire. Breaking changes are a `schema_version` bump
    with matching `/schema/v2/` files.
14. ~~**The engineering proposals.**~~ **Decided 2026-12-03:** all
    confirmed.
15. ~~**A volume with no surface tile, under terrain.**~~ **Decided
    2026-12-12:** draw it and say so on the chip ("· drawn from sea
    level", with a sentence in its description and the controls'
    note), and refuse a volume without a surface tile at publish time
    in Phase 4 (§Decisions taken). The question as asked: the layout
    makes the surface tile optional, so such a volume cannot be lifted, and
    with the 2D globe's terrain on its floor stays at sea level, below
    the mountains. Drawn with no depth test, its low levels are
    **painted over** the mountains, smoke behind a ridge shows through
    it, and every level stands short of the drawn ground by the whole
    lift (Part 4, as built in 2e; an earlier draft of this question
    said "under the mountains", which is not what is drawn). Three
    ways: draw it as now, with only a console log line; draw it and
    say so on the volume's chip, so a screenshot carries it; or refuse
    to draw it while terrain is on. The first is what is built. The
    third shows nothing today, since the 2D companion is not built,
    and a viewer would not tie "3D terrain on" to "the smoke
    vanished". The Scientific Visualization review recommends the
    second, worded for a reader rather than the renderer ("Heights ×50
    · 0–12 km from sea level", described as "This dataset has no
    ground height, so with 3D terrain on its heights start at sea
    level, not at the ground; near mountains its lowest levels are
    drawn over them"), and also fixing it upstream: Phase 4's publish
    check would refuse an above-ground volume without a surface tile,
    since zyra has the model's surface height, which leaves the client
    case to federated volumes and a block the parser drops. The
    maintainer chose the second, with the publish check, from a
    decision card on 12 December 2026.

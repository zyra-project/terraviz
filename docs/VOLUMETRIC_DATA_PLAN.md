# Volumetric data: packed vertical levels, raymarched on the globe

**Status: draft for review.** Nothing is built. This plan proposes
carrying a 3D gridded field (smoke first) as a stack of vertical
levels packed into **one data-encoded video frame**, putting it back
together in the browser as a **spherical shell**, and **raymarching**
that shell, with a vertical exaggeration the viewer can change while
it plays. It covers both the flat-screen globe, tilted, and VR/AR.
The maintainer settled the plan's open questions on 3 December 2026
([§Decisions taken](#decisions-taken)). The engineering choices under
§Proposed still wait on review and on Phase 0's measurements.

**Last reviewed:** 2026-12-03 (first draft, from desk reading of the
render paths plus HRRR native- and pressure-level inventories, the RRFS
retrospective inventory and a GEFS-Aerosols listing read off the open
buckets; open questions settled the same day).
**Revisit when:** the Phase 0 spike reports; a first 3D source other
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
  later dataset, or a republish of this one, goes native.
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

## Proposed (pending confirmation)

| Decision | Proposal | Section |
|---|---|---|
| Frame and codec | **HEVC at 8192×4096**, riding the delivery work `DATA_ENCODED_RESOLUTION_PLAN.md` Phase 1 already scopes | §Part 1 |
| Packing | Luma tiles in a grid, gutters, tile pitch a multiple of 64, tile size planned per dataset | §Part 1 |
| More than one frame per timestep | Allowed up to about 4; levels **interleaved** across frames, so each frame alone is a complete, coarser volume | §Part 1 |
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
from the bottom-left, with level 0 the lowest:

```
 ┌────────┬────────┬────────┬────────┐
 │ L12    │ L13    │ L14    │ L15    │   ← top of the volume
 ├────────┼────────┼────────┼────────┤
 │ L8     │ L9     │ L10    │ L11    │
 ├────────┼────────┼────────┼────────┤
 │ L4     │ L5     │ L6     │ L7     │
 ├────────┼────────┼────────┼────────┤
 │ L0     │ L1     │ L2     │ L3     │   ← ground (above-ground level 0)
 └────────┴────────┴────────┴────────┘
   one 4096×2048 frame, 16 tiles of 1024×512
```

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
frame sizes tile cleanly. The gutter width is a guess until Phase 0
measures seam bleed against it.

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

Two things fall out. **Native resolution over CONUS is only
reachable in HEVC.** On H.264 at 4096×2048 one native tile barely fits
a frame. And **near-native at one frame is within about 25% of native
everywhere in the box** (worst at the southern edge, finer than native
in the north). The first dataset takes near-native (§Decisions
taken). Whether that last 25% is worth a second frame per timestep is
what Phase 0's `F = 2` measurements decide.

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

A timestep can span `F` consecutive frames. The stream runs at
exactly `F` times the companion's frame rate, so the two have the
**same duration**. Every clock in the app agrees about where a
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
`datasetLoader.ts` already feature-detects it). It copies each frame
into its layer of a single-channel `TEXTURE_2D_ARRAY` (R8: 32 MiB a
layer at 8K, a quarter of keeping RGBA), and swaps a timestep onto the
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
headers disagree.

**Seeking and keyframes.** A seek lands on a frame. With a keyframe on
frame 0 of every timestep, any timestep decodes from its own start,
at the cost of more keyframes than a free-running encode would choose.
Phase 0 measures the bitrate of both.

**The cost of `F`, honestly.** Decode and upload both run at `F` times
the timestep rate. Hourly model data shown at 4–8 timesteps a second
is 8–16 decoded 8K frames a second at `F = 2`, well inside what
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
heights above sea level don't compare across the scene. A plume
appears to clear a ridge by more or less than it really does. This is
the price of keeping smoke on the ground under any terrain setting.
The readout always reports true heights (§Part 6). The alternative,
one exaggeration for both, would force terrain to 40× whenever a
volume is showing.

Levels may be **unevenly spaced**: dense near the ground, where smoke
lives, sparse aloft. For example, fifteen of them: 0, 0.1, 0.25, 0.5,
1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10, 12 km. The sidecar lists the heights. The
shader turns a height into a fractional level through a small table,
the same for every frame.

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
| Pressure ratio | `p / p_s` at each target height, one 256×128 sub-tile per level, 4×4 in one slot | 1/16 (~26 km over CONUS) | **per level**, from the dataset |

The client computes `p = p_s · r_k` at each level and interpolates
**ln p linearly in height** between levels. Pressure is close to
exponential in height, so ln p is close to linear and p is not.

**Expected accuracy, to be measured in Phase 0.** Per-level ranges
are what make 8 bits enough. At 6 km above ground `r` only spans about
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

The existing `ColorScale` plus a layout:

```ts
/** Where a tile lives: which frame of the timestep, and which grid
 *  position in that frame (row-major from the bottom-left). */
interface SlotRef { frame: number; slot: number }

interface VolumeLayout {
  /** Frame size in texels. Must be one of the measured shapes. */
  frame: { width: number; height: number }
  /** Frames per timestep. 1 unless the plan could not fit in one. */
  framesPerStep: number
  /** Tile grid per frame, and tile geometry in texels. Pitch must be
   *  a multiple of 64; the parser refuses otherwise. */
  grid: { cols: number; rows: number }
  tile: { width: number; height: number; gutter: number; transposed?: boolean }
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
  /** Below the first source level above ground: interpolated from a
   *  near-surface field, or the lowest level held down to the ground. */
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
      subGrid: { cols: number; rows: number }
      /** [min, max] of p / p_s per level, same order as `levels`. */
      ranges: Array<[number, number]>
    }
  }
  /** Where each frame's self-identifying header sits. Required when
   *  framesPerStep > 1, absent otherwise. */
  header?: { x: number; y: number; blocks: number }
  /** Exaggeration a viewer starts at. The viewer can always change it. */
  defaultExaggeration?: number
}
```

Parsed fail-closed, like `parseColorScale`. A layout returns `null`,
and the dataset falls back to its 2D companion, when its frame is not
a measured shape, its tiles don't fit the frame, its levels aren't
ascending or aren't interleaved, its pitch isn't aligned, its slots
collide, or it spans several frames with no header. It never draws a
volume from a half-understood layout. A malformed `pressure` block
alone drops pressure from the readout and keeps the volume, the same
distinction `parseColorScale` draws between a field that only costs a
feature and one that would make every number wrong. `verticalDatum`
and `projection` are enums of one so that `msl` and a native grid can
be added later without overloading a field.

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
| **Hypsometric integration** up from the surface | `PRES:surface`, `HGT:surface`, `TMP` and `SPFH` per level | Expected metres to tens of metres; measured in Phase 0 | When `HGT` is not published |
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
`HGT:surface` (2026-12-01 00z f01 inventory). Phase 0 integrates
heights from temperature and humidity and compares them, column by
column, with HRRR's own `HGT`. That gives the fallback's real error
before anything depends on it, with no smoke involved.

**Underground levels.** A pressure level higher than the surface
pressure is underground: 1000, 925 and 850 hPa beneath the Rockies.
GRIB still carries values there, extrapolated by the producer, and
nobody measured them. They are masked (`p_level > p_s`, or `HGT`
below `HGT:surface`) and never interpolated from. That leaves a gap
between the ground and the first real level above it, up to one level
spacing (25 hPa in HRRR's file, a couple of hundred metres). It is
filled by interpolating up from a near-surface field when the model
has one (HRRR's `MASSDEN:8 m above ground`). Otherwise the lowest real
level is held down to the ground. The sidecar's `nearSurface` records
which, because a reader studying surface smoke needs to know whether
the bottom of the volume was measured or held.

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
- **A frame rate of `F` times the companion's** when a timestep spans
  `F` frames, so both streams have the same duration.
- **Keyframes on frame 0 of every timestep** when `F > 1`, if Phase 0
  finds the bitrate cost acceptable.

Value fidelity tracks bits per pixel, and an atlas has more edges than
one field (tile seams, sixteen sets of plume boundaries). Smoke is
sparse, which helps a lot, but the per-level error at the chosen
bitrate is a Phase 0 measurement.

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
  to `1 + e · (h_top / R)`, with `e` the exaggeration and `R` 6371 km.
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
- **A sidecar that declares a no-data band (`dataMinLuma > 0`) takes
  an absence-aware path.** Eight `texelFetch`es per step, codes below
  the band dropped, weights renormalised over the samples that are
  present, alpha scaled by the present fraction. Four times the taps,
  paid only where a separate no-data code exists.
- **The readout never interpolates** (§Part 6). It reports the nearest
  voxel's exact code, so what the globe *says* is always a measured
  number even where what it *draws* is smoothed.
- **A "show voxels" toggle** switches display to nearest, for anyone
  who wants to see the data's real resolution, the way the 2D globe's
  texel edges show it.

The **Scientific Visualization Reviewer** should rule on this split
before Phase 2 ships.

### Integration: physical distance, so exaggeration is only geometry

Each step's palette alpha is treated as opacity per unit *true*
length. The step length is measured with the vertical component
divided back by `e`:

```
Δs_true = length(vec2(Δhorizontal, Δvertical / e))
```

So **exaggeration changes the shape, not the amount**. Looking
straight down, a column shows the same opacity at 1× and 100×. A
slider that made smoke look denser as it made it taller would claim
more smoke than there is. The cost: a horizontal ray through a
500 km plume crosses 500 km of smoke, and side views saturate fast.
That is physically honest and visually harsh. A **density** control
(a gain on extinction, disclosed like the exaggeration) is the knob
for it.

Front-to-back accumulation with early exit at transmittance < 0.01. A
per-pixel jittered start offset hides banding at low step counts.
TerraViz has no temporal antialiasing, so jitter shows as fine noise,
which reads better than bands.

### Step budgets (to be measured, not believed)

| Surface | Steps (start) | Notes |
|---|---|---|
| Desktop 2D | 128 | Fill-rate is rarely the limit at desktop resolutions |
| Mobile web 2D | 48 | Same tiering idea as `ATMOSPHERE_STEPS_MOBILE` |
| Quest 3 VR/AR | 64 | Stereo at 72–90 Hz; foveation via `renderer.xr.setFoveation` |

A ray never takes more steps than the shell needs: a view straight
down crosses a thin shell in a few steps. The cap matters at grazing
angles. Phase 6's **occupancy skipping** (a small per-frame GPU
max-reduction over the tiles, so rays skip columns with no smoke)
comes only if Phase 0 says the plain march misses budget.

### Looks

- **"Data" (default).** Emission/absorption straight from the
  palette. No lighting. Colours mean values, so the colorbar applies,
  and the existing palette swap, contrast stretch and threshold
  (`colorScaleDisplay.ts`) work unchanged because they rebuild the
  LUT.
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

- **What sits underneath.** Today a dataset replaces the Earth (the
  render function returns before every Earth effect). A volume
  dataset is not a surface dataset, so the Earth stays: imagery,
  day/night, terrain. A column total drawn on the surface under the
  volume is an option for a later toggle, not a default. If it is
  built, it is **summed from the atlas on the GPU, never played from
  the companion video**: a second video element beside the volume is
  the lockstep problem the single stream exists to avoid. The
  companion is for readers that can't raymarch, not for this one.
- **Order.** Volume after the surface, before the atmosphere, so the
  atmosphere's scattering tints distant smoke as it does distant
  ground.
- **Terrain.** With MapLibre terrain on, the shell floor lifts by the
  surface tile × 5, read from `mapRenderer` rather than restated. The
  custom layer does not read MapLibre's depth buffer, and does not
  need to: the march stops when a sample falls below the floor
  heightfield, so a mountain in front of a plume hides it by the
  volume's own arithmetic. The model's 3 km terrain and MapLibre's DEM
  will disagree in places, so a plume can clip a ridge slightly.
  Accepted.
- **Tilt.** Pitch already reaches 85°. Loading a volume eases the
  camera to the dataset's bbox at about 50° pitch, unless the viewer
  has already tilted. A **3D view** toggle in the volume controls
  eases between flat and tilted, because MapLibre's tilt gestures
  (right-drag, Ctrl-drag, two-finger drag) are not discoverable.
- **Controls.** Beside the colorbar: **exaggeration** (log slider
  1×–200×, starting at the sidecar's `defaultExaggeration`),
  **density**, **show voxels**, **3D view**. All are uniforms, so all
  are instant. New strings go through `t()`. Accessibility routes
  through the **Section 508 Accessibility Specialist** (sliders need
  value text, not only position).
- **Disclosure.** Whenever the volume is visible at anything but 1×,
  the screen says so: a persistent "Vertical ×40" chip. Exaggeration
  is to a 3D view what colour limits are to a 2D one, and a
  screenshot without it misleads.
- **Multi-globe layouts** work without special cases: each panel's
  layer draws its own volume from its own single decoder, the same
  cost as any video dataset.

Scale on screen: with CONUS filling ~1000 px, about 4.4 km per pixel,
a 10 km column at 1× is ~2 px tall. At 50× it is ~115 px. That is the
range the slider has to cover.

---

## Part 5 — VR and AR

A `THREE.Mesh` shell with the shared GLSL in a `ShaderMaterial`
(`side: BackSide`, `transparent`, `depthWrite: false`). New module
`src/services/vrVolume.ts`, wired from `vrScene.ts`.

- **A child of the globe.** The atmosphere shell is deliberately *not*
  a child, because air doesn't spin with the planet. Smoke data is
  attached to the ground, so this shell rotates and pinch-zooms with
  the globe. The shader gets the globe's inverse model matrix to
  compute lat/lon in the globe's own frame. It reuses
  `uPlanetCenter` / `uKmPerWorldUnit` exactly as the atmosphere shell
  defines them.
- **Scale.** On the 0.5 m globe, 10 km at 50× is 39 mm. Zoomed so that
  CONUS spans a tabletop (a ~4 m-radius globe), 30× gives plumes of
  ~19 cm, which is roughly the video. Regional volumes in VR therefore
  want a **fly-to-region** on load (scale and turn the globe so the
  bbox faces the viewer), or nobody finds them.
- **Your head in the smoke** is a normal case, not an edge case. The
  back-face start handles it. The near plane still clips, and Phase 0
  should check how that looks.
- **No terrain in VR**, so the floor is the sphere and above-ground
  heights sit on it correctly. If VR terrain displacement is built
  later, it lifts the floor the same way the 2D path does.
- **Controls.** Exaggeration and density on the VR HUD (`vrHud.ts`)
  as stepped buttons, plus the thumbstick when the pointer is over the
  volume.
- **Budget.** Quest 3, stereo, 72–90 Hz: step cap, early exit, bbox
  clip, foveation. If that isn't enough, render the volume to a
  half-resolution target per eye and composite, which three's XR
  camera array makes possible but not pleasant.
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
timestep. `glLumaSampler.snapshot()` already reads a whole frame once
per frame through an R8 framebuffer; here it reads each layer of the
atlas array, `F` reads per timestep, cached until the timestep
changes. It reports the sample that
contributed most (palette alpha × transmittance so far): **lat, lon,
true height, value**, from the nearest voxel's exact code. Height is
given above ground and above sea level (the surface tile turns one into
the other). When the dataset carries pressure, it is given as well:
"3.1 km above ground · 4.7 km above sea level · 563 hPa". When the
heights came from a standard atmosphere, the readout says they are
approximate. One ray of
~100 samples against a typed array is microseconds. The same function
serves the VR controller ray, and because it is the same maths as the
shader, picking and drawing can't disagree about what's under the
pointer.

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
| **0 — spike** | Offline atlases from a few HRRR forecast hours (a script, not zyra), in two plans: near-native at `F = 1` and native at `F = 2`, both HEVC 8192×4096, plus a 4096×2048 H.264 control. Encode through the repo's exact data-encoded argv, with HEVC swapped in. In the browser: per-level round-trip error, seam bleed against gutter width (0/4/8/16 px), and a standalone march page (like `/luma-check/`) timed on desktop Chrome, an iPhone and a Quest 3. For `F = 2`: bitrate against `F = 1` at equal error, with and without per-timestep keyframes; header reads surviving encode; how often assembly drops a frame on a loaded Quest; seek-to-timestep latency. Offline, from HRRR `wrfprs`: hypsometric heights against HRRR's own `HGT`, and carried pressure against HRRR's own after encode/decode | **Gating.** Seam bleed or Quest frame time can sink the design. The `F = 2` numbers decide whether native resolution is worth a second frame. The pressure measurements decide whether the fallback tier and the pressure slots are worth building |
| **1 — format** | `src/types/volume-layout.ts` (type, fail-closed parse, level lookup, slot addressing across frames, header decode, pressure reconstruction) and the TS mirror of the march. Pure, unit-tested | Federation Reviewer on the type |
| **2 — flat screen** | The array-texture assembly (`F = 1` first, then `F > 1` with headers), the `earthTileLayer` pass, controls, disclosure chip, tilt on load, terrain lift. Develops against static atlas fixtures behind a dev-only flag | Sci Vis Reviewer on interpolation and disclosure; 508 on controls; Web GIS on the pass |
| **3 — VR/AR** | `vrVolume.ts`, HUD controls, fly-to-region | Quest frame time measured |
| **4 — pipeline and wire** | zyra step (planner, height conversion, packer), companion, publish scraper, migration, serializer, schema, `wireToDataset`. HEVC delivery comes from `DATA_ENCODED_RESOLUTION_PLAN.md` Phase 1, not from here | Can run beside 2–3 once Phase 1 fixes the sidecar. Native resolution over CONUS waits on HEVC delivery |
| **5 — readout and analysis** | CPU picking, vertical profile, curtain, volume stats | |
| **6 — performance and looks** | Occupancy skipping and half-res if Phase 0 needs them; the "natural" lit mode | |

Phase 0 comes first for the same reason the luma range check came
first upstream: it is cheap, and a seam-bleed or frame-time failure
is total rather than partial.

## Verification

- **Format:** table tests for the layout parser: misaligned pitch,
  non-ascending levels, tiles off the frame, surface tile out of
  range, colliding slots, all `null`; a `pressure` block whose ranges
  don't match `levels` drops pressure and keeps the volume. Plus
  round-trip of atlas addressing against a synthetic atlas whose texels
  encode their own (frame, level, row, column).
- **March:** the TS mirror against hand-built volumes (a single lit
  voxel, a uniform slab, a column), including camera-inside-shell,
  grazing rays, and the property that top-down opacity doesn't change
  with exaggeration.
- **GLSL against the mirror on real WebGL**: the differential harness
  `projectorWarp.ts` used. Render a synthetic atlas through the pass,
  compare every pixel with the mirror's prediction, and confirm that
  deliberate faults (a swapped level order, an unclamped tile UV, a
  missing `/ e`) fail it by many pixels.
- **Pipeline:** per-level MAE within one code through the full
  encode/decode, and seam error reported separately from interior
  error.
- **Pressure to height:** the geopotential-to-geometric conversion
  against published table values at the equator, 45° and the poles;
  hypsometric heights against HRRR's own `HGT`, error reported by level;
  underground levels never contributing to an interpolated value; a
  standard-atmosphere conversion refused unless opted into, and
  recorded in `heightSource` when it is.
- **Pressure in the readout:** carried pressure against the model's
  own after encode/decode, reported in hPa by level, with the worst
  columns (fronts, steep terrain) listed separately from the mean.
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
  `Scene` for the tilted volume with the globe masked.

## Open questions

None are open. All nine were settled on 3 December 2026 and are
recorded under §Decisions taken; the list stays here as the record of
what was asked.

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

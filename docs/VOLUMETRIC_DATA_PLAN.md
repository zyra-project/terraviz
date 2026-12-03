# Volumetric data: packed vertical levels, raymarched on the globe

**Status: draft for review.** Nothing is built. This plan proposes
carrying a 3D gridded field (smoke first) as a stack of vertical
levels packed into **one data-encoded video frame**, putting it back
together in the browser as a **spherical shell**, and **raymarching**
that shell, with a vertical exaggeration the viewer can change while
it plays. It covers both the flat-screen globe, tilted, and VR/AR.
Several decisions are proposed rather than taken. They are collected
under [§Open questions](#open-questions).

**Last reviewed:** 2026-12-03 (first draft, from desk reading of the
render paths plus one HRRR inventory read off the open bucket).
**Revisit when:** the Phase 0 spike reports; a first 3D source other
than HRRR is chosen; the HEVC 8192×4096 rung
([`DATA_ENCODED_RESOLUTION_PLAN.md`](DATA_ENCODED_RESOLUTION_PLAN.md)
Phase 1) lands, since it raises what one frame can hold; VR terrain
displacement is built; any decision under §Open questions changes.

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
  also exactly the Quest's `MAX_TEXTURE_SIZE`. A volume has to fit in
  one frame inside that.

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
- **Levels travel packed into a single video frame.** One decoder and
  one clock. Levels can never drift apart in time, which tiles played
  as separate streams could (`DATA_ENCODED_VIDEO_PLAN.md` §Why the
  frame is 4096×2048 explains why lockstep playback across elements
  is fatal for one field).
- **Vertical exaggeration is live and client-side.** A uniform, not a
  publish setting.

## Proposed (pending confirmation)

| Decision | Proposal | Section |
|---|---|---|
| First dataset | HRRR 3D smoke (`MASSDEN` on 50 native levels, CONUS, 3 km) | §Part 2 |
| Packing | Luma tiles in a grid, gutters, tile pitch a multiple of 64 | §Part 1 |
| Vertical coordinate | Fixed heights **above ground**, plus a static surface-elevation tile | §Part 1 |
| Back-compat on the wire | `dataLink` stays a correct **2D** data-luma companion; the atlas rides an additive `volume` field | §Part 1 |
| Default look | Palette-coloured emission/absorption ("data"); a lit "natural" mode later | §Part 3 |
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
  shines. Global coarse fields (GEFS-Aerosols, if a 3D product is
  found) work, at low resolution.

---

## Part 1 — The volume atlas

### Layout

A **C × R grid of tiles**. Each tile is one height level of the field
over the dataset's bounding box, in the same equirectangular lat/lon
extent every other TerraViz overlay uses. Tiles are ordered row-major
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

### What a frame holds

Example bounding box: HRRR's CONUS domain, roughly 21–53°N and
134–60°W (74° × 32°), with texel size measured at 37°N, the box's
middle latitude. 8 px gutters each side.

| Frame | Grid | Levels | Tile | CONUS texel (E–W × N–S) | Global texel (equator) |
|---|---|---|---|---|---|
| 4096×2048 (H.264, shipped) | 2×2 | 4 | 2048×1024 | 3.2 × 3.5 km | 19.7 km |
| 4096×2048 | 4×4 | **16** | 1024×512 | **6.5 × 7.2 km** | 39.8 km |
| 4096×2048 | 8×4 | 32 | 512×512 | 13.3 × 7.2 km | — |
| 8192×4096 (HEVC rung) | 4×4 | **16** | 2048×1024 | **3.2 × 3.5 km** (≈ HRRR native) | 19.7 km |
| 8192×4096 | 8×8 | 64 | 1024×512 | 6.5 × 7.2 km | 39.8 km |

Proposed for v1: **4096×2048, 4×4, 16 levels**. It ships on today's
codec everywhere. Horizontal resolution is about 2× coarser than the
model, while vertical resolution (16 levels over ~12 km) is far
coarser than horizontal anyway, so the horizontal loss is not what
limits the picture. The 8192 HEVC rung brings back native resolution
at the same level count once it exists. Nothing in the format changes
between the two. The grid is read from the sidecar.

GPU memory is the other cost: a 4096×2048 RGBA8 texture is 32 MiB
and an 8192×4096 one is 128 MiB. The latter is heavy on a Quest.

### The vertical coordinate: above ground, plus the surface

HRRR's native levels follow the terrain near the ground and flatten
out higher up. Three ways to put them on fixed heights:

| Datum | Over the Rockies | On a sphere with no terrain (VR today) | Verdict |
|---|---|---|---|
| Pressure levels | Heights move every frame | Floats | No: the shader's level lookup would change per frame |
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
lives, sparse aloft. For example: 0, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2,
2.5, 3, 4, 5, 6, 8, 10, 12 km. The sidecar lists the heights. The
shader turns a height into a fractional level through a small table,
the same for every frame.

### The sidecar

The existing `ColorScale` plus a layout:

```ts
interface VolumeLayout {
  /** Tile grid in the frame, and tile geometry in texels. Pitch must
   *  be a multiple of 64; the parser refuses otherwise. */
  grid: { cols: number; rows: number }
  tile: { width: number; height: number; gutter: number }
  /** Heights in metres above ground, ascending, one per level.
   *  Length ≤ cols × rows (minus one if `surfaceTile` is set). */
  levels: number[]
  verticalDatum: 'agl'
  /** Index of the static surface-elevation tile, if present, and the
   *  range its luma maps to (metres). */
  surfaceTile?: { index: number; vmin: number; vmax: number }
  /** Exaggeration a viewer starts at. The viewer can always change it. */
  defaultExaggeration?: number
}
```

Parsed fail-closed, like `parseColorScale`. A layout whose tiles don't
fit the frame, whose levels aren't ascending, or whose pitch isn't
aligned returns `null`, and the dataset falls back to its 2D
companion. It never draws a volume from a half-understood layout.
`verticalDatum` is an enum of one so that `msl` can be added later
without overloading a field.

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

- **`dataLink` stays a correct 2D data-luma dataset**, the vertically
  integrated column, or another collapse (§Open questions). Every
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

RRFS and a 3D GEFS-Aerosols product are candidates too. Neither was
checked for this draft, and the skill's `.idx` recipe is how to check.

### A value-exact packing step

The same principle as the luma writer in `DATA_ENCODED_VIDEO_PLAN.md`
Part 1: never through matplotlib, never resampled by a figure
pipeline.

1. Load the field and the per-level geometric height.
2. **Interpolate each column onto the target heights above ground**,
   linear in height, from the model's own levels. This happens in the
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

### Transport: unchanged

An atlas is a grayscale PNG sequence at a ladder size. The existing
data-encoded transcode path (single rung, `flags=neighbor`, full-range
tags) takes it as is. One caveat from
[`DATA_ENCODED_RESOLUTION_PLAN.md`](DATA_ENCODED_RESOLUTION_PLAN.md):
value fidelity tracks bits per pixel, and an atlas has more edges
than one field (tile seams, sixteen sets of plume boundaries). Smoke
is sparse, which helps a lot, but the per-level error at the shipped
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

- **Display interpolates.** The atlas texture (its own texture object,
  separate from the 2D dataset's) samples `LINEAR`, bilinear within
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
  day/night, terrain. Showing the 2D companion on the surface under
  the volume is an option for a later toggle, not a default.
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
the one ray under the pointer, over the frame snapshot
(`glLumaSampler.snapshot()`, which already reads the whole frame once
per frame; here that frame is the atlas). It reports the sample that
contributed most (palette alpha × transmittance so far): **lat, lon,
true height, value**, from the nearest voxel's exact code. One ray of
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
| **0 — spike** | Offline atlas from one HRRR forecast hour (a script, not zyra). Encode through the repo's exact data-encoded argv. In the browser: per-level round-trip error, seam bleed against gutter width (0/4/8/16 px), and a standalone march page (like `/luma-check/`) timed on desktop Chrome, an iPhone and a Quest 3 | **Gating.** Seam bleed or Quest frame time can sink the design |
| **1 — format** | `src/types/volume-layout.ts` (type, fail-closed parse, level lookup, atlas addressing) and the TS mirror of the march. Pure, unit-tested | Federation Reviewer on the type |
| **2 — flat screen** | The `earthTileLayer` pass, controls, disclosure chip, tilt on load, terrain lift. Develops against a static atlas fixture behind a dev-only flag | Sci Vis Reviewer on interpolation and disclosure; 508 on controls; Web GIS on the pass |
| **3 — VR/AR** | `vrVolume.ts`, HUD controls, fly-to-region | Quest frame time measured |
| **4 — pipeline and wire** | zyra step, companion, publish scraper, migration, serializer, schema, `wireToDataset` | Can run beside 2–3 once Phase 1 fixes the sidecar |
| **5 — readout and analysis** | CPU picking, vertical profile, curtain, volume stats | |
| **6 — performance and looks** | Occupancy skipping and half-res if Phase 0 needs them; the "natural" lit mode | |

Phase 0 comes first for the same reason the luma range check came
first upstream: it is cheap, and a seam-bleed or frame-time failure
is total rather than partial.

## Verification

- **Format:** table tests for the layout parser: misaligned pitch,
  non-ascending levels, tiles off the frame, surface tile out of
  range, all `null`. Plus round-trip of atlas addressing against a
  synthetic atlas whose texels encode their own (level, row, column).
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
- **Back-compat:** a volume dataset loaded by a build without this
  feature shows the companion, and a row without `volume` renders
  byte-identically to today.
- **Gates:** `npm run type-check`, `npm run test`, and a visual-report
  `Scene` for the tilted volume with the globe masked.

## Open questions

1. **What made the reference video?** It has terrain in AR, which
   TerraViz's VR doesn't, so it looks like another tool or a
   prototype. If there is code or a packed dataset behind it (its level
   count, layout and source), Phase 0 should start from that.
2. **First dataset.** HRRR 3D smoke is proposed: open, regional, 3 km,
   and confirmed on the bucket. RRFS or a global field instead?
   Regional vs global changes the resolution table a lot.
3. **Default look.** Palette-coloured "data" (proposed: values stay
   legible, repalettable) or the lit "natural" smoke the video shows?
4. **VR presentation.** On the globe with fly-to-region (proposed), or
   a flat regional tabletop like the video? A tabletop is a different
   geometry (a cap or a plane, not a shell) and would add a second set
   of maths to the shared core.
5. **The 2D companion.** Column integral (proposed: a standard product
   with readable units), near-surface concentration, or column
   maximum (closest to how the volume looks from above)?
6. **Frame size.** v1 on H.264 4096×2048 (16 levels at ~7 km over
   CONUS, everywhere today) or wait for the HEVC 8192 rung (16 levels
   at native 3 km)? Proposed: ship on 4096 and let the format carry
   either.
7. **Above-ground datum.** Proposed for the reasons in §Part 1. Is
   there a science use that needs heights above sea level?

# The `volume` object (v1)

The written semantics of `WireDataset.volume`: what a JSON Schema
cannot say about it. The machine contract is the `volume` property of
[`dataset.schema.json`](../../public/schema/v1/dataset.schema.json)
(inlined in `catalog.schema.json` and `feed.schema.json`); the member
names and JSON types there are authoritative, and this page states the
rules they cannot carry: units, integer-ness, ranges, ordering, and
the cross-field rules a reader checks before drawing anything.
[`README.md`](README.md) is the protocol's overview and versioning
policy; [`CHANGELOG.md`](CHANGELOG.md) records when this arrived.

The reference implementation is
[`src/types/volume-wire.ts`](../../src/types/volume-wire.ts) (the wire
shape, the row's rules, the atlas link, the codec, the reader's gate)
and [`src/types/volume-layout.ts`](../../src/types/volume-layout.ts)
(the layout's parser, addressing and header). Where this page and that
code disagree, the code is what this node does and the mismatch is a
bug in one of them. The design is in
[`VOLUMETRIC_DATA_PLAN.md`](../VOLUMETRIC_DATA_PLAN.md) §The sidecar
and §The wire.

## What it is

A volume is a 3D field, such as smoke concentration at fifteen heights
over CONUS, that a dataset carries **beside** the 2D field its
`dataLink` already serves. The 2D field is the *companion*: a correct
data-encoded video in its own right (for an amount, the column's
total). The 3D field travels as an *atlas*: its height levels, each an
equirectangular tile over the dataset's box, packed in a grid into the
frames of a second data-encoded video.

```ts
volume?: {
  atlasLink?: string      // absolute http(s) URL of the atlas's HLS playlist
  codec?: string          // RFC 6381, e.g. "avc1.640033"
  layout?: VolumeLayout   // where every level sits in every frame
  colorScale?: ColorScale // the volume's own palette and scale
}
```

**Graceful degradation is the point.** A reader that does not know
`volume` ignores it and shows the companion, which is correct. A
reader that does know it shows the volume only when every rule below
holds, and otherwise shows the companion and nothing else: a volume
that fails a check is a dataset without its volume.

**So the schema requires nothing inside `volume`.** It types every
member, down to the last nested one, and marks none of them required,
so a malformed volume, a half-written one, or a later layout of
another shape leaves the record valid and only the reader's gate drops
the volume. A validating reader, or one validating a whole catalog
against `catalog.schema.json`, never rejects a record over its volume
for a missing member. Two things still fail validation, as they would
anywhere in the record: a member of the wrong JSON type (a string
where the schema says object), and a `colorScale` missing what the
record's own `ColorScale` requires (`stops`, `vmin`, `vmax`), since
that is one shape shared with the record's `colorScale`. (The
maintainer's decision of 18 December 2026, extending the 3 December
one from the kinds to the volume's shape.)

## The gate

A reader draws the volume only when **all** of these hold, and
otherwise behaves as if `volume` were absent. 1 to 6 need only the
record:

1. `atlasLink` is an atlas link (§The atlas): an absolute `https://`
   or `http://` URL with a host, whose path ends `.m3u8`, at most
   2,048 characters, containing no whitespace, no control character,
   and none of `"`, `'`, `<`, `>`, the backtick or the backslash.
2. `codec` is one RFC 6381 codec whose family the reader knows
   (§The codec).
3. `layout` is an object that parses under every rule of §The layout.
4. `colorScale` is an object that parses under the same rules as the
   record's own `colorScale`.
5. For `extinction: value`, the scale starts at 0 and rises
   (§Extinction).
6. The record meets the row's rules (§The row's rules): the companion
   is a data-encoded video, the box is the layout's, the body is
   Earth, and the timing rule holds.

and, once the atlas is opened:

7. The device decodes the codec at `layout.frame`.
8. The decoded frame is exactly `layout.frame` (§The atlas).

The reference app checks 1 to 6 when it reads the catalog
(`parseWireVolume`, at the same seam that reads the companion), and 7
and 8 when it draws. It hands its player the link as the URL parser
writes it, whatever spelling the record used.

## What a node promises when it serves one

A node built from this codebase serves `volume` only when its stored
volume passes gates 1 and 3 to 6, with the layout and scale within
their caps, and otherwise omits the object whole. Two things it does
not check:

- **The codec's family.** It serves any one RFC 6381 codec, a family
  this build does not know included, so that a new family is additive:
  a reader that does not know it shows the companion.
- **Whether the atlas decodes, and at what size.** Those are answered
  only by opening it.

It never serves `volume: null` or a member as `null`, and omits an
absent optional member rather than writing `null` for it (the parser
refuses `extinction: null` as it refuses any other value it does not
know). It serves the **parse** of its stored layout, not the stored
text, so a layout member its own parser does not know is dropped at
the origin: an additive member reaches readers only from nodes that
know it. A subscriber mirrors a peer's record as the peer sent it.

A reader still runs the gate on every record. Other nodes, older
builds and peers may send anything the schema allows.

## The atlas

`atlasLink` is the atlas itself, an **HLS master playlist** offering
exactly one variant. **It is absolute**, unlike `dataLink`, which is a
path to this node's manifest route (`/api/v1/datasets/{id}/manifest`)
that a reader resolves against the node's origin and that then names
the media. The atlas has one file and nothing to choose between, so
the record names it directly.

- **One rendition, at exactly `layout.frame`.** Never an adaptive
  ladder: a lower rung moves every tile and every texel, so a reader
  refuses the volume when the decoded size differs from
  `layout.frame`, whatever the playlist claims. The playlist's
  segments may be MPEG-TS or fragmented MP4, as HLS allows.
- **The codec.** The variant's `CODECS` attribute names the record's
  `codec`. Where the two differ, or the device's decoder says
  otherwise at load, a reader trusts the decoder and may refuse the
  volume.
- **Readable across origins.** A reader uploads the decoded frames as
  texture data, so the host serves the playlist and its segments with
  CORS headers that admit the reader's origin, and a reader loads them
  as an anonymous cross-origin request. Without that the frames
  cannot be read back and the reader shows the companion. This
  matters most for a `url:` atlas on a third party's host and for
  every peer's atlas.
- **Data-encoded, like the companion.** Luma is the measurement,
  encoded under the same rules as a `renderEncoding: "data-luma"`
  dataset's video
  ([`DATA_ENCODED_VIDEO_PLAN.md`](../DATA_ENCODED_VIDEO_PLAN.md)), and
  every code on this page is a full-range code, 0 to 255, as a browser
  hands a drawn frame back.
- **Timing.** Every data-encoded video is written at 30 frames a
  second, each source frame held for whole copies. A timestep is
  `framesPerStep` (F) consecutive frames, so each atlas frame is held
  for `30 / (playbackFps × F)` copies, which must be a whole number of
  at least 1 (§The row's rules). The companion and the atlas share
  `startTime`, `period` and duration: timestep *k* of the atlas is
  frame *k* of the companion.

**How this grows.** `atlasLink` keeps meaning a direct link to one
HLS playlist. An atlas in another container, or behind a signed or
expiring URL that needs a route like `dataLink`'s, would arrive as a
new optional member beside it, not as a new meaning of this one.

## The codec

`codec` is one codec in the form RFC 6381 gives it, the form of an HLS
`CODECS` attribute and of a MIME type's `codecs` parameter: a
four-character code and dot-separated alphanumeric parameters, at most
64 characters. A list (`"avc1.640033, mp4a.40.2"`) is not one codec.

It is on the record so a reader can decide from the catalog alone
whether it can decode the atlas, without fetching a playlist. The
families this version knows:

| Code | Family | In use |
|---|---|---|
| `avc1`, `avc3` | H.264 | 4096×2048 (`avc1.640033`) |
| `hvc1`, `hev1` | HEVC | 8192×4096 (`hvc1.1.6.H180.90`), once HEVC delivery lands |

The member is an open string: a node serves any string of that form,
and a reader refuses a family it does not know and shows the
companion. A new family is therefore additive. Whether a device
decodes a known family at that size is a separate question, answered
when the atlas is opened (`MediaSource.isTypeSupported` with the
segments' container type, or `VideoDecoder.isConfigSupported`); a
reader that cannot falls back the same way.

## The layout

`layout` is the `VolumeLayout` sidecar. A producer keeps its JSON
under 16,384 characters written compactly, with no whitespace between
tokens; the reference reader refuses a longer one, measured that way
(`JSON.stringify`). A reader in another language can apply the same
limit to its own compact encoding, which may differ by a few
characters in how it writes numbers.

### Version

`version` is `1`. A reader refuses any other value, and an absent one.

- A later member that an older reader can ignore without misreading
  anything is added at version 1. Every later member, here or
  directly inside `volume`, is published optional
  ([`README.md`](README.md) §Design choices).
- Anything that changes how existing members are read (slot order,
  the interleave, the header's bits, a no-data band on coded tiles, a
  projection's parameters, members added or removed so that the rest
  read differently) bumps `version`, and an older reader then refuses
  the layout and shows the companion.
- Because the schema requires no member, a later version may drop
  members or add new ones and its records stay valid version-1
  records. What it must not do is give an existing member another
  JSON type (an object where version 1 has a number): that fails a
  validating reader's check of the whole record, and would be a
  `schemaVersion` bump with `/schema/v2/` files
  ([`README.md`](README.md) §Versioning). A later version that needs a
  different shape for a member gives it a new name instead.

`version` crosses the wire as a number rather than the constant 1, for
the same reason: a version-2 layout makes a validating reader show the
companion rather than reject the record.

`volume` is one object. A second encoding of the same field, such as
an H.264 atlas beside an HEVC one for devices that cannot decode it,
would need its own layout and would arrive as a new optional member
of the record, not by turning `volume` into an array.

### Open kinds, closed parser

Every kind crosses as a string, and the published schema accepts any
string. The parser is the closed gate (the maintainer's decision of
3 December 2026):

| Member | Values in version 1 | Unknown value |
|---|---|---|
| `projection` | `equirect` | refuses the volume |
| `verticalDatum` | `agl` | refuses the volume |
| `heightSource` | `model-geopotential`, `hypsometric`, `standard-atmosphere` | refuses the volume |
| `extinction` | `value` (the default when absent), `palette` | refuses the volume |
| `nearSurface` | `field`, `held` | ignored, as if absent: it is provenance and changes no lookup |

`heightSource` is refused rather than ignored although it changes no
lookup either, because the readout's honesty depends on it: it says
how far to trust the heights, and a reader cannot hedge correctly
about a method it has never heard of.

### Units

| Member | Unit |
|---|---|
| `box.n`, `box.s`, `box.w`, `box.e` | degrees |
| `levels[].heightM` | metres above ground level (`verticalDatum: agl`) |
| `surfaceTile` values | metres above sea level |
| `pressure.surface` values | hPa |
| `pressure.ratio.ranges` | `p / p_s`, dimensionless |
| `defaultExaggeration` | a factor on height |
| `frame`, `tile`, `pitch`, `gutter`, `header.x`, `header.y` | texels of the decoded frame |

Every count and texel measure is integral (`4096` and `4096.0` alike,
as JSON numbers): `frame`, `framesPerStep`, `grid`, `tile.width`,
`tile.height`, `tile.gutter`, `tile.pitch`, every `at.frame` and
`at.slot`, `header.x`, `header.y`, `header.blocks`,
`pressure.ratio.subGrid`. A non-integer in a member the volume needs
(`frame`, `framesPerStep`, `grid`, `tile`, a level's `at`, or the
header when there is one) refuses the layout; one in an optional block
(`surfaceTile`, `pressure`) drops that block (§Coded tiles).

### Image space and orientation

Everything is in **image space**: x to the right and y down from the
frame's first decoded row, the order a producer writes rows and the
order an unflipped texture upload stores them.

- **Slots** number row-major from the top left. Slot *s* has its
  top-left corner at `((s mod cols) × pitch.width, ⌊s / cols⌋ ×
  pitch.height)`.
- **Within a slot** the raster sits `gutter` texels in from the slot's
  top and left; any spare space is to its right and below. The gutter
  holds copies of the raster's edge texels, so a filter reaching past
  the edge reads the edge.
- **Within a raster** row 0 is the box's north edge and column 0 its
  west edge; rows run south and columns east, linear in latitude and
  longitude (`projection: equirect` over `box`).
- **`tile.transposed: true`** stores the raster turned: frame x runs
  down the field (north to south) and frame y across it (west to
  east), so a tall slot can hold a wide box. `tile.width` and
  `tile.height` stay the field's (east-west by north-south); `pitch`
  is in stored orientation.
- **The layout's own box and orientation win.** A volume ignores the
  record's `lonOrigin` and `isFlippedInY`, which describe the
  companion.

### Geometry

A reader refuses the layout unless:

- `frame` is a shape measured to decode on every device in the matrix:
  8192×4096 or 4096×2048. The list grows by measurement, not by
  arithmetic. A new shape needs no `version` bump: it is a value
  older readers refuse, so they show the companion, and readers that
  have measured it draw it.
- `tile.pitch` is a multiple of 64 on both axes (HEVC's coding tree
  unit, so no transform block straddles two tiles).
- `tile.gutter` is at least 8.
- The stored raster plus a gutter on each side fits the pitch, and
  `grid.cols × pitch.width` and `grid.rows × pitch.height` fit the
  frame.
- `box` has `−90 ≤ s < n ≤ 90`, `|w|` and `|e|` at most 360, `w ≠ e`,
  and a width of more than 0 and at most 360, where the width is
  `e − w`, plus 360 when that is not positive. So a box may cross the
  antimeridian (`w: 170, e: −170` is 20° wide), and `w: 180, e: −180`
  has no width and is refused.

### Levels and the interleave

- At least two levels, and at least one per frame (`levels.length ≥
  max(2, framesPerStep)`).
- `heightM` is finite, at least 0, and strictly ascending.
- `framesPerStep` is 1 to 4.
- **Level *i* sits in frame `i mod framesPerStep`.** That interleave
  makes every frame a complete, coarser volume, so a reader that has
  only some of a timestep's frames still has the whole column.
- Every `at` names a frame below `framesPerStep` and a slot below
  `cols × rows`.
- Between levels the field is read linearly in height; the levels need
  not be evenly spaced. Nothing is drawn below the lowest level or
  above the highest.

### Collisions

No two tiles may claim one slot of one frame: the levels,
`surfaceTile`, `pressure.surface` and `pressure.ratio` all count. A
collision refuses the layout, even when the colliding block is an
optional one that is otherwise dropped, because two claims on one
slot mean the producer was confused about which tile is which, and
that implicates the levels.

### Coded tiles

`surfaceTile` and `pressure.surface` hold a quantity other than the
field, in their own range. A full-range code *c* (0 to 255) is worth
`vmin + c / 255 × (vmax − vmin)`, with `vmax > vmin`.

- **`surfaceTile`** is static surface elevation, metres above sea
  level, at the field's resolution over the box, the same in every
  timestep. A renderer that draws terrain lifts the volume's floor by
  it. Without it a terrain renderer puts the floor at sea level, so
  this codebase's publish API refuses a volume with none
  (`volume_layout.surfaceTile` / `required`). A reader still accepts
  one.
- **`pressure`** lets a reader report hPa. `pressure.surface` is
  surface pressure (`vmin > 0`). `pressure.ratio` holds `p / p_s` at
  each level's height as one sub-tile per level in one slot, row-major
  from the slot's top left, `subGrid.cols × subGrid.rows` of them (at
  least one per level), each spanning the whole box. A sub-tile's
  pitch is the slot's pitch divided by the sub-grid and **rounded
  down** to a multiple of 64; its raster is that pitch less a gutter
  on each side, the same gutter as the tiles'. `ranges[i]` is
  `[min, max]` of level *i*'s ratio, with `0 < min ≤ max ≤ 1.001`, one
  per level; code *c* is worth `min + c / 255 × (max − min)`. Pressure
  at a height is `p_s × r`, with `ln p` linear in height between
  levels, and below the lowest level between the ground (height 0,
  ratio 1) and that level.

A malformed `surfaceTile` or `pressure` is dropped and the volume
kept: the reader loses heights above sea level, or hPa, and draws
nothing wrong. Its slot still counts for collisions.

### The frame header

Present exactly when `framesPerStep > 1`, and required then: a volume
spanning several frames with no header is refused. With
`framesPerStep: 1` a header is not read.

- **Placement.** `header.x` and `header.y` are multiples of 64, and
  `header.blocks` is 24. The header is a strip of 24 blocks, each 64×64
  texels, from `(x, y)` to the right, inside the frame, and clear of
  every claimed slot's pitch rectangle. Every frame of the atlas
  carries it in the same place.
- **Bits.** One bit per block, least significant first, white for 1
  and black for 0. The 24-bit word is the timestep (16 bits, wrapping
  at 2^16) in bits 0 to 15, the frame's index within the timestep in
  bits 16 to 19, and a check in bits 20 to 23: the bitwise NOT of the
  sum of the timestep's four nibbles and the frame index, modulo 16.
- **Reading.** A block's bit is its interior's mean (8 texels in from
  each edge) against mid-grey: above 127.5 in full-range luma is 1. A
  reader of raw limited-range Y (16 to 235) expands it first.
- **Assembly.** A frame whose check fails is not used. A timestep is
  assembled only from `framesPerStep` frames whose indices run 0, 1, …
  in order and that all name the same timestep; anything else, a
  dropped frame shifting the rest by one above all, would tear one
  timestep's levels into the next's.

### Extinction

`extinction` says what makes a sample opaque in the march. Absent
means `value`.

- **`value`**, for an amount per volume of air (a concentration, a
  mass density). Opacity is linear in the code above the volume
  `colorScale`'s `dataMinLuma` (0 when absent): `(c − dataMinLuma) /
  (255 − dataMinLuma)`, clamped to 0 to 1, and zero wherever the
  palette's alpha is 0. That is in proportion to `value − vmin`, which
  is the value itself only when `vmin` is 0, so a reader refuses a
  `value` volume whose scale does not start at 0 or whose `vmax` is
  not above 0 (gate 5), and this node does not serve one. The palette
  gives colour only. A mixing ratio (mass per mass of air) is not per
  volume of air and would over-draw smoke aloft by the fall in air
  density, so a producer converts it first, and this codebase's
  publish API refuses one (`volume_color_scale` / `mixing_ratio`): a
  mass per mass (`µg kg-1`, `kg/kg`), anything else per mass of air
  (`mol kg-1`), an amount per amount (`mol mol-1`) or a parts-per
  notation (`ppb`, `ppmv`) in the scale's `units`. Since unstated units
  would let one through, it also refuses a `value` volume whose scale
  names no `units` at all (`volume_color_scale.units` / `required`). A
  reader applies neither check, since it cannot convert
  the field and another node may serve one. This rule's meaning moves if
  `ColorScale` ever changes how a code maps to a value.
- **`palette`**, for a field that is not an amount (a temperature, a
  wind speed): opacity is the palette's own alpha, a drawing choice
  the producer made, which should leave a transparent band at the
  bottom of the scale.

### Optional members

`defaultExaggeration` is the height factor a viewer starts at, more
than 0 and at most 1000; any other value is ignored, and the viewer
can always change it. `nearSurface` records how the producer filled
the gap between the ground and the first real source level (`field`
from a near-surface field, `held` by holding the lowest level down)
and changes no lookup.

## The scale

`volume.colorScale` is the volume's own `ColorScale`, the shape of the
record's `colorScale`, parsed under the same rules. One scale applies
to every level, so a code means the same at every height. It is not
the companion's: the companion is the column's total, in other units
(a concentration in `kg m-3` against a column load in `kg m-2`, say).
A reader that restates the companion's scale in display units
restates this one at the same seam; the reference app does both with
`toDisplayUnits`.

## The row's rules

A volume belongs to its record. A reader checks four things the
record says, as the wire carries them, and the serializer checks the
same four from the row (`volumeRowProblem`):

- **Companion.** The record is a data-encoded video: its `format` is a
  `video/` type and its `renderEncoding` is `data-luma` with a
  `colorScale` the reader can parse. The volume's timesteps are the
  companion's frames, and a reader that ignores the volume must be
  left showing a correct 2D field, which a picture, an image or a tour
  is not.
- **Box.** The record's own `boundingBox`, read **before** any
  whole-globe default a reader applies to a record without one, is
  numerically equal to `layout.box`, member for member (`53` and
  `53.0` are equal). A record with no box has no volume: a defaulted
  whole-globe box would stretch a regional atlas over the planet, and
  a box edited after the atlas was packed moves every tile.
- **Earth.** The march is Earth's, its radius and its terrain.
  `celestialBody` is absent, or a string that, once surrounding
  whitespace is trimmed, is empty or `Earth` in any case.
- **Timing.** `30 / (playbackFps × framesPerStep)` is a whole number
  of at least 1 and at most 2⁵³ − 1 (the largest integer a double
  holds exactly), within 10⁻⁶. The upper bound refuses a rate so small
  that the division overflows to infinity. An absent `playbackFps` is
  taken as 30, which is why a volume spanning several frames needs it
  set.
  Above 30 the output drops frames, and for a volume a dropped frame
  is a dropped set of levels. A fraction holds one timestep's frames
  for different counts, so the companion and the atlas drift apart.

## Federation

The `volume` object is inside a feed page's signed bytes, like every
other member: a peer's layout, codec and link are what that peer
signed. The atlas's bytes are not. As for every peer's media
([`README.md`](README.md) §Showing Mirrored Rows), the signature
covers the URL and not what it returns, and each visitor's browser
fetches the atlas from wherever the URL points. A subscriber that
shows mirrored rows draws a peer's volume only for peers its operator
has vetted, runs the same gate on it as on its own, and otherwise
shows the peer's companion.

A volume adds its layout and scale to a record, a few kilobytes for a
realistic layout and at most about 32 KB at both caps, inside the
feed's per-row limit.

## Not in this version

- **No digest of the atlas.** Like every other v1 asset, it carries
  no `content_digest`.
- **No STAC.** The STAC projection is unchanged and does not mention
  the volume.
- **Surfaces that show the companion only:** this node's output page
  (`webDataset.ts`), the kiosk, the Second Life scripts and the
  WordPress plugin's cards read named members and ignore `volume`.

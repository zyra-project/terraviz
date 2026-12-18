-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 The Zyra Project

-- A 3D volume beside the 2D companion (docs/VOLUMETRIC_DATA_PLAN.md
-- §The wire; Phase 4a of docs/VOLUMETRIC_PHASE4_PLAN.md).
--
-- A volume dataset's `data_ref` stays a correct 2D data-encoded video:
-- the column's total, which every existing reader, peer and surface
-- shows with no change. The 3D field travels beside it as an *atlas*,
-- its height levels packed as tiles into the frames of a second
-- data-encoded video, and the serializer emits it as an optional
-- `volume` object that readers which do not know it ignore. An atlas
-- published as an ordinary row would be read by every existing reader
-- as a picture of the whole globe, sixteen tiny grayscale Americas
-- tiled across it, which is why it is not one.
--
--   volume_ref          TEXT — the atlas asset, in data_ref's vocabulary:
--                              `r2:<key>` or `url:<http(s) URL>` of an
--                              HLS master playlist offering one
--                              rendition at exactly the layout's frame
--                              size; never an ABR ladder, since another
--                              rung moves every tile.
--
--   volume_codec        TEXT — the atlas's video codec as an RFC 6381
--                              string (`avc1.640033`, `hvc1.1.6.H180.90`),
--                              so a reader can tell from the row alone
--                              whether it can decode the atlas.
--
--   volume_layout       TEXT — JSON: the `VolumeLayout` sidecar
--                              (src/types/volume-layout.ts): where each
--                              level sits in each frame, the box the
--                              tiles span, the heights, the surface tile.
--
--   volume_color_scale  TEXT — JSON: the volume's own `ColorScale`, in
--                              the shape `color_scale` (0042) holds. Not
--                              the companion's: the companion is the
--                              column's total, in other units.
--
-- Four columns rather than one JSON blob for the 0042 reason: each is
-- read and checked on its own, and the layout and the scale are the
-- same shapes the code already parses. The serializer emits `volume`
-- only when all four are present and parse, the row is a data-encoded
-- video (the companion), its box equals the layout's, it is Earth's,
-- and `playback_fps × framesPerStep` divides 30 (src/types/volume-wire.ts
-- `volumeRowProblem`), so a row half written, or edited after its atlas
-- was packed, serves its companion alone.
--
-- All nullable with no default and no backfill: every existing row
-- reads NULL, which is "no volume", and serializes exactly as it did.
-- Nothing writes them yet; the publish path is Phase 4b. Single-node
-- D1, additive only. No index: none is ever a query predicate.

ALTER TABLE datasets ADD COLUMN volume_ref TEXT;
ALTER TABLE datasets ADD COLUMN volume_codec TEXT;
ALTER TABLE datasets ADD COLUMN volume_layout TEXT;
ALTER TABLE datasets ADD COLUMN volume_color_scale TEXT;

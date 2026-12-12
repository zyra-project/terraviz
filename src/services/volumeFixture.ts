// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * A synthetic smoke volume for developing the volume pass before any
 * pipeline produces one (`docs/VOLUMETRIC_DATA_PLAN.md` Phase 2, "static
 * atlas fixtures behind a dev-only flag"). `mapRenderer` loads this
 * module only under the dev server and only when the address carries
 * `?volumeFixture`, so a production bundle carries none of it.
 *
 * The frame is built the way a producer packs one: 15 levels of a
 * CONUS-sized box at HRRR's heights, one frame a timestep, 4 × 4 slots on
 * the 64-texel grid with an 8 px gutter, each level's raster written at
 * its slot through the layout's own addressing (`rasterRect`,
 * `fieldTexelInFrame`). It then reaches the globe through the real
 * `VolumeAtlas`, so the fixture exercises the assembly as well as the
 * march. The field is a plume from a point in the Sierra Nevada that
 * leans east with height, widens and thins as it rises, with a ripple so
 * interpolation shows, over nothing: codes under the palette's
 * transparent range are clear air. The sixteenth slot holds a surface
 * tile (`fixtureElevation`), so turning the globe's terrain on lifts the
 * plume's floor onto mountains (Phase 2e).
 */

import type { ColorScale } from '../types/color-scale'
import { fieldTexelInFrame, parseVolumeLayout, rasterRect, type SlotRef, type VolumeLayout } from '../types/volume-layout'
import type { LumaPlane } from './volumeAtlas'

/** HRRR's lower levels, metres above ground. */
export const FIXTURE_HEIGHTS = [0, 100, 250, 500, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 8000, 10000, 12000]

const FIXTURE_BOX = { n: 53, s: 21, w: -134, e: -60 }

/** The surface tile's range, metres above sea level: 17.6 m a code. */
const FIXTURE_SURFACE = { vmin: -100, vmax: 4400 }

const FIXTURE_LAYOUT = {
  version: 1,
  box: FIXTURE_BOX,
  frame: { width: 4096, height: 2048 },
  projection: 'equirect',
  verticalDatum: 'agl',
  heightSource: 'model-geopotential',
  nearSurface: 'field',
  framesPerStep: 1,
  grid: { cols: 4, rows: 4 },
  tile: { width: 1008, height: 496, gutter: 8, pitch: { width: 1024, height: 512 } },
  levels: FIXTURE_HEIGHTS.map((heightM, i) => ({ heightM, at: { frame: 0, slot: i } })),
  surfaceTile: { at: { frame: 0, slot: FIXTURE_HEIGHTS.length }, ...FIXTURE_SURFACE },
}

/** Clear below a twentieth of the range, blue through to orange. */
export const FIXTURE_SCALE: ColorScale = {
  stops: [
    { t: 0, rgba: [0, 0, 0, 0] },
    { t: 0.4, rgba: [70, 110, 220, 120] },
    { t: 0.75, rgba: [230, 120, 60, 210] },
    { t: 1, rgba: [255, 230, 120, 255] },
  ],
  vmin: 0,
  vmax: 100,
  units: 'ug m-3',
  transparentRange: 12 / 256,
}

export interface VolumeFixture {
  layout: VolumeLayout
  scale: ColorScale
  plane: LumaPlane
}

/** The fixture's code at a level and a point of the box, `u` west to
 *  east and `v` north to south, both in [0, 1]. */
export function fixtureCode(level: number, u: number, v: number): number {
  const h = level / (FIXTURE_HEIGHTS.length - 1)
  // The source sits at about 38°N 120°W; the plume leans east as it rises.
  const cx = 0.19 + 0.45 * Math.pow(h, 0.7)
  const cy = 0.47 - 0.08 * h
  const r = 0.02 + 0.05 * h
  const g = Math.exp(-(((u - cx) / (2.5 * r)) ** 2) - ((v - cy) / r) ** 2)
  // An edge where the Gaussian falls to a tenth, so the plume has one.
  const core = Math.max(0, (g - 0.1) / 0.9)
  const ripple = 0.85 + 0.15 * Math.sin(29 * u + 13 * v + 1.7 * level)
  return Math.max(0, Math.min(255, Math.round(255 * core * (1 - 0.5 * h) * ripple)))
}

/** A ridge along the segment from `(lon0, lat0)` to `(lon1, lat1)`,
 *  `height` metres at its crest and falling away over `width` degrees. */
function ridge(lon: number, lat: number, lon0: number, lat0: number, lon1: number, lat1: number, height: number, width: number): number {
  const dx = lon1 - lon0
  const dy = lat1 - lat0
  const f = Math.min(1, Math.max(0, ((lon - lon0) * dx + (lat - lat0) * dy) / (dx * dx + dy * dy)))
  const d = Math.hypot(lon - (lon0 + f * dx), lat - (lat0 + f * dy))
  return height * Math.exp(-((d / width) ** 2))
}

/**
 * A stand-in for the terrain under the box, metres above sea level, `u`
 * and `v` as `fixtureCode`'s: a coast, plains rising west to the
 * Rockies, the Sierra Nevada, Cascades, Great Basin, Colorado and
 * Mexican plateaus and the Appalachians, each a smooth ridge. Coarse on
 * purpose and not MapLibre's DEM, so with terrain on the plume stands a
 * little off the ground in places and clips a ridge in others, as a
 * model's 3 km terrain will.
 */
export function fixtureElevation(u: number, v: number): number {
  const lon = FIXTURE_BOX.w + u * (FIXTURE_BOX.e - FIXTURE_BOX.w)
  const lat = FIXTURE_BOX.n - v * (FIXTURE_BOX.n - FIXTURE_BOX.s)
  const west = lat > 40 ? -124.2 : lat > 34 ? -124.2 + (40 - lat) * 0.6 : -120.6 + (34 - lat) * 0.96
  const gulf = lat < 29.5 && lon > -97.5 && lon < -81
  const atlantic = lon > -75.5 + Math.max(0, lat - 41) * 1.4 || (lat < 25 && lon > -90)
  if (lon < west || gulf || atlantic) return 0
  const plains = Math.min(1600, 300 + Math.max(0, -95 - lon) * 120)
  return Math.max(
    plains,
    ridge(lon, lat, -121.5, 41, -118, 35.5, 2600, 0.6),
    ridge(lon, lat, -121.8, 49, -121.5, 41, 1700, 0.6),
    ridge(lon, lat, -114, 49, -105.5, 36, 2800, 2),
    ridge(lon, lat, -117.5, 41, -113, 38, 1400, 2.2),
    ridge(lon, lat, -111.5, 38, -108, 35, 1700, 1.5),
    ridge(lon, lat, -106, 30, -101, 22, 2000, 2.5),
    ridge(lon, lat, -84, 34.5, -77, 41, 800, 1),
  )
}

/** `fixtureElevation` as the surface tile codes it. */
export function fixtureElevationCode(u: number, v: number): number {
  const { vmin, vmax } = FIXTURE_SURFACE
  return Math.max(0, Math.min(255, Math.round(((fixtureElevation(u, v) - vmin) / (vmax - vmin)) * 255)))
}

export function buildVolumeFixture(): VolumeFixture {
  const layout = parseVolumeLayout(FIXTURE_LAYOUT)
  if (!layout) throw new Error('volume fixture: the layout does not parse')
  const { width, height } = layout.frame
  const data = new Uint8Array(width * height)
  const tw = layout.tile.width
  const th = layout.tile.height
  const write = (at: SlotRef, code: (u: number, v: number) => number) => {
    const rect = rasterRect(layout, at)
    for (let row = 0; row < th; row++) {
      for (let col = 0; col < tw; col++) {
        const p = fieldTexelInFrame(layout, rect, col, row)
        data[p.y * width + p.x] = code((col + 0.5) / tw, (row + 0.5) / th)
      }
    }
  }
  layout.levels.forEach((level, i) => write(level.at, (u, v) => fixtureCode(i, u, v)))
  if (layout.surfaceTile) write(layout.surfaceTile.at, fixtureElevationCode)
  return { layout, scale: FIXTURE_SCALE, plane: { data, width, height } }
}

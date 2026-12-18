// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

// doc-exempt: test infrastructure, not an app module — the volume wire's
// fixtures, imported only by tests on both sides of the wire.

/**
 * One volume, the way a producer would publish it: the first dataset's
 * plan (4096×2048 H.264, 15 levels and the surface tile in 16 slots of
 * a 4 × 4 grid, `docs/VOLUMETRIC_PHASE4_PLAN.md` open question 1), over
 * a CONUS box, with a smoke scale from 0. Shared by the serializer, the
 * federation conformance test, the app's inbound copy and the Second
 * Life order pins, so all of them read the same row.
 */

import type { ColorScale } from './color-scale'

export const VOLUME_BOX = { n: 53, s: 21, w: -134, e: -60 }

export const VOLUME_HEIGHTS = [0, 100, 250, 500, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 8000, 10000, 12000]

/** A version-1 layout that parses, as a producer writes it. */
export function volumeLayoutJson(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    box: { ...VOLUME_BOX },
    frame: { width: 4096, height: 2048 },
    framesPerStep: 1,
    grid: { cols: 4, rows: 4 },
    tile: { width: 1008, height: 496, gutter: 8, pitch: { width: 1024, height: 512 } },
    projection: 'equirect',
    levels: VOLUME_HEIGHTS.map((heightM, i) => ({ heightM, at: { frame: 0, slot: i } })),
    verticalDatum: 'agl',
    heightSource: 'model-geopotential',
    nearSurface: 'field',
    surfaceTile: { at: { frame: 0, slot: VOLUME_HEIGHTS.length }, vmin: -100, vmax: 4400 },
    defaultExaggeration: 20,
    extinction: 'value',
    ...over,
  }
}

/** The same layout spread over two frames, with the header the parser
 *  requires: even levels in frame 0, odd in frame 1. */
export function twoFrameLayoutJson(): Record<string, unknown> {
  return volumeLayoutJson({
    framesPerStep: 2,
    levels: VOLUME_HEIGHTS.map((heightM, i) => ({ heightM, at: { frame: i % 2, slot: Math.floor(i / 2) } })),
    surfaceTile: { at: { frame: 1, slot: 7 }, vmin: -100, vmax: 4400 },
    header: { x: 0, y: 1536, blocks: 24 },
  })
}

/** Smoke concentration from 0, as `value` extinction needs it. */
export const VOLUME_SCALE: ColorScale = {
  stops: [
    { t: 0, rgba: [0, 0, 0, 0] },
    { t: 0.4, rgba: [70, 110, 220, 120] },
    { t: 1, rgba: [255, 230, 120, 255] },
  ],
  vmin: 0,
  vmax: 2e-7,
  units: 'kg m-3',
  transparentRange: 12 / 256,
}

export const VOLUME_ATLAS_URL = 'https://assets.example.org/videos/VOL/atlas/master.m3u8'
export const VOLUME_CODEC = 'avc1.640033'

/** The four columns migration 0063 adds, filled for a volume row whose
 *  box, body and rate are the fixture's. */
export function volumeColumns(over: Partial<Record<'volume_ref' | 'volume_codec' | 'volume_layout' | 'volume_color_scale', string | null>> = {}) {
  return {
    volume_ref: `url:${VOLUME_ATLAS_URL}`,
    volume_codec: VOLUME_CODEC,
    volume_layout: JSON.stringify(volumeLayoutJson()),
    volume_color_scale: JSON.stringify(VOLUME_SCALE),
    ...over,
  }
}

/** The companion columns a volume row needs beside them: the layout's
 *  box, so `layoutMatchesBox` holds. */
export const VOLUME_ROW_BOX = { bbox_n: 53, bbox_s: 21, bbox_w: -134, bbox_e: -60 }

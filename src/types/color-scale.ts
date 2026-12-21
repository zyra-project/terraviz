// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The data-encoded video sidecar — the palette and scale that turn a
 * grayscale frame back into colour and numbers at display time.
 *
 * Shared by the publisher API (`functions/`), the SPA renderers
 * (`src/services/`), and the publisher portal, so the shape is defined
 * once here rather than three times. See
 * `docs/DATA_ENCODED_VIDEO_PLAN.md`.
 *
 * A data-encoded dataset ships frames whose luma *is* the normalised
 * value: black is `vmin` (and no data, unless `dataMinLuma` reserves a
 * band of codes for it), white is `vmax`. Nothing in
 * the frame says what that means, so the row carries this alongside —
 * the palette to colour it with, the range to scale it by, and the
 * units to report it in.
 *
 * Everything here is pure and dependency-free: it is imported by
 * Workers code, by browser code, and by tests.
 */

/** The only encoding defined so far. A dataset whose `renderEncoding`
 *  is absent is a picture and takes every path it takes today. */
export const RENDER_ENCODING_DATA_LUMA = 'data-luma'

export type RenderEncoding = typeof RENDER_ENCODING_DATA_LUMA

/** Width of the LUT the shaders sample. 256 because the source is an
 *  8-bit luma channel — a wider LUT cannot express more. */
export const COLOR_SCALE_LUT_SIZE = 256

/** Length cap on the stored JSON. Generous next to `probing_info`'s
 *  4096 because a palette can legitimately carry a stop per code
 *  value, and ~256 stops serialise to roughly 10 KB. */
export const COLOR_SCALE_MAX_CHARS = 16_384

/** One palette stop. `t` is the normalised position in [0,1]; `rgba`
 *  is 0-255 per channel, alpha included, because the palettes zyra
 *  reads (`--cmap-file`) carry their own transparency. */
export interface ColorScaleStop {
  t: number
  rgba: [number, number, number, number]
}

export interface ColorScale {
  /** Ascending by `t`, at least two entries. */
  stops: ColorScaleStop[]
  /** Physical value at luma 0. */
  vmin: number
  /** Physical value at luma 255. */
  vmax: number
  /** Unit label for the readout, e.g. `mg m-2`. */
  units?: string
  /**
   * Normalised width at the bottom of the range that is forced fully
   * transparent. The published smoke pipeline uses 12/256 ≈ 0.047:
   * values that low look like "nothing here" on the globe, and drawing
   * them produces a haze over the whole globe. They are still data
   * (the readout says "less than" the first value drawn), except that
   * with no `dataMinLuma` code 0 is also where the encoder writes no
   * data (`readCode`).
   */
  transparentRange?: number
  /**
   * Lowest luma code that carries data. Codes below it are the
   * reserved no-data band — the frame has nothing to report there, and
   * neither the palette nor the readout may treat them as a value.
   *
   * Absent means 0, which is what every dataset published before this
   * field existed already meant. `lumaToValue` and `buildColorScaleLut`
   * both reduce to their previous expressions when it is 0, so
   * backwards compatibility is a property of the arithmetic rather
   * than of a branch that could be got wrong.
   *
   * This differs from `transparentRange` in kind, not just in units:
   * `transparentRange` hides a band that *is* data but is too faint to
   * be worth drawing, while this one declares a band that is not data
   * at all. When both are set they must agree about where data starts
   * — `parseColorScale` refuses the sidecar otherwise.
   */
  dataMinLuma?: number
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

function parseStop(raw: unknown): ColorScaleStop | null {
  if (typeof raw !== 'object' || raw === null) return null
  const { t, rgba } = raw as { t?: unknown; rgba?: unknown }
  if (!isFiniteNumber(t) || t < 0 || t > 1) return null
  if (!Array.isArray(rgba) || rgba.length !== 4) return null
  const channels: number[] = []
  for (const c of rgba) {
    if (!isFiniteNumber(c) || c < 0 || c > 255) return null
    channels.push(c)
  }
  return { t, rgba: [channels[0], channels[1], channels[2], channels[3]] }
}

/**
 * Parse an untrusted sidecar into a `ColorScale`, or `null`.
 *
 * Fail-closed on purpose: a malformed sidecar returns `null`, the
 * caller treats the dataset as a picture, and the viewer sees raw
 * grayscale rather than confidently-wrong colours over a plausible
 * palette. Accepts either a JSON string (how D1 stores it) or an
 * already-parsed object (how the wire delivers it).
 */
export function parseColorScale(input: unknown): ColorScale | null {
  let raw: unknown = input
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (typeof raw !== 'object' || raw === null) return null
  const { stops, vmin, vmax, units, transparentRange, dataMinLuma } = raw as Record<string, unknown>
  if (!Array.isArray(stops) || stops.length < 2) return null
  if (!isFiniteNumber(vmin) || !isFiniteNumber(vmax) || vmin === vmax) return null

  const parsed: ColorScaleStop[] = []
  for (const s of stops) {
    const stop = parseStop(s)
    if (!stop) return null
    parsed.push(stop)
  }
  // Sort rather than reject: stop order is a serialisation detail and
  // an out-of-order palette is still fully determined.
  parsed.sort((a, b) => a.t - b.t)

  const scale: ColorScale = { stops: parsed, vmin, vmax }
  if (typeof units === 'string' && units.trim() !== '') scale.units = units
  if (isFiniteNumber(transparentRange) && transparentRange > 0 && transparentRange < 1) {
    scale.transparentRange = transparentRange
  }

  // Rejected rather than ignored, which is the opposite of how
  // `transparentRange` above is treated, and deliberately so: a dropped
  // `transparentRange` costs some haze at the bottom of the ramp, while
  // a dropped `dataMinLuma` silently shifts the value of *every* texel
  // in the frame by the width of the band. A sidecar that meant to
  // declare one and got it wrong must not publish numbers as if it had
  // never tried.
  if (dataMinLuma !== undefined && dataMinLuma !== null) {
    if (!isFiniteNumber(dataMinLuma)) return null
    // 254 rather than 255: at 255 the band swallows every code but one,
    // and `lumaToValue`'s `255 - lo` denominator goes to zero. A scale
    // with a single data code is degenerate on both counts.
    if (!Number.isInteger(dataMinLuma) || dataMinLuma < 0 || dataMinLuma > 254) return null
    scale.dataMinLuma = dataMinLuma
  }

  // Both present: they have to describe the same boundary.
  // `transparentRange` hides a code when `luma / 255 < transparentRange`,
  // so the first code it leaves visible is `ceil(transparentRange * 255)`.
  // If that is not where the data starts, the sidecar is making two
  // different claims about one band — either colouring texels the
  // readout calls absent, or reporting numbers for texels the globe
  // draws as empty. Both are the confidently-wrong failure this whole
  // contract exists to avoid, so refuse instead of picking a winner.
  if (scale.dataMinLuma !== undefined && scale.transparentRange !== undefined) {
    if (Math.ceil(scale.transparentRange * 255) !== scale.dataMinLuma) return null
  }
  return scale
}

/**
 * Expand a `ColorScale` into the RGBA LUT the shaders sample —
 * `COLOR_SCALE_LUT_SIZE` texels, 4 bytes each, indexed by luma.
 *
 * Interpolation is linear between adjacent stops, in straight
 * (non-premultiplied) 8-bit space, which is what the shader's
 * `mix(base, palette, alpha)` expects.
 */
export function buildColorScaleLut(scale: ColorScale): Uint8Array {
  const lut = new Uint8Array(COLOR_SCALE_LUT_SIZE * 4)
  const { stops } = scale
  // Below `transparentRange` the values are too faint to be worth
  // drawing; force alpha to 0 rather than trusting the palette's own
  // low end, which frequently ramps up from a small but non-zero alpha.
  const cutoff = scale.transparentRange ?? 0
  const lo = scale.dataMinLuma ?? 0
  const top = COLOR_SCALE_LUT_SIZE - 1
  let si = 0
  for (let i = 0; i < COLOR_SCALE_LUT_SIZE; i++) {
    // The palette spans the DATA band, not the whole code range, so a
    // code's colour and the value `lumaToValue` reports for it come out
    // of the same mapping. Skipping this would leave the colorbar's
    // labels offset from its colours by the width of the band — the
    // reserved codes would take the palette's low end while the first
    // code carrying `vmin` took something above it. With `lo` at 0 this
    // is `i / 255`, the expression it has always been.
    const t = i <= lo ? 0 : (i - lo) / (top - lo)
    while (si < stops.length - 2 && stops[si + 1].t < t) si++
    const a = stops[si]
    const b = stops[si + 1] ?? a
    const span = b.t - a.t
    const f = span > 0 ? Math.min(1, Math.max(0, (t - a.t) / span)) : 0
    const o = i * 4
    for (let c = 0; c < 4; c++) {
      lut[o + c] = Math.round(a.rgba[c] + (b.rgba[c] - a.rgba[c]) * f)
    }
    // Both tests are in code space. They select the same codes whenever
    // both fields are set, since `parseColorScale` rejects sidecars
    // where they disagree, so each can act alone without the other
    // needing to know.
    if (i < lo || i / top < cutoff) lut[o + 3] = 0
  }
  return lut
}

/**
 * Recover the physical value from a sampled luma code (0-255).
 *
 * The inverse of what zyra's writer does: it normalised against
 * `vmin`/`vmax` and never autoscaled per frame, precisely so this
 * mapping is the same for every frame in the dataset.
 *
 * `dataMinLuma` shifts the bottom of the mapping to the first code that
 * carries data, so `vmin` lands there rather than at 0. Absent, it is 0
 * and the expression reduces exactly to the one this has always been.
 *
 * Only meaningful for a code the frame actually measured: below
 * `dataMinLuma` the result runs off the bottom of the range and means
 * nothing. It is deliberately left un-clamped, because clamping would
 * return `vmin` — a number indistinguishable from a real reading at the
 * bottom of the scale. Ask `isTransparentLuma` first.
 */
export function lumaToValue(luma: number, scale: ColorScale): number {
  const lo = scale.dataMinLuma ?? 0
  return scale.vmin + ((luma - lo) / (255 - lo)) * (scale.vmax - scale.vmin)
}

/** Whether a sampled luma falls in the region the palette draws as
 *  nothing: the declared no-data band, or the transparent band, data
 *  too faint to draw (`readCode` tells the readout which). `dataMinLuma`
 *  wins when set: it is the stronger claim of the two, and the parser
 *  has already established that a `transparentRange` alongside it
 *  agrees. */
export function isTransparentLuma(luma: number, scale: ColorScale): boolean {
  if (scale.dataMinLuma !== undefined) return luma < scale.dataMinLuma
  const cutoff = scale.transparentRange ?? 0
  return luma / 255 < cutoff
}

/**
 * One code's worth of value: the finest difference the transport
 * carries. The data spans the codes from `dataMinLuma` to 255, so a
 * declared no-data band leaves `255 − dataMinLuma` steps for the scale,
 * not 255. Positive whichever way the scale runs.
 */
export function quantisationStep(scale: ColorScale): number {
  const lo = scale.dataMinLuma ?? 0
  return Math.abs(scale.vmax - scale.vmin) / (255 - lo)
}

/** What one code says beyond its value (`readCode`). */
export interface CodeReading {
  /** The code's value (`lumaToValue`). Meaningless while `noData`. */
  value: number
  /** Not drawn as a value: in the declared no-data band, or, with none
   *  declared, under the palette's transparent band (`isTransparentLuma`). */
  noData: boolean
  /**
   * Under the transparent band with no no-data band declared: data too
   * faint to draw, not absence (`transparentRange`), every value of it
   * on the far side of `bound` from what is drawn. `bound` is the value
   * of the first code drawn; `side` is `'below'` unless the scale runs
   * from a higher `vmin` down to a lower `vmax`.
   */
  faint?: { bound: number; side: 'below' | 'above' }
  /**
   * The code at an end of the scale, which also holds every value past
   * that end, since the encoder clips rather than wraps: the value is a
   * floor (`'atLeast'`) or a ceiling (`'atMost'`), not a measurement.
   * Which floor or ceiling is `clippedBound`'s, half a step inside the
   * end, not the end's own value.
   * Exact codes only: video compression can move a clipped code by one
   * or two, so a saturated value can also read as a plain one.
   * Never set for a `vmin` of exactly 0 at the low end of a rising scale:
   * that is taken as the quantity's own floor (an amount, as every
   * scale published so far is and a volume's scale must be), where "at
   * most 0" would only confuse. A signed field whose scale starts at 0
   * would lose its "at most"; such a pipeline should declare
   * `dataMinLuma` and a `vmin` below 0, or this rule needs a field.
   */
  clipped?: 'atLeast' | 'atMost'
  /**
   * Code 0 with no no-data band (`dataMinLuma` absent or 0): the encoder
   * writes no data (NaN, or outside the model's domain) as code 0, so
   * there it cannot be told from the lowest value, and the readout says
   * "or no data". Set with `faint` or `clipped` or alone. A band of 0 is
   * no band: `encode-geotiff-sequence` accepts `--data-min-luma 0` and
   * still writes NaN as 0, beside `vmin`. Only a band of 1 or more says
   * where absence is.
   */
  mayBeNoData?: true
  /** `quantisationStep(scale)`. */
  quantisationStep: number
}

/** The first code the transparent band leaves drawn: the lowest that
 *  `isTransparentLuma` (with no no-data band) does not hide. Found by
 *  that same test, `code / 255 < cutoff`, rather than by
 *  `ceil(cutoff * 255)`, so the bound and the drawing cannot disagree
 *  over a rounding error in floating point. */
function firstDrawnCode(cutoff: number): number {
  let code = Math.max(0, Math.floor(cutoff * 255) - 1)
  while (code < 255 && code / 255 < cutoff) code++
  return code
}

/**
 * What a sampled code says, for a readout: its value, whether it is
 * drawn, and where it is not, whether it is absence or data too faint
 * to draw; whether it is clipped at an end of the scale; whether it can
 * be no data as well (code 0 with no band); and one code's
 * worth of value. Shared by the 2D probe and the volume's, so the two
 * never word the same code differently.
 */
export function readCode(luma: number, scale: ColorScale): CodeReading {
  const rising = scale.vmax > scale.vmin
  const reading: CodeReading = {
    value: lumaToValue(luma, scale),
    noData: isTransparentLuma(luma, scale),
    quantisationStep: quantisationStep(scale),
  }
  if ((scale.dataMinLuma ?? 0) === 0 && luma <= 0) reading.mayBeNoData = true
  if (reading.noData) {
    // A declared no-data band is absence; a transparent band alone is
    // data the palette leaves undrawn, codes 1 and up certainly, code 0
    // as well as no data (`mayBeNoData`).
    if (scale.dataMinLuma === undefined && scale.transparentRange !== undefined) {
      reading.faint = {
        bound: lumaToValue(firstDrawnCode(scale.transparentRange), scale),
        side: rising ? 'below' : 'above',
      }
    }
    return reading
  }
  if (luma >= 255) reading.clipped = rising ? 'atLeast' : 'atMost'
  else if (luma <= (scale.dataMinLuma ?? 0) && !(rising && scale.vmin === 0)) {
    reading.clipped = rising ? 'atMost' : 'atLeast'
  }
  return reading
}

/**
 * The floor (`'atLeast'`) or ceiling (`'atMost'`) a clipped reading
 * stands for, or `undefined` for one that is not clipped. Not the end's
 * own value: both writers round to the nearest code
 * (`encode-geotiff-sequence`'s `Math.round`, zyra's `luma_writer`'s
 * `np.rint`), so an end code also holds the values within half a step
 * inside its end, and 99.9 on a 0 to 100 scale is written as 255. "At
 * least 100" would be false there; "at least 99.8" is true. The bound is
 * half a step inside on either end and either direction of scale, since
 * `quantisationStep` is positive and `value` already sits at the end.
 * A writer that does not round to nearest needs up to a whole step at
 * one end. Exact for the code the writer wrote: video compression moves
 * a code by about one on top of that, as it does every reading.
 */
export function clippedBound(reading: CodeReading): number | undefined {
  if (reading.clipped === 'atLeast') return reading.value - reading.quantisationStep / 2
  if (reading.clipped === 'atMost') return reading.value + reading.quantisationStep / 2
  return undefined
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * What Orbit is told about a 3D volume on the globe. In its own module
 * because both prompts use it: the one this page builds for a visitor's
 * own AI (`docentContext.ts`) and the one the node builds for its own
 * (`functions/api/v1/_lib/orbit-own.ts`).
 */

import type { MapViewVolume } from '../types'

/** English number formats with the chip's own rounding options
 *  (`volumeControlsUI.ts`: `factor`, `km`, `volumeTerrainComparison`),
 *  so a value prints here as the chip prints it in English. English
 *  because the prompt is; the chip's translated words are not copied. */
const FACTOR_FORMAT = new Intl.NumberFormat('en', { maximumSignificantDigits: 2 })
const KM_FORMAT = new Intl.NumberFormat('en', { maximumFractionDigits: 1 })
const PERCENT_FORMAT = new Intl.NumberFormat('en', { style: 'percent', maximumSignificantDigits: 3 })
const chipFactor = (x: number): string => FACTOR_FORMAT.format(x)
const chipKm = (m: number): string => KM_FORMAT.format(m / 1000)

/** Above this a level's height is not one any atmosphere has; a record
 *  claiming it is broken, and its span is not worth repeating as fact
 *  (nor printing in exponent form). */
const VOLUME_TOP_LIMIT_M = 1_000_000

/** What the layer's stretch and the terrain's do together, as the
 *  chip's description says it: decided on the factors as printed, the
 *  ratio to three figures (`volumeTerrainComparison`). */
function terrainComparison(exaggeration: number, terrainFactor: number): string {
  if (chipFactor(exaggeration) === chipFactor(terrainFactor)) {
    return 'The layer and the mountains are stretched alike, so their heights can be compared.'
  }
  const ratio = Number((exaggeration / terrainFactor).toPrecision(3))
  return ratio > 1
    ? `The layer is stretched ${ratio} times as much as the mountains, so it can look higher above a ridge than it is, even above one it really sits below.`
    : `The layer is stretched only ${PERCENT_FORMAT.format(ratio)} as much as the mountains, so it can look lower than it is, even below a ridge it really rises above.`
}

const taller = (factor: number): string => (factor === 1 ? 'at true scale' : `${chipFactor(factor)} times taller than true`)

/**
 * A published 3D volume on the globe, in the numbers its chip prints
 * (docs/VOLUMETRIC_PHASE4_PLAN.md 4d-2). The chip is page markup, so a
 * picture of the canvas has none, and a layer drawn fifty times its
 * height reads as a plume fifty times as deep.
 *
 * The levels' span is the grid the layer is drawn in, not how high
 * anything in it reaches, and no tool reads the layer, so the section
 * says so and forbids stating a feature's height or depth: one judged
 * from the picture and divided by the factor would be a number about a
 * forecast field that nothing measured. It also says that a value
 * measured earlier was read from a 2D map, and that it stays with the
 * dataset and time it was read from: chat history outlives a change of
 * dataset, so an earlier reading may not be this dataset's at all.
 *
 * Every field is a number (the levels' heights are the record's, read
 * by `parseVolumeLayout`; the rest are the app's), checked here, so no
 * text from a record reaches the prompt this way. A value that is not a
 * finite number, or a span no atmosphere has, drops the section rather
 * than printing it as a scale.
 */
export function volumeScaleText(volume: MapViewVolume): string {
  const { exaggeration, bottomM, topM, opacityGain, terrainFactor, lifted } = volume
  const finite = [exaggeration, bottomM, topM, opacityGain, terrainFactor].every(Number.isFinite)
  if (!finite || !(exaggeration > 0) || !(bottomM >= 0) || !(topM >= bottomM) || topM > VOLUME_TOP_LIMIT_M) return ''

  const lines: string[] = [
    'The dataset is drawn as a 3D layer in place of its 2D map. A picture of the globe does not show its vertical scale; the visitor sees it in a label on screen:',
    `- The data's levels run from ${chipKm(bottomM)} to ${chipKm(topM)} km above the ground. That is the space the layer is drawn in, not how high or deep anything in it reaches.`,
    exaggeration === 1
      ? '- It is drawn at true scale, with no vertical exaggeration.'
      : `- It is drawn ${chipFactor(exaggeration)} times taller than true (vertical exaggeration).`,
  ]
  if (opacityGain > 0 && opacityGain !== 1) {
    lines.push(`- Its opacity is set to ${chipFactor(opacityGain)} times what the layer opened with, so it looks ${opacityGain > 1 ? 'more solid' : 'more see-through'}. That is a drawing setting; it does not mean more of anything.`)
  }
  if (terrainFactor > 0) {
    lines.push(lifted
      ? `- 3D terrain is on, drawn ${taller(terrainFactor)}, and the layer's heights start from its surface. ${terrainComparison(exaggeration, terrainFactor)}`
      : `- 3D terrain is on, drawn ${taller(terrainFactor)}. The layer's heights are measured from the ground but drawn from sea level, so near mountains its lowest levels are drawn inside the terrain.`)
  }
  lines.push(
    '- The Earth imagery beneath the layer is not data; only the layer is.',
    'Do not say how high or deep anything in the layer reaches, in kilometres or by correcting how tall it looks: no tool reads values or heights from the 3D layer. If asked, give the scale and the levels\' span, and say the 3D layer cannot be measured here; the visitor can point at the layer to read the value and height at one spot. Any value measured earlier in this conversation was read from a 2D map, never from the 3D layer, and it may be another dataset\'s or another time\'s: keep it with the dataset and time it was read from, and do not attach it to a height in the layer.',
  )
  return lines.join('\n')
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, expect, it } from 'vitest'
import { VOLUME_MARCH_GLSL } from './volumeRaymarch'
import { DEFAULT_VOLUME_VIEW, VOLUME_EXAGGERATION_RANGE, VOLUME_MAX_STEPS, twoFigures, volumeViewFor, volumeViewProblem } from './volumeView'

describe('volumeViewProblem', () => {
  it('takes the default view', () => {
    expect(volumeViewProblem(DEFAULT_VOLUME_VIEW)).toBeNull()
    expect(Object.isFrozen(DEFAULT_VOLUME_VIEW)).toBe(true)
  })

  it.each([
    ['no exaggeration', { exaggeration: 0 }],
    ['a NaN exaggeration', { exaggeration: Number.NaN }],
    ['a negative density', { densityPerKm: -0.1 }],
    ['an infinite density', { densityPerKm: Number.POSITIVE_INFINITY }],
    ['no steps', { steps: 0 }],
    ['fractional steps', { steps: 1.5 }],
    ['more steps than the loop allows', { steps: VOLUME_MAX_STEPS + 1 }],
    ['voxels that are not a boolean', { voxels: 1 as unknown as boolean }],
  ])('refuses %s', (_, change) => {
    expect(volumeViewProblem({ ...DEFAULT_VOLUME_VIEW, ...change })).not.toBeNull()
  })

  it("takes clear air, the loop's limit and an unset voxels", () => {
    expect(volumeViewProblem({ ...DEFAULT_VOLUME_VIEW, densityPerKm: 0, steps: VOLUME_MAX_STEPS })).toBeNull()
    expect(volumeViewProblem({ exaggeration: 1, densityPerKm: 1, steps: 1 })).toBeNull()
  })

  it("is the shader's own loop bound", () => {
    expect(VOLUME_MARCH_GLSL).toContain(`const int VOLUME_MAX_STEPS = ${VOLUME_MAX_STEPS};`)
  })
})

describe('volumeViewFor', () => {
  it("opens at the sidecar's exaggeration, held to the range a viewer can choose", () => {
    expect(volumeViewFor({})).toEqual(DEFAULT_VOLUME_VIEW)
    expect(volumeViewFor({ defaultExaggeration: 40 }).exaggeration).toBe(40)
    expect(volumeViewFor({ defaultExaggeration: 1000 }).exaggeration).toBe(VOLUME_EXAGGERATION_RANGE.max)
    expect(volumeViewFor({ defaultExaggeration: 0.5 }).exaggeration).toBe(VOLUME_EXAGGERATION_RANGE.min)
  })

  it('rounds as the slider does, so the chip prints what is drawn', () => {
    expect(volumeViewFor({ defaultExaggeration: 125 }).exaggeration).toBe(130)
    expect(volumeViewFor({ defaultExaggeration: 37.5 }).exaggeration).toBe(38)
    expect(volumeViewFor({ defaultExaggeration: 1.25 }).exaggeration).toBe(1.3)
  })

  it('returns a view of its own, not the frozen default', () => {
    const v = volumeViewFor({})
    v.exaggeration = 3
    expect(DEFAULT_VOLUME_VIEW.exaggeration).toBe(50)
  })
})

describe('twoFigures', () => {
  it('keeps two significant figures, without float noise', () => {
    expect(twoFigures(0.30000000000000004)).toBe(0.3)
    expect(twoFigures(0.123)).toBe(0.12)
    expect(twoFigures(1)).toBe(1)
    expect(twoFigures(199.6)).toBe(200)
    expect(twoFigures(0)).toBe(0)
    expect(twoFigures(Number.NaN)).toBeNaN()
  })
})

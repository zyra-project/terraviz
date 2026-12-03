// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The volume checks' faults still point at real text. The checks
 * themselves need a browser and are not in CI; this is, so a fault
 * whose target moved is found when the target moves.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { VOLUME_MARCH_GLSL } from '../../src/services/volumeRaymarch'
import { applyFault, ATLAS_FAULTS, GLSL_FAULTS, PASS_FAULTS } from './faults'

const atlasSource = readFileSync(join(__dirname, '..', '..', 'src', 'services', 'volumeAtlas.ts'), 'utf8')
const passSource = readFileSync(join(__dirname, '..', '..', 'src', 'services', 'volumePass.ts'), 'utf8')

describe('volume parity faults', () => {
  it.each(GLSL_FAULTS.filter(f => f.find).map(f => [f.name, f] as const))('finds its GLSL once: %s', (_, fault) => {
    expect(applyFault(VOLUME_MARCH_GLSL, fault, 'VOLUME_MARCH_GLSL')).not.toBe(VOLUME_MARCH_GLSL)
  })

  it.each(ATLAS_FAULTS.map(f => [f.name, f] as const))('finds its atlas source once: %s', (_, fault) => {
    expect(applyFault(atlasSource, fault, 'volumeAtlas.ts')).not.toBe(atlasSource)
  })

  it.each(PASS_FAULTS.map(f => [f.name, f] as const))('finds its pass source once: %s', (_, fault) => {
    expect(applyFault(passSource, fault, 'volumePass.ts')).not.toBe(passSource)
  })

  it('refuses a fault whose text is missing or repeated', () => {
    expect(() => applyFault('a a', { name: 'twice', find: 'a', replace: 'b' }, 'x')).toThrow(/2 times/)
    expect(() => applyFault('a', { name: 'never', find: 'z', replace: 'b' }, 'x')).toThrow(/0 times/)
  })
})

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The globe layer's handling of a volume (`setVolume`, `addVolumeFrame`,
 * `setVolumeView` and the volume layer), with the pass replaced by a
 * recorder: what is held before the pass exists, what a refused view
 * costs, what happens after the layer is removed, and when the volume
 * layer draws. The pass's own drawing is held to its mirror on WebGL by
 * `scripts/volume-parity/pass.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { until } from '../test-utils'

const fake = vi.hoisted(() => ({
  log: [] as string[],
  failConstruction: false,
  failOnVolume: null as string | null,
  decision: { kind: 'copy', completes: true } as unknown,
  drawn: [] as ArrayLike<number>[],
  terrain: [] as number[],
  /** What `pick` answers, and the reads behind a `'pending'` one:
   *  `collectReads` lands one per call while `reads` is above zero. */
  reading: { lat: 1, lon: 2 } as unknown,
  reads: 0,
  collectThrows: false,
}))

vi.mock('./volumePass', () => {
  const name = (x: unknown) => (x as { name?: string } | null)?.name ?? 'none'
  class VolumePass {
    spec: unknown = null
    failure: string | null = null
    terrain = 0
    get floorUnlifted() {
      return this.terrain > 0 && (this.spec as { lifted?: boolean } | null)?.lifted === false
    }
    constructor() {
      if (fake.failConstruction) throw new Error('the WebGL context is lost')
      fake.log.push('construct')
    }
    setView(v: { steps: number }) {
      fake.log.push(`setView ${v.steps}`)
    }
    setTerrainExaggeration(x: number) {
      this.terrain = x
      fake.terrain.push(x)
    }
    setVolume(s: unknown) {
      this.spec = s
      this.failure = s ? fake.failOnVolume : null
      fake.log.push(`setVolume ${name(s)}`)
    }
    resetAtlas() {
      fake.log.push('resetAtlas')
    }
    addFrame(f: unknown) {
      if ((f as { closed?: boolean }).closed) throw new TypeError('the frame is closed')
      fake.log.push(`addFrame ${name(f)} into ${name(this.spec)}`)
      return fake.decision
    }
    draw(matrix: ArrayLike<number>) {
      fake.drawn.push(matrix)
      return true
    }
    skipFrame() {
      fake.log.push('skipFrame')
    }
    pick(x: number, y: number) {
      fake.log.push(`pick ${x} ${y}`)
      return fake.reading
    }
    collectReads() {
      fake.log.push('collectReads')
      if (fake.collectThrows) throw new Error('getBufferSubData failed')
      if (fake.reads === 0) return false
      fake.reads--
      return true
    }
    get readsPending() {
      return fake.reads > 0
    }
    dispose() {
      fake.log.push('dispose')
    }
  }
  return { VolumePass }
})

import { createEarthTileLayer } from './earthTileLayer'
import { logger } from '../utils/logger'

/** A context that answers every call, enough for the layer's `onAdd`. */
function fakeGl(): WebGL2RenderingContext {
  return new Proxy(
    {},
    {
      get(_t, p) {
        if (p === 'getShaderParameter' || p === 'getProgramParameter') return () => true
        if (p === 'isContextLost') return () => false
        if (p === 'getParameter' || p === 'getError') return () => 0
        if (p === 'getExtension') return () => null
        if (typeof p === 'string' && /^[A-Z_0-9]+$/.test(p)) return 1
        return () => ({})
      },
    },
  ) as WebGL2RenderingContext
}

const fakeMap = new Proxy({}, { get: (_t, p) => (p === 'getCenter' ? () => ({ lat: 0, lng: 0 }) : () => undefined) }) as never

type Layer = { onAdd(map: never, gl: WebGL2RenderingContext): void; onRemove(map: never, gl: WebGL2RenderingContext): void }
type Drawable = { render(gl: WebGL2RenderingContext, args: unknown): void }

const A = { name: 'A' } as never
const B = { name: 'B' } as never
const frame = (name: string, closed = false) => ({ name, closed }) as never
const view = (steps: number) => ({ exaggeration: 50, densityPerKm: 0.1, steps, voxels: false })

/** A layer added to a context, with its volume module loaded. */
async function added(ctl = createEarthTileLayer(), gl = fakeGl()) {
  ;(ctl.layer as unknown as Layer).onAdd(fakeMap, gl)
  return { ctl, gl }
}

describe('earthTileLayer volume', () => {
  beforeEach(() => {
    fake.log.length = 0
    fake.drawn.length = 0
    fake.terrain.length = 0
    fake.failConstruction = false
    fake.failOnVolume = null
    fake.decision = { kind: 'copy', completes: true }
    fake.reading = { lat: 1, lon: 2 }
    fake.reads = 0
    fake.collectThrows = false
  })

  it('holds the latest frame until the pass exists, then offers it into the volume', async () => {
    const ctl = createEarthTileLayer()
    ctl.setVolume(A)
    expect(ctl.addVolumeFrame(frame('f1'))).toEqual({ kind: 'held' })
    expect(ctl.addVolumeFrame(frame('f2'))).toEqual({ kind: 'held' })
    await added(ctl)
    await until(() => fake.log.includes('setVolume A'), 'the pass to be built')
    expect(fake.log).toEqual(['construct', 'setVolume A', 'addFrame f2 into A'])
    expect(ctl.addVolumeFrame(frame('f3'))).toEqual({ kind: 'copy', completes: true })
  })

  it('offers nothing and holds nothing with no volume set', async () => {
    const ctl = createEarthTileLayer()
    expect(ctl.addVolumeFrame(frame('f1'))).toBeNull()
  })

  it('drops a view the pass would refuse, set before the pass exists, and shows the volume anyway', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const ctl = createEarthTileLayer()
    ctl.setVolumeView(view(0))
    ctl.setVolume(A)
    await added(ctl)
    await until(() => fake.log.includes('setVolume A'), 'the pass to be built')
    expect(fake.log).toEqual(['construct', 'setVolume A'])
    expect(warn).toHaveBeenCalledWith('[EarthTileLayer] volume view refused:', expect.stringContaining('steps'))
    warn.mockRestore()
  })

  it('ignores a refused view once loaded, keeping the last, and later volumes still show', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const { ctl } = await added()
    ctl.setVolumeView(view(32))
    ctl.setVolume(A)
    await until(() => fake.log.includes('setVolume A'), 'the pass to be built')
    ctl.setVolumeView(view(0))
    ctl.setVolume(B)
    expect(fake.log).toEqual(['construct', 'setView 32', 'setVolume A', 'setView 32', 'setVolume B'])
    warn.mockRestore()
  })

  it('builds nothing after the layer is removed', async () => {
    const { ctl, gl } = await added()
    ctl.setVolume(A)
    await until(() => fake.log.includes('setVolume A'), 'the pass to be built')
    ;(ctl.layer as unknown as Layer).onRemove(fakeMap, gl)
    ctl.setVolume(B)
    expect(ctl.addVolumeFrame(frame('f1'))).toBeNull()
    expect(fake.log).toEqual(['construct', 'setVolume A', 'dispose'])
    ;(ctl.volumeLayer as unknown as Drawable).render(gl, { defaultProjectionData: { projectionTransition: 1 }, modelViewProjectionMatrix: [] })
    expect(fake.drawn).toHaveLength(0)
  })

  it('holds no frames for a pass that could not be built, and tries again on the next volume', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    fake.failConstruction = true
    const { ctl } = await added()
    ctl.setVolume(A)
    await until(() => warn.mock.calls.some(c => c[0] === '[EarthTileLayer] volume pass unavailable:'), 'the failed build')
    expect(ctl.addVolumeFrame(frame('f1'))).toBeNull()
    fake.failConstruction = false
    ctl.setVolume(B)
    expect(fake.log).toEqual(['construct', 'setVolume B'])
    warn.mockRestore()
  })

  it('logs a held frame whose source went away rather than throwing', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const ctl = createEarthTileLayer()
    ctl.setVolume(A)
    ctl.addVolumeFrame(frame('closed', true))
    await added(ctl)
    await until(() => warn.mock.calls.some(c => c[0] === '[EarthTileLayer] volume frame not assembled:'), 'the logged frame')
    expect(fake.log).toEqual(['construct', 'setVolume A'])
    expect(ctl.addVolumeFrame(frame('f2'))).toEqual({ kind: 'copy', completes: true })
    warn.mockRestore()
  })

  it("draws with the globe's double matrix, and not once the Mercator transition starts", async () => {
    const { ctl, gl } = await added()
    ctl.setVolume(A)
    await until(() => fake.log.includes('setVolume A'), 'the pass to be built')
    const layer = ctl.volumeLayer as unknown as Drawable
    const double = Float64Array.from({ length: 16 }, (_, i) => i)
    layer.render(gl, { defaultProjectionData: { projectionTransition: 0.5, mainMatrix: new Float32Array(16) }, modelViewProjectionMatrix: double })
    expect(fake.drawn).toHaveLength(0)
    // A frame with no volume drawn is one the readout reads nothing from.
    expect(fake.log).toContain('skipFrame')
    layer.render(gl, { defaultProjectionData: { projectionTransition: 1, mainMatrix: new Float32Array(16) }, modelViewProjectionMatrix: double })
    expect(fake.drawn).toEqual([double])
  })

  it('hands out the pass’s readout, and none before there is a pass', async () => {
    const { ctl } = await added()
    expect(ctl.pickVolume(0.25, -0.5)).toBeNull()
    ctl.setVolume(A)
    await until(() => fake.log.includes('setVolume A'), 'the pass to be built')
    expect(ctl.pickVolume(0.25, -0.5)).toEqual({ lat: 1, lon: 2 })
    expect(fake.log).toContain('pick 0.25 -0.5')
  })

  describe("the readout's reads on their way (Phase 4e-3)", () => {
    const collects = () => fake.log.filter((x) => x === 'collectReads').length
    const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve))

    it('polls them on animation frames, not MapLibre’s, until they land, and says each time', async () => {
      const { ctl, gl } = await added()
      ctl.setVolume(A)
      await until(() => fake.log.includes('setVolume A'), 'the pass to be built')
      const landed = vi.fn()
      ctl.onVolumeReadsLanded(landed)
      fake.reading = 'pending'
      fake.reads = 2
      expect(ctl.pickVolume(0, 0)).toBe('pending')
      // Asked again before a frame: one poll, not two.
      expect(ctl.pickVolume(0, 0)).toBe('pending')
      await until(() => landed.mock.calls.length === 2, 'both batches to land')
      await nextFrame()
      // Nothing on its way: the poll stopped with the second landing.
      expect(collects()).toBe(2)
      // The volume layer's frame polls nothing (a still globe draws none).
      ;(ctl.volumeLayer as unknown as Drawable).render(gl, { defaultProjectionData: { projectionTransition: 1 }, modelViewProjectionMatrix: [] })
      expect(collects()).toBe(2)
    })

    it('stops polling once the layer is removed', async () => {
      const { ctl, gl } = await added()
      ctl.setVolume(A)
      await until(() => fake.log.includes('setVolume A'), 'the pass to be built')
      fake.reading = 'pending'
      fake.reads = 1
      expect(ctl.pickVolume(0, 0)).toBe('pending')
      ;(ctl.layer as unknown as Layer).onRemove(fakeMap, gl)
      // Asked for after the poll's, so it would have run by now.
      await nextFrame()
      expect(collects()).toBe(0)
    })

    it('logs a poll that throws once, stops it, and polls again for the next pending readout', async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      const { ctl } = await added()
      ctl.setVolume(A)
      await until(() => fake.log.includes('setVolume A'), 'the pass to be built')
      fake.reading = 'pending'
      fake.reads = 5
      fake.collectThrows = true
      ctl.pickVolume(0, 0)
      await until(() => collects() === 1, 'the first poll')
      await nextFrame()
      expect(collects()).toBe(1)
      ctl.pickVolume(0, 0)
      await until(() => collects() === 2, 'the next poll')
      const said = warn.mock.calls.filter((c) => String(c[0]).includes("reads could not be landed"))
      expect(said).toHaveLength(1)
      warn.mockRestore()
    })

    it('keeps polling through a listener that throws', async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      const { ctl } = await added()
      ctl.setVolume(A)
      await until(() => fake.log.includes('setVolume A'), 'the pass to be built')
      const landed = vi.fn(() => {
        throw new Error('the strip went away')
      })
      ctl.onVolumeReadsLanded(landed)
      fake.reading = 'pending'
      fake.reads = 2
      ctl.pickVolume(0, 0)
      await until(() => landed.mock.calls.length === 2, 'both batches to land')
      expect(warn).toHaveBeenCalledWith('[EarthTileLayer] the volume readout could not read again:', expect.any(Error))
      warn.mockRestore()
    })
  })

  it('lifts the floor by the terrain set before and after the pass exists, and says when it cannot', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const ctl = createEarthTileLayer()
    ctl.setTerrainExaggeration(5)
    ctl.setVolume({ name: 'flat', lifted: false } as never)
    await added(ctl)
    await until(() => fake.log.includes('setVolume flat'), 'the pass to be built')
    expect(fake.terrain).toEqual([5])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no surface tile'))
    warn.mockClear()
    ctl.setTerrainExaggeration(-1)
    ctl.setTerrainExaggeration(Number.NaN)
    expect(fake.terrain).toEqual([5])
    ctl.setTerrainExaggeration(0)
    expect(fake.terrain).toEqual([5, 0])
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('says when terrain turned on later leaves a shown volume unlifted, and not for one it lifts', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const { ctl } = await added()
    ctl.setVolume({ name: 'flat', lifted: false } as never)
    await until(() => fake.log.includes('setVolume flat'), 'the pass to be built')
    expect(warn).not.toHaveBeenCalled()
    ctl.setTerrainExaggeration(5)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no surface tile'))
    warn.mockClear()
    ctl.setTerrainExaggeration(0)
    ctl.setVolume({ name: 'lifted', lifted: true } as never)
    ctl.setTerrainExaggeration(5)
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })
  describe('volume state', () => {
    it('reads building until a timestep is assembled, then ready, and none once cleared', async () => {
      const ctl = createEarthTileLayer()
      const told: string[] = []
      ctl.onVolumeState(state => told.push(state))
      expect(ctl.volumeState()).toBe('none')
      ctl.setVolume(A)
      expect(ctl.volumeState()).toBe('building')
      fake.decision = { kind: 'copy', completes: false }
      expect(ctl.addVolumeFrame(frame('f1'))).toEqual({ kind: 'held' })
      await added(ctl)
      await until(() => fake.log.includes('addFrame f1 into A'), 'the held frame')
      expect(ctl.volumeState()).toBe('building')
      fake.decision = { kind: 'copy', completes: true }
      ctl.addVolumeFrame(frame('f2'))
      expect(ctl.volumeState()).toBe('ready')
      ctl.setVolume(null)
      expect(told).toEqual(['building', 'ready', 'none'])
    })

    it('reads ready when the held frame completes the first timestep', async () => {
      const ctl = createEarthTileLayer()
      ctl.setVolume(A)
      ctl.addVolumeFrame(frame('f1'))
      await added(ctl)
      await until(() => fake.log.includes('addFrame f1 into A'), 'the held frame')
      expect(ctl.volumeState()).toBe('ready')
    })

    it('reads failed for a pass that would not build, and building again for the next volume', async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      fake.failConstruction = true
      const { ctl } = await added()
      ctl.setVolume(A)
      await until(() => ctl.volumeState() === 'failed', 'the failed build')
      fake.failConstruction = false
      ctl.setVolume(B)
      expect(ctl.volumeState()).toBe('building')
      warn.mockRestore()
    })

    it('reads failed for a volume the pass refused, told to a listener set first', async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      const { ctl } = await added()
      ctl.setVolume(A)
      await until(() => fake.log.includes('setVolume A'), 'the pass to be built')
      const told: string[] = []
      ctl.onVolumeState(state => told.push(state))
      fake.failOnVolume = 'OUT_OF_MEMORY'
      ctl.setVolume(B)
      expect(ctl.volumeState()).toBe('failed')
      // A was still building, so B's building is no change to tell.
      expect(told).toEqual(['failed'])
      warn.mockRestore()
    })

    it('reads failed once a frame finds the context lost', async () => {
      const { ctl } = await added()
      ctl.setVolume(A)
      await until(() => fake.log.includes('setVolume A'), 'the pass to be built')
      fake.decision = { kind: 'skip', reason: 'context-lost' }
      ctl.addVolumeFrame(frame('f1'))
      expect(ctl.volumeState()).toBe('failed')
    })

    it('forgets the timestep in progress when asked, and does nothing with no pass', async () => {
      const ctl = createEarthTileLayer()
      ctl.resetVolumeAssembly()
      await added(ctl)
      ctl.setVolume(A)
      await until(() => fake.log.includes('setVolume A'), 'the pass to be built')
      ctl.resetVolumeAssembly()
      expect(fake.log).toEqual(['construct', 'setVolume A', 'resetAtlas'])
    })
  })
})

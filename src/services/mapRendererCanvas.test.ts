// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * What the globe's canvas tells a screen reader. Driven through
 * `describeCanvas` with a stand-in map, following
 * `mapRendererStyleDeadline.test.ts`: `init` needs a real MapLibre and
 * a WebGL context, and the point here is the attributes.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { MapRenderer } from './mapRenderer'
import { DEFAULT_VOLUME_VIEW } from './volumeView'

type Internals = {
  map: unknown
  projection: string
  canvasId: string
  describeCanvas(container: HTMLElement): void
  describeVolumeKeys(shown: boolean): void
}

function described(projection: 'globe' | 'mercator') {
  const r = new MapRenderer()
  const inner = r as unknown as Internals
  const canvas = document.createElement('canvas')
  // MapLibre's own markup, which the renderer replaces.
  canvas.setAttribute('role', 'region')
  canvas.setAttribute('aria-label', 'Map')
  inner.map = { getCanvas: () => canvas }
  inner.projection = projection
  inner.canvasId = 'globe-canvas-1'
  const container = document.createElement('div')
  container.appendChild(canvas)
  document.body.appendChild(container)
  inner.describeCanvas(container)
  return { r, canvas, container }
}

describe('the globe canvas', () => {
  afterEach(() => { document.body.innerHTML = '' })

  it('hands its keys to the map, says what it is, and how to drive it', () => {
    const { canvas } = described('globe')
    // Not a picture: a screen reader would keep the arrow keys.
    expect(canvas.getAttribute('role')).toBe('application')
    expect(canvas.getAttribute('aria-roledescription')).toBe('globe')
    expect(canvas.getAttribute('aria-label')).toBe('Earth')
    expect(canvas.id).toBe('globe-canvas-1')
    const hint = document.getElementById(canvas.getAttribute('aria-describedby')!)
    // Hidden, which a description still reads, so browse mode does not
    // read it again as a stray paragraph after every globe.
    expect(hint?.hidden).toBe(true)
    expect(hint?.textContent).toMatch(/^Arrow keys rotate the globe/)
    // The transect's draggable ends point at a hint of their own.
    expect(document.getElementById('globe-canvas-1-pin-keys')?.textContent)
      .toMatch(/^Arrow keys move this end of the line/)
  })

  it('words the catalog\'s flat map as a map', () => {
    const { canvas } = described('mercator')
    expect(canvas.getAttribute('aria-roledescription')).toBe('map')
    expect(canvas.getAttribute('aria-label')).toBe('Dataset coverage')
    const hint = document.getElementById(canvas.getAttribute('aria-describedby')!)
    expect(hint?.textContent).toMatch(/^Arrow keys move the map/)
    // No transect is drawn on it.
    expect(document.getElementById('globe-canvas-1-pin-keys')).toBeNull()
  })

  it('says how the keyboard reads a 3D layer only while one is drawn', () => {
    const { r, canvas } = described('globe')
    const inner = r as unknown as Internals
    const ids = () => canvas.getAttribute('aria-describedby')!.split(' ')
    expect(ids()).toEqual(['globe-canvas-1-keys'])
    inner.describeVolumeKeys(true)
    expect(ids()).toEqual(['globe-canvas-1-keys', 'globe-canvas-1-volume-keys'])
    expect(document.getElementById('globe-canvas-1-volume-keys')?.textContent)
      .toMatch(/the value at the center of the view is read after each move, and Enter reads it again/)
    // Told twice, listed once.
    inner.describeVolumeKeys(true)
    expect(ids()).toEqual(['globe-canvas-1-keys', 'globe-canvas-1-volume-keys'])
    inner.describeVolumeKeys(false)
    expect(ids()).toEqual(['globe-canvas-1-keys'])
  })

  it('shows the hint only on the globe whose readout is bound, and takes it away with the volume', () => {
    const { r, canvas } = described('globe')
    const inner = r as unknown as Internals & { earthLayer: unknown; latLngUnsubscribe: unknown }
    let state = 'ready'
    inner.earthLayer = { setVolume: () => {}, setVolumeView: () => {}, volumeState: () => state }
    const hinted = () => canvas.getAttribute('aria-describedby')!.includes('globe-canvas-1-volume-keys')
    // A sibling panel: a volume drawn, but no readout of its own.
    r.setVolume({} as never, DEFAULT_VOLUME_VIEW)
    expect(hinted()).toBe(false)
    // The primary: the readout is bound (promotion binds and unbinds).
    inner.latLngUnsubscribe = () => {}
    r.setVolume({} as never, DEFAULT_VOLUME_VIEW)
    expect(hinted()).toBe(true)
    r.clearLatLngCallbacks()
    expect(hinted()).toBe(false)
    inner.latLngUnsubscribe = () => {}
    r.setVolume({} as never, DEFAULT_VOLUME_VIEW)
    expect(hinted()).toBe(true)
    // Dropped: the state stays at none, and nothing else would say so.
    state = 'none'
    r.setVolume(null)
    expect(hinted()).toBe(false)
  })

  it('gives the flat map no 3D layer hint', () => {
    const { r, canvas } = described('mercator')
    ;(r as unknown as Internals).describeVolumeKeys(true)
    expect(canvas.getAttribute('aria-describedby')).toBe('globe-canvas-1-keys')
  })

  it('takes a name from whoever knows what the panel shows', () => {
    const { r, canvas } = described('globe')
    r.setCanvasDescription('Panel 2 of 4: Clouds')
    expect(canvas.getAttribute('aria-label')).toBe('Panel 2 of 4: Clouds')
  })

  it('takes its key hints away with it', () => {
    const { r, container } = described('globe')
    expect(container.querySelectorAll('p[hidden]')).toHaveLength(3)
    ;(r as unknown as Internals).map = null
    r.dispose()
    expect(container.querySelectorAll('p[hidden]')).toHaveLength(0)
  })
})

describe('picking the Analyze line', () => {
  afterEach(() => { document.body.innerHTML = '' })

  it('takes a click on the first point as activating it, not as the second pick', () => {
    const r = new MapRenderer()
    let onClick: ((e: unknown) => void) | null = null
    const inner = r as unknown as { map: unknown; addTransectMarker: (i: number) => void }
    inner.map = {
      on: (type: string, fn: (e: unknown) => void) => { if (type === 'click') onClick = fn },
      off: () => {},
    }
    // The point itself needs a real map; only the pick is under test.
    inner.addTransectMarker = () => {}
    r.beginTransect(() => {})
    const click = (target: EventTarget) => onClick!({ lngLat: { lat: 10, lng: 20 }, originalEvent: { target } })

    click(document.createElement('canvas'))
    expect(r.transectProgress()).toBe(1)
    // MapLibre reports a click inside its canvas container as a map
    // click, and a screen reader or voice control activating the point
    // sends one, which dropped the end on top of the start.
    const point = document.createElement('div')
    point.className = 'maplibregl-marker'
    const pin = document.createElement('svg')
    point.appendChild(pin)
    click(pin)
    expect(r.transectProgress()).toBe(1)
  })
})

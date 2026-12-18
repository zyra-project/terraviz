// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderDatasetForm } from './dataset-form'
import { renderDatasetEditPage } from '../pages/dataset-edit'
import type { PublisherDatasetDetail } from '../types'
import { until } from '../../../test-utils'
import { primeFeatures } from '../test-helpers'
import {
  twoFrameLayoutJson,
  VOLUME_ATLAS_URL,
  VOLUME_BOX,
  VOLUME_SCALE,
  volumeColumns,
  volumeLayoutJson,
} from '../../../types/volume-wire.test-fixtures'

/**
 * The dataset form's 3D volume section (Phase 4b-3): the plan a layout
 * packs, the volume's readiness items, the node's check as saved, and
 * a save that sends a volume field back only when it changed, since an
 * edit that moves `volume_ref` or changes the stored layout text stops
 * any atlas encode still running.
 */

beforeEach(() => {
  primeFeatures()
  document.body.innerHTML = ''
})

const EDIT_ID = '01EDIT0000000000000000000'

const COMPANION_SCALE = JSON.stringify({ ...VOLUME_SCALE, vmax: 5e-4, units: 'kg m-2' })

/** A data-encoded video over the volume's box, at 30 fps, carrying the
 *  fixture's volume (unless `over` says otherwise). */
function volumeRow(over: Partial<PublisherDatasetDetail> = {}): PublisherDatasetDetail {
  return {
    id: EDIT_ID, slug: 'smoke', title: 'Smoke', abstract: null,
    organization: null, format: 'video/mp4', visibility: 'private',
    created_at: '2026-04-01T00:00:00Z', updated_at: '2026-04-02T00:00:00Z',
    published_at: null, retracted_at: null, publisher_id: 'PUB001',
    legacy_id: null, data_ref: 'r2:videos/X/master.m3u8', thumbnail_ref: null,
    legend_ref: null, caption_ref: null, website_link: null,
    start_time: null, end_time: null, period: null, run_tour_on_load: null,
    license_spdx: 'CC0-1.0', license_url: null, license_statement: null,
    attribution_text: null, rights_holder: null, doi: null, citation_text: null,
    render_encoding: 'data-luma', color_scale: COMPANION_SCALE,
    bbox_n: VOLUME_BOX.n, bbox_s: VOLUME_BOX.s, bbox_w: VOLUME_BOX.w, bbox_e: VOLUME_BOX.e,
    ...volumeColumns(),
    ...over,
  } as PublisherDatasetDetail
}

async function mountEdit(
  row: PublisherDatasetDetail,
  extra: { volume_url?: string | null; volume_errors?: unknown } = {},
): Promise<{ root: HTMLElement; fetchFn: ReturnType<typeof vi.fn> }> {
  const root = document.createElement('div')
  document.body.appendChild(root)
  const fetchFn = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({
      dataset: row, data_url: null, thumbnail_url: null, legend_url: null, keywords: [], tags: [],
      volume_url: null, volume_errors: null, ...extra,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    .mockResolvedValue(new Response(JSON.stringify({ dataset: { id: EDIT_ID } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }))
  await renderDatasetEditPage(root, EDIT_ID, {
    fetchFn: fetchFn as unknown as typeof fetch,
    routerNavigate: vi.fn(),
  } as unknown as Parameters<typeof renderDatasetEditPage>[2])
  return { root, fetchFn }
}

function openVolume(root: HTMLElement): void {
  const nav = root.querySelector<HTMLElement>('.publisher-form-nav-link[data-section="ds-section-volume"]')
  if (!nav) throw new Error('volume step not offered')
  nav.click()
}

function setField(root: HTMLElement, id: string, value: string): void {
  const control = root.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#${id}`)
  if (!control) throw new Error(`no #${id}`)
  control.value = value
  control.dispatchEvent(new Event('input'))
  control.dispatchEvent(new Event('change'))
}

async function save(root: HTMLElement, fetchFn: ReturnType<typeof vi.fn>): Promise<Record<string, unknown>> {
  root.querySelector('form')?.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }))
  await until(() => fetchFn.mock.calls.some(c => c[1]?.method === 'PUT' || c[1]?.method === 'POST'), 'the save')
  const call = fetchFn.mock.calls.find(c => c[1]?.method === 'PUT' || c[1]?.method === 'POST')!
  return JSON.parse(String(call[1].body)) as Record<string, unknown>
}

function plan(root: HTMLElement): Record<string, string> {
  const out: Record<string, string> = {}
  const dts = root.querySelectorAll('.publisher-volume-plan-rows dt')
  for (const dt of Array.from(dts)) out[dt.textContent ?? ''] = dt.nextElementSibling?.textContent ?? ''
  return out
}

function readiness(root: HTMLElement): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const li of Array.from(root.querySelectorAll('.publisher-form-readiness-item'))) {
    out[li.querySelector('span:last-child')?.textContent ?? ''] = li.classList.contains('is-ready')
  }
  return out
}

describe('dataset form: the 3D volume section', () => {
  it('is not offered on a node without the volume columns', async () => {
    const row = volumeRow()
    for (const c of ['volume_ref', 'volume_codec', 'volume_layout', 'volume_color_scale'] as const) delete row[c]
    const { root, fetchFn } = await mountEdit(row)
    expect(root.querySelector('[data-section="ds-section-volume"]')).toBeNull()
    expect(root.querySelector('#dataset-volume-layout')).toBeNull()
    const body = await save(root, fetchFn)
    expect(Object.keys(body).filter(k => k.startsWith('volume_'))).toEqual([])
  })

  it('is offered on a new dataset, and adds nothing to its readiness until a volume is entered', () => {
    const root = document.createElement('div')
    document.body.appendChild(root)
    renderDatasetForm(root, { mode: 'create', fetchFn: vi.fn() as unknown as typeof fetch })
    openVolume(root)
    expect(root.querySelector('#dataset-volume-layout')).not.toBeNull()
    expect(Object.keys(readiness(root)).some(k => k.startsWith('3D volume'))).toBe(false)
  })

  it("shows the plan the layout packs: frame, slots, frames per timestep, heights, texel size", async () => {
    const { root } = await mountEdit(volumeRow())
    openVolume(root)
    const rows = plan(root)
    expect(rows.Frame).toBe('4096 × 2048')
    expect(rows.Slots).toBe('4 × 4 grid of 1008 × 496 tiles')
    expect(rows['Frames per timestep']).toBe('1')
    expect(rows.Heights).toBe('15 levels, from 0 m to 12,000 m above ground')
    // The CONUS example in VOLUMETRIC_DATA_PLAN.md: 6.5 × 7.2 km at 37°N.
    expect(rows['Texel size']).toBe('about 6.5 × 7.2 km (east–west × north–south, at 37° latitude)')
    expect(rows['Ground height']).toBe('Included')
    expect(rows.Timing).toMatch(/^30 timesteps a second; each atlas frame is held for 1 of/)
    expect(rows.Encoding).toMatch(/can encode this atlas/)
  })

  it('says one timestep a second in the singular', async () => {
    const { root } = await mountEdit(volumeRow({ playback_fps: 1 }))
    openVolume(root)
    expect(plan(root).Timing).toBe("1 timestep a second; each atlas frame is held for 30 of the video's 30 frames a second")
  })

  it('reads the plan again as the layout is typed, and names a layout it cannot read', async () => {
    const { root } = await mountEdit(volumeRow({ playback_fps: 3 }))
    openVolume(root)
    const area = root.querySelector<HTMLTextAreaElement>('#dataset-volume-layout')!
    area.value = JSON.stringify(twoFrameLayoutJson())
    area.dispatchEvent(new Event('input'))
    expect(plan(root)['Frames per timestep']).toBe('2')
    expect(plan(root).Timing).toMatch(/^3 timesteps a second; each atlas frame is held for 5 of/)
    area.value = '{"version": 2}'
    area.dispatchEvent(new Event('input'))
    expect(root.querySelector('.publisher-volume-plan-rows')).toBeNull()
    expect(root.querySelector('#dataset-volume-layout-status')?.textContent).toMatch(/not a volume layout/)
  })

  it('names a missing surface tile, a scale not from zero and a mixing ratio', async () => {
    const { surfaceTile: _, ...noGround } = volumeLayoutJson()
    const { root } = await mountEdit(volumeRow({
      volume_layout: JSON.stringify(noGround),
      volume_color_scale: JSON.stringify({ ...VOLUME_SCALE, vmin: 5 }),
    }))
    openVolume(root)
    expect(root.querySelector('#dataset-volume-layout-status')?.textContent).toMatch(/No ground height/)
    expect(plan(root)['Ground height']).toMatch(/No ground height/)
    expect(root.querySelector('#dataset-volume-color-scale-status')?.textContent).toMatch(/must start at 0/)
    setField(root, 'dataset-volume-color-scale', JSON.stringify({ ...VOLUME_SCALE, units: 'ug kg-1' }))
    expect(root.querySelector('#dataset-volume-color-scale-status')?.textContent).toMatch(/not per mass of air/)
    const items = readiness(root)
    expect(items['3D volume layout']).toBe(false)
    expect(items['3D volume colour scale']).toBe(false)
  })

  it('names what the dataset must change to carry the volume', async () => {
    const { root } = await mountEdit(volumeRow({ bbox_n: 50 }))
    openVolume(root)
    expect(root.querySelector('.publisher-volume-fit')?.textContent)
      .toMatch(/must be the box the atlas was packed for: 21° N to 53° N, 134° W to 60° W/)
    expect(readiness(root)['3D volume fits the dataset']).toBe(false)
  })

  it('refuses an atlas ref that is neither r2: nor a url: playlist, and a codec viewers cannot decode', async () => {
    const { root } = await mountEdit(volumeRow())
    openVolume(root)
    setField(root, 'dataset-volume-ref', 'url:https://example.org/atlas.mp4')
    expect(root.querySelector('#dataset-volume-ref-status')?.textContent).toMatch(/ending \.m3u8/)
    setField(root, 'dataset-volume-ref', `url:${VOLUME_ATLAS_URL}`)
    setField(root, 'dataset-volume-codec', 'vp09.00.10.08')
    expect(root.querySelector('#dataset-volume-codec-status')?.textContent).toMatch(/H\.264/)
    expect(readiness(root)['3D volume atlas and codec']).toBe(false)
  })

  it("shows the node's check as saved, and the atlas link viewers load", async () => {
    const { root } = await mountEdit(volumeRow(), {
      volume_url: VOLUME_ATLAS_URL,
      volume_errors: [{ field: 'volume_ref', code: 'volume_duration', message: 'The 2D companion has 26 timesteps.' }],
    })
    openVolume(root)
    const link = root.querySelector<HTMLAnchorElement>('.publisher-volume-atlas-link')
    expect(link?.href).toBe(VOLUME_ATLAS_URL)
    expect(link?.rel).toBe('noopener noreferrer')
    expect(root.querySelector('.publisher-volume-check-list')?.textContent).toBe('The 2D companion has 26 timesteps.')
    const items = readiness(root)
    expect(items['3D volume layout']).toBe(true)
    expect(items['3D volume colour scale']).toBe(true)
    expect(items['3D volume atlas and codec']).toBe(true)
    expect(items['3D volume fits the dataset']).toBe(true)
    expect(items["3D volume passes the node's check"]).toBe(false)
  })

  it("counts the node's check only while the volume is as saved", async () => {
    const { root } = await mountEdit(volumeRow(), { volume_url: VOLUME_ATLAS_URL, volume_errors: [] })
    openVolume(root)
    expect(root.querySelector('.publisher-volume-check')?.textContent).toMatch(/would publish/)
    expect(readiness(root)["3D volume passes the node's check"]).toBe(true)
    setField(root, 'dataset-volume-codec', 'avc1.64002a')
    expect(readiness(root)["3D volume passes the node's check"]).toBe(false)
    expect(root.querySelector('.publisher-volume-check')?.textContent).toMatch(/changed the volume since it was saved/)
    // The link was the saved atlas's; it goes once the ref is edited.
    setField(root, 'dataset-volume-ref', 'url:https://example.org/other/master.m3u8')
    expect(root.querySelector('.publisher-volume-atlas-link')).toBeNull()
  })

  it('sends no volume field back on a save that left the volume alone', async () => {
    const { root, fetchFn } = await mountEdit(volumeRow())
    const body = await save(root, fetchFn)
    expect(body.title).toBe('Smoke')
    expect(Object.keys(body).filter(k => k.startsWith('volume_'))).toEqual([])
  })

  it('does not send a layout that differs only in line endings or whitespace', async () => {
    const stored = JSON.stringify(volumeLayoutJson(), null, 2).replace(/\n/g, '\r\n')
    const { root, fetchFn } = await mountEdit(volumeRow({ volume_layout: stored }))
    openVolume(root)
    setField(root, 'dataset-volume-layout', JSON.stringify(volumeLayoutJson()))
    const body = await save(root, fetchFn)
    expect(body).not.toHaveProperty('volume_layout')
  })

  it('sends only the fields that changed, and null for one cleared', async () => {
    const { root, fetchFn } = await mountEdit(volumeRow())
    openVolume(root)
    const layout = JSON.stringify(volumeLayoutJson({ defaultExaggeration: 10 }))
    setField(root, 'dataset-volume-layout', `  ${layout}\n`)
    setField(root, 'dataset-volume-codec', '')
    const body = await save(root, fetchFn)
    expect(body.volume_layout).toBe(layout)
    expect(body).toHaveProperty('volume_codec', null)
    expect(body).not.toHaveProperty('volume_ref')
    expect(body).not.toHaveProperty('volume_color_scale')
  })

  it('sends a volume entered on a new dataset', async () => {
    const root = document.createElement('div')
    document.body.appendChild(root)
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ dataset: { id: 'ds1' } }), { status: 200 }))
    renderDatasetForm(root, {
      mode: 'create',
      fetchFn: fetchFn as unknown as typeof fetch,
      routerNavigate: vi.fn(),
    })
    setField(root, 'dataset-title', 'Smoke')
    openVolume(root)
    const layout = JSON.stringify(volumeLayoutJson())
    setField(root, 'dataset-volume-layout', layout)
    expect(readiness(root)['3D volume layout']).toBe(true)
    expect(readiness(root)["3D volume passes the node's check"]).toBe(false)
    const body = await save(root, fetchFn)
    expect(body.volume_layout).toBe(layout)
    expect(body).not.toHaveProperty('volume_ref')
  })

  it("opens the section on a save the API refuses for the volume, with the error beside its field", async () => {
    const { root, fetchFn } = await mountEdit(volumeRow())
    fetchFn.mockReset()
    fetchFn.mockResolvedValue(new Response(JSON.stringify({
      errors: [{ field: 'volume_layout.surfaceTile', code: 'required', message: 'A volume needs a surface tile.' }],
    }), { status: 400, headers: { 'Content-Type': 'application/json' } }))
    root.querySelector('form')?.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }))
    await until(() => root.querySelector('#dataset-volume-layout-err') !== null, 'the refusal painted')
    const card = root.querySelector<HTMLElement>('#ds-section-volume')!
    expect(card.style.display).not.toBe('none')
    expect(root.querySelector('#dataset-volume-layout')?.getAttribute('aria-invalid')).toBe('true')
    expect(root.querySelector('#dataset-volume-layout')?.getAttribute('aria-describedby'))
      .toContain('dataset-volume-layout-err')
    expect(root.querySelector('#dataset-volume-layout-err')?.textContent).toBe('A volume needs a surface tile.')
  })
})

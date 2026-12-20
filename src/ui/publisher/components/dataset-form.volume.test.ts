// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderDatasetForm } from './dataset-form'
import {
  markVolumeCompanionSaved,
  markVolumeCompanionUploaded,
  markVolumeSaved,
  suggestedPlaybackRates,
  volumeCheckStale,
  volumeStateFromRow,
  type VolumeCompanion,
} from './volume-section'
import { renderDatasetEditPage } from '../pages/dataset-edit'
import { renderAssetUploader } from './asset-uploader'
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

// The real uploader, watched: the thumbnail test reads what the form
// hands its globe-thumbnail generator.
vi.mock('./asset-uploader', async (importOriginal) => {
  const real = await importOriginal<typeof import('./asset-uploader')>()
  return { ...real, renderAssetUploader: vi.fn(real.renderAssetUploader) }
})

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
  extra: { data_url?: string | null; volume_url?: string | null; volume_errors?: unknown; volume_warnings?: unknown } = {},
): Promise<{ root: HTMLElement; fetchFn: ReturnType<typeof vi.fn> }> {
  const root = document.createElement('div')
  document.body.appendChild(root)
  const fetchFn = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({
      dataset: row, data_url: null, thumbnail_url: null, legend_url: null, keywords: [], tags: [],
      volume_url: null, volume_errors: null, volume_warnings: null, ...extra,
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
  // As a browser fires them: both bubble.
  control.dispatchEvent(new Event('input', { bubbles: true }))
  control.dispatchEvent(new Event('change', { bubbles: true }))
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
    expect(rows['Atlas frame size']).toBe('4096 × 2048 pixels')
    expect(rows['Tile grid']).toBe('4 × 4 tiles, each 1008 × 496 pixels')
    expect(rows['Frames per timestep']).toBe('1')
    expect(rows.Heights).toBe('15 levels, from 0 m to 12,000 m above ground')
    // The CONUS example in VOLUMETRIC_DATA_PLAN.md: 6.5 × 7.2 km at 37°N.
    expect(rows['Grid spacing on the ground']).toBe('about 6.5 × 7.2 km (east–west × north–south, at 37° N)')
    expect(rows['Ground height']).toBe('Included')
    expect(rows.Timing).toMatch(/^30 timesteps a second; each atlas frame is held for 1 of/)
    expect(rows.Encoding).toMatch(/can encode an atlas this size/)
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
    expect(root.querySelector('#dataset-volume-layout-status')?.textContent)
      .toMatch(/can't be read\. It must be a version 1 layout with a 4096 × 2048 or 8192 × 4096 frame/)
    area.value = '{"version": 1,'
    area.dispatchEvent(new Event('input'))
    expect(root.querySelector('#dataset-volume-layout-status')?.textContent).toMatch(/not valid JSON/)
  })

  it('names a layout block the node would drop, as a save would refuse it', async () => {
    const { root } = await mountEdit(volumeRow())
    openVolume(root)
    setField(root, 'dataset-volume-layout', JSON.stringify(volumeLayoutJson({ pressure: { nonsense: true } })))
    expect(root.querySelector('#dataset-volume-layout-status')?.textContent).toMatch(/layout's pressure block can't be read/)
    expect(readiness(root)['3D volume layout']).toBe(false)
  })

  it('names a missing surface tile, a scale not from zero, a mixing ratio and missing units', async () => {
    const { surfaceTile: _, ...noGround } = volumeLayoutJson()
    const { root } = await mountEdit(volumeRow({
      volume_layout: JSON.stringify(noGround),
      volume_color_scale: JSON.stringify({ ...VOLUME_SCALE, vmin: 5 }),
    }))
    openVolume(root)
    expect(root.querySelector('#dataset-volume-layout-status')?.textContent).toMatch(/no ground height \(surfaceTile\)/)
    // Named in full once, beside the layout; the plan says it in a word.
    expect(plan(root)['Ground height']).toBe('Not included')
    expect(root.querySelector('#dataset-volume-color-scale-status')?.textContent)
      .toMatch(/must start at 0 and rise; this one runs from 5 to /)
    setField(root, 'dataset-volume-color-scale', JSON.stringify({ ...VOLUME_SCALE, units: 'ug kg-1' }))
    expect(root.querySelector('#dataset-volume-color-scale-status')?.textContent)
      .toMatch(/units \(ug kg-1\) are per mass or per amount of air/)
    setField(root, 'dataset-volume-color-scale', JSON.stringify({ ...VOLUME_SCALE, units: undefined }))
    expect(root.querySelector('#dataset-volume-color-scale-status')?.textContent)
      .toMatch(/The scale has no units, .* or the node won't publish it\./)
    const items = readiness(root)
    expect(items['3D volume layout']).toBe(false)
    expect(items['3D volume colour scale']).toBe(false)
  })

  it('asks a palette volume for no units', async () => {
    const { root } = await mountEdit(volumeRow({
      volume_layout: JSON.stringify(volumeLayoutJson({ extinction: 'palette' })),
      volume_color_scale: JSON.stringify({ ...VOLUME_SCALE, units: undefined }),
    }))
    openVolume(root)
    expect(root.querySelector('#dataset-volume-color-scale-status')?.textContent).not.toMatch(/no units/)
    expect(readiness(root)['3D volume colour scale']).toBe(true)
  })

  it('names what the dataset must change to carry the volume', async () => {
    const { root } = await mountEdit(volumeRow({ bbox_n: 50 }))
    openVolume(root)
    // Signed and in full, as the box fields take them.
    expect(root.querySelector('.publisher-volume-fit')?.textContent)
      .toMatch(/exactly the box the atlas was packed for: North 53, South 21, West -134, East -60\./)
    expect(readiness(root)['3D volume fits the dataset']).toBe(false)
  })

  it('names a timing the layout cannot keep, with rates that would', async () => {
    const { root } = await mountEdit(volumeRow({ playback_fps: 4 }))
    openVolume(root)
    expect(plan(root).Timing).toBe('Not a whole number: 30 ÷ (4 × 1)')
    expect(root.querySelector('.publisher-volume-fit')?.textContent)
      .toMatch(/With a playback rate of 4 .* Try a playback rate of 10, 6, 5, or 3\./)
  })

  it('refuses an atlas ref the node would not store, and a codec viewers cannot decode', async () => {
    const { root } = await mountEdit(volumeRow())
    openVolume(root)
    const status = () => root.querySelector('#dataset-volume-ref-status')?.textContent
    setField(root, 'dataset-volume-ref', 'url:https://example.org/atlas.mp4')
    expect(status()).toMatch(/ending \.m3u8/)
    // The r2: key rules and the user-name rule are the server's own.
    setField(root, 'dataset-volume-ref', 'r2:videos/x/atlas.mp4')
    expect(status()).toMatch(/ending \.m3u8/)
    setField(root, 'dataset-volume-ref', 'r2:videos/../x/master.m3u8')
    expect(status()).toMatch(/ending \.m3u8/)
    setField(root, 'dataset-volume-ref', 'url:https://u:p@example.org/a/master.m3u8')
    expect(status()).toMatch(/no user name or password/)
    setField(root, 'dataset-volume-ref', 'r2:videos/x/master.m3u8')
    expect(status()).toBe('')
    setField(root, 'dataset-volume-ref', `url:${VOLUME_ATLAS_URL}`)
    setField(root, 'dataset-volume-codec', 'vp09.00.10.08')
    expect(root.querySelector('#dataset-volume-codec-status')?.textContent).toMatch(/H\.264/)
    expect(readiness(root)['3D volume atlas and codec']).toBe(false)
  })

  it("shows the node's check as saved, in the form's words where it has them, and the atlas link viewers load", async () => {
    const { root } = await mountEdit(volumeRow(), {
      volume_url: VOLUME_ATLAS_URL,
      volume_errors: [
        { field: 'volume_ref', code: 'unconfigured', message: 'volume_ref has no public link.' },
        { field: 'bounding_box', code: 'volume_box', message: 'bounding_box must be the box.' },
        { field: 'volume_color_scale.units', code: 'required', message: 'volume_color_scale: needs units.' },
      ],
      volume_warnings: [],
    })
    openVolume(root)
    const link = root.querySelector<HTMLAnchorElement>('.publisher-volume-atlas-link')
    expect(link?.href).toBe(VOLUME_ATLAS_URL)
    expect(link?.rel).toBe('noopener noreferrer')
    expect(link?.closest<HTMLElement>('.publisher-volume-atlas')?.hidden).toBe(false)
    expect(link?.parentElement?.textContent).toMatch(/\(opens in a new tab\)$/)
    const listed = Array.from(root.querySelectorAll('.publisher-volume-check-list li'))
    expect(listed[0].textContent).toMatch(/This node has no public link for atlases/)
    expect(listed[0].getAttribute('lang')).toBeNull()
    // No words of its own for this one: the node's, marked English.
    expect(listed[1].textContent).toBe('bounding_box must be the box.')
    expect(listed[1].getAttribute('lang')).toBe('en')
    expect(listed[2].textContent).toMatch(/^The scale has no units, /)
    expect(listed[2].getAttribute('lang')).toBeNull()
    const items = readiness(root)
    expect(items['3D volume layout']).toBe(true)
    expect(items['3D volume colour scale']).toBe(true)
    expect(items['3D volume atlas and codec']).toBe(true)
    expect(items['3D volume fits the dataset']).toBe(true)
    expect(items["3D volume passes the node's check"]).toBe(false)
  })

  it('lists what a publish would let through apart, without holding the node check back', async () => {
    const { root } = await mountEdit(volumeRow(), {
      volume_url: VOLUME_ATLAS_URL,
      volume_errors: [],
      volume_warnings: [{ field: 'volume_ref', code: 'volume_duration', message: "The dataset's 2D video has 26 timesteps." }],
    })
    openVolume(root)
    const check = root.querySelector('.publisher-volume-check')!
    expect(check.textContent).toMatch(/passes the node's checks and would publish/)
    expect(check.textContent).toMatch(/Publishing would go ahead, but the atlas this node encoded no longer matches:/)
    const warning = check.querySelector('.publisher-volume-warning')
    expect(warning?.textContent).toBe("The dataset's 2D video has 26 timesteps.")
    expect(warning?.getAttribute('lang')).toBe('en')
    expect(readiness(root)["3D volume passes the node's check"]).toBe(true)
  })

  it("counts the node's check only while the volume and what it reads are as saved", async () => {
    const { root } = await mountEdit(volumeRow(), { volume_url: VOLUME_ATLAS_URL, volume_errors: [], volume_warnings: [] })
    openVolume(root)
    expect(root.querySelector('.publisher-volume-check')?.textContent).toMatch(/would publish/)
    expect(readiness(root)["3D volume passes the node's check"]).toBe(true)
    // The rest of the form counts too: the node read the playback rate.
    setField(root, 'dataset-playback-fps', '5')
    expect(readiness(root)["3D volume passes the node's check"]).toBe(false)
    expect(plan(root).Timing).toMatch(/^5 timesteps a second/)
    setField(root, 'dataset-playback-fps', '')
    expect(readiness(root)["3D volume passes the node's check"]).toBe(true)
    // And the 2D video's ref, whose frame count the duration warning reads.
    setField(root, 'dataset-data-ref', 'r2:videos/Y/master.m3u8')
    expect(readiness(root)["3D volume passes the node's check"]).toBe(false)
    expect(root.querySelector('.publisher-volume-check')?.textContent).toMatch(/You have changed the volume/)
    setField(root, 'dataset-data-ref', 'r2:videos/X/master.m3u8')
    expect(readiness(root)["3D volume passes the node's check"]).toBe(true)
    setField(root, 'dataset-volume-codec', 'avc1.64002a')
    expect(readiness(root)["3D volume passes the node's check"]).toBe(false)
    expect(root.querySelector('.publisher-volume-check')?.textContent).toMatch(/You have changed the volume/)
    // The link was the saved atlas's; it hides once the ref is edited.
    setField(root, 'dataset-volume-ref', 'url:https://example.org/other/master.m3u8')
    expect(root.querySelector<HTMLElement>('.publisher-volume-atlas')?.hidden).toBe(true)
  })

  it('keeps the same atlas link while the other fields are typed in', async () => {
    const { root } = await mountEdit(volumeRow(), { volume_url: VOLUME_ATLAS_URL, volume_errors: [], volume_warnings: [] })
    openVolume(root)
    const before = root.querySelector('.publisher-volume-atlas-link')
    setField(root, 'dataset-volume-codec', 'avc1.64002a')
    setField(root, 'dataset-volume-layout', JSON.stringify(volumeLayoutJson({ defaultExaggeration: 10 })))
    expect(root.querySelector('.publisher-volume-atlas-link')).toBe(before)
  })

  it('shows no link with a user name or password in it', async () => {
    const { root } = await mountEdit(volumeRow({ volume_ref: 'url:https://a.example@b.example/x/master.m3u8' }), {
      volume_url: 'https://a.example@b.example/x/master.m3u8', volume_errors: [], volume_warnings: [],
    })
    openVolume(root)
    expect(root.querySelector<HTMLElement>('.publisher-volume-atlas')?.hidden).toBe(true)
  })

  it('says the node checks the volume on save, until it has', async () => {
    const { root } = await mountEdit(volumeRow())
    openVolume(root)
    expect(root.querySelector('.publisher-volume-check')?.textContent)
      .toMatch(/The node checks the volume when you save the dataset\./)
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
    // In the form's own words, which it has for this one.
    expect(root.querySelector('#dataset-volume-layout-err')?.textContent).toMatch(/no ground height \(surfaceTile\)/)
    expect(root.querySelector('#dataset-volume-layout-err')?.getAttribute('role')).toBe('alert')
    // Once the field no longer holds what the save sent, the refusal
    // and the invalid mark go, from what a screen reader reads out too.
    const sent = root.querySelector<HTMLTextAreaElement>('#dataset-volume-layout')!.value
    setField(root, 'dataset-volume-layout', JSON.stringify(volumeLayoutJson({ defaultExaggeration: 10 })))
    expect(root.querySelector<HTMLElement>('#dataset-volume-layout-err')?.hidden).toBe(true)
    expect(root.querySelector('#dataset-volume-layout')?.hasAttribute('aria-invalid')).toBe(false)
    expect(root.querySelector('#dataset-volume-layout')?.getAttribute('aria-describedby'))
      .toBe('dataset-volume-layout-help dataset-volume-layout-status')
    // Back to what the save sent, and the refusal is back with it.
    setField(root, 'dataset-volume-layout', sent)
    expect(root.querySelector<HTMLElement>('#dataset-volume-layout-err')?.hidden).toBe(false)
    expect(root.querySelector('#dataset-volume-layout')?.getAttribute('aria-describedby'))
      .toContain('dataset-volume-layout-err')
  })
})

describe('the publisher thumbnail of a dataset with a 3D volume', () => {
  it('is generated from the 2D companion, never the atlas', async () => {
    // docs/VOLUMETRIC_DATA_PLAN.md Part 7: a thumbnail is a 2D globe,
    // so it shows the companion, in the companion's palette over the
    // row's box. The row's `data_ref` resolves to the companion's
    // stream; the atlas has its own URL, which the generator must not
    // be handed even though the edit page holds it.
    const companionStream = 'https://assets.example.org/videos/X/master.m3u8'
    vi.mocked(renderAssetUploader).mockClear()
    const { root } = await mountEdit(volumeRow(), { data_url: companionStream, volume_url: VOLUME_ATLAS_URL })
    root.querySelector<HTMLElement>('.publisher-form-nav-link[data-section="ds-section-media"]')?.click()
    const thumbnailUploader = () =>
      vi.mocked(renderAssetUploader).mock.calls.map(c => c[0]).find(o => o.kind === 'thumbnail')
    await until(() => thumbnailUploader() !== undefined, 'the thumbnail uploader to mount')
    const options = thumbnailUploader()!
    expect(options.dataAssetUrl).toBe(companionStream)
    expect(options.dataAssetUrl).not.toBe(VOLUME_ATLAS_URL)
    expect(options.dataAssetOverlay?.colorScale?.units).toBe('kg m-2')
    expect(options.dataAssetOverlay?.boundingBox).toEqual(VOLUME_BOX)
  })
})

describe('volume-section helpers', () => {
  const companion: VolumeCompanion = {
    format: 'video/mp4', dataEncoded: true, colorScale: COMPANION_SCALE,
    bbox: { n: '53', s: '21', w: '-134', e: '-60' }, playbackFps: '', celestialBody: '',
    dataRef: 'r2:videos/X/master.m3u8',
  }

  it('drops the node check and the link once a save sends what they read', () => {
    const v = volumeStateFromRow(volumeRow(), { url: VOLUME_ATLAS_URL, errors: [], warnings: [] })
    markVolumeCompanionSaved(v, companion)
    markVolumeSaved(v, { title: 'Smoke' }, companion)
    expect(v.serverErrors).toEqual([])
    markVolumeSaved(v, { volume_ref: 'url:https://example.org/b/master.m3u8' }, companion)
    expect(v.serverErrors).toBeNull()
    expect(v.serverWarnings).toBeNull()
    expect(v.atlasUrl).toBeNull()
    expect(v.saved.ref).toBe('url:https://example.org/b/master.m3u8')
  })

  it('drops the node check when a save changes what else it read', () => {
    const v = volumeStateFromRow(volumeRow(), { url: VOLUME_ATLAS_URL, errors: [], warnings: [] })
    markVolumeCompanionSaved(v, companion)
    markVolumeSaved(v, {}, companion)
    expect(v.serverErrors).toEqual([])
    markVolumeSaved(v, { playback_fps: 5 }, { ...companion, playbackFps: '5' })
    expect(v.serverErrors).toBeNull()
    expect(v.atlasUrl).toBe(VOLUME_ATLAS_URL)
  })

  it('drops the node check when an upload changes the 2D video outside a save', () => {
    const v = volumeStateFromRow(volumeRow(), {
      url: VOLUME_ATLAS_URL,
      errors: [],
      warnings: [{ field: 'volume_ref', code: 'volume_duration', message: 'No longer lines up.' }],
    })
    markVolumeCompanionSaved(v, companion)
    expect(volumeCheckStale(v, { ...companion, dataRef: 'r2:videos/Y/master.m3u8' })).toBe(true)
    markVolumeCompanionUploaded(v)
    expect(v.serverErrors).toBeNull()
    expect(v.serverWarnings).toBeNull()
    // The atlas did not move.
    expect(v.atlasUrl).toBe(VOLUME_ATLAS_URL)
  })

  it('suggests whole playback rates where the layout has any, else the first few', () => {
    expect(suggestedPlaybackRates(1)).toEqual([10, 6, 5, 3])
    expect(suggestedPlaybackRates(2)).toEqual([5, 3, 1])
    expect(suggestedPlaybackRates(3)).toEqual([10, 5, 2, 1])
    expect(suggestedPlaybackRates(4)).toEqual([7.5, 3.75, 2.5, 1.5])
  })
})

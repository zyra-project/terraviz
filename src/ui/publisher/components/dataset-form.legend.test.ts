// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { beforeEach, expect, it, vi } from 'vitest'
import { renderDatasetEditPage } from '../pages/dataset-edit'
import { t } from '../../../i18n'
import { until } from '../../../test-utils'
import { primeFeatures } from '../test-helpers'

type Uploader = typeof import('./asset-uploader')
let uploaded: Parameters<Uploader['renderAssetUploader']>[0]['onUploaded']
vi.mock('./asset-uploader', async importOriginal => {
  const actual = await importOriginal<Uploader>()
  return {
    ...actual,
    renderAssetUploader: (options: Parameters<Uploader['renderAssetUploader']>[0]) => {
      if (options.kind === 'legend') uploaded = options.onUploaded
      return actual.renderAssetUploader(options)
    },
  }
})

beforeEach(() => {
  primeFeatures()
  document.body.innerHTML = ''
})

const ID = '01EDIT0000000000000000000'

async function mount(row: Record<string, unknown>) {
  const dataset = {
    id: ID, slug: 'edit-me', title: 'Existing dataset', format: 'image/png', visibility: 'private',
    created_at: '2026-04-01T00:00:00Z', updated_at: '2026-04-02T00:00:00Z', published_at: null, retracted_at: null,
    publisher_id: 'PUB001', data_ref: 'url:https://x.example/a.png', license_spdx: 'CC0-1.0',
    legend_ref: 'https://x.example/old.png', ...row,
  }
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  const fetchFn = vi.fn().mockResolvedValueOnce(json({ dataset, keywords: [], tags: [] })).mockImplementation(async () => json({ dataset: { id: ID } }))
  const root = document.createElement('div')
  document.body.appendChild(root)
  await renderDatasetEditPage(root, ID, { fetchFn, navigate: vi.fn() } as unknown as Parameters<typeof renderDatasetEditPage>[2])
  const box = (): HTMLTextAreaElement => root.querySelector('#dataset-legend-description')!
  const type = (selector: string, value: string): void => {
    const field = root.querySelector<HTMLInputElement>(selector)!
    field.value = value
    field.dispatchEvent(new Event('change', { bubbles: true }))
  }
  const save = async (): Promise<Record<string, unknown>> => {
    root.querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    const sent = () => fetchFn.mock.calls.find(call => (call[1] as RequestInit | undefined)?.body)
    await until(() => sent() !== undefined, 'the save')
    return JSON.parse((sent()![1] as RequestInit).body as string)
  }
  return { root, box, type, save, note: () => root.querySelector('#dataset-legend-description-check')!.textContent }
}

it('shows the saved words, with help a screen reader is pointed to', async () => {
  const { root, box } = await mount({ legend_description: 'Red: 5.' })
  expect(box().value).toBe('Red: 5.')
  const [help, note] = box().getAttribute('aria-describedby')!.split(' ')
  expect(root.querySelector(`#${help}`)!.textContent).toBe(t('publisher.datasetForm.help.legendDescription'))
  expect(note).toBe('dataset-legend-description-check')
})

it('asks for the words to be checked when the picture changes, until they change too', async () => {
  const { type, note } = await mount({ legend_description: 'Red: 5.' })
  expect(note()).toBe('')
  type('#dataset-legend-ref', 'https://x.example/new.png')
  expect(note()).toBe(t('publisher.datasetForm.legendDescription.check'))
  type('#dataset-legend-description', 'Blue: 6.')
  expect(note()).toBe('')
})

it('sends the words, and clears them when the box is emptied', async () => {
  const first = await mount({ legend_description: null })
  first.type('#dataset-legend-description', ' Red: 5. ')
  expect((await first.save()).legend_description).toBe('Red: 5.')
  const second = await mount({ legend_description: 'Red: 5.' })
  second.type('#dataset-legend-description', '')
  expect((await second.save()).legend_description).toBeNull()
})

it('hides the box on a node whose database cannot store the words yet', async () => {
  const { box } = await mount({})
  expect(box()).toBeNull()
})

it('asks again when a first picture, just uploaded, is replaced by another', async () => {
  const { note } = await mount({ legend_ref: null, legend_description: 'Red: 5.' })
  uploaded({ mode: 'aux', kind: 'legend', ref: 'r2:x.png' })
  expect(note()).toBe('')
  uploaded({ mode: 'aux', kind: 'legend', ref: 'r2:y.png' })
  expect(note()).toBe(t('publisher.datasetForm.legendDescription.check'))
})

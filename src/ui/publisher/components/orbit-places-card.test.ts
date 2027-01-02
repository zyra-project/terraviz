// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, expect, it, vi } from 'vitest'
import { buildOrbitPlacesCard, orbitPlacesFromResponse } from './orbit-places-card'
import { until } from '../../../test-utils'
import type { OrbitPlace } from '../../../types/orbit-places'

const PLACE: OrbitPlace = {
  id: 'P1', name: 'Meteora', kind: 'key', origin: null, keyHint: 'wxyz', dailyLimit: 3000, enabled: true, today: { neurons: 90, questions: 2 },
}
const KEY = 'tvo_secret'

function setup(places: OrbitPlace[], answer: (url: string, method: string, body: unknown) => { status: number; body: unknown }) {
  const sent: Array<{ url: string; method: string; body: unknown }> = []
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined }
    sent.push(call)
    const res = answer(call.url, call.method, call.body)
    return new Response(JSON.stringify(res.body), { status: res.status, headers: { 'Content-Type': 'application/json' } })
  }) as unknown as typeof fetch
  const confirm = vi.fn(() => true)
  const card = buildOrbitPlacesCard({ places, fetchFn, confirm })
  document.body.replaceChildren(card)
  const button = (text: string) => [...card.querySelectorAll('button')].find(b => b.textContent === text)!
  const status = () => card.querySelector('[role="status"]')!.textContent
  const input = (key: string) => card.querySelector<HTMLInputElement>(`input[id$="-new-${key}"]`)!
  return { card, sent, confirm, button, status, input }
}

describe('buildOrbitPlacesCard', () => {
  it('shows each place with what it used, and the total of those that are on', () => {
    const { card } = setup([PLACE, { ...PLACE, id: 'P2', name: 'Off', enabled: false }], () => ({ status: 200, body: {} }))
    expect(card.querySelectorAll('li')).toHaveLength(2)
    expect(card.textContent).toContain('2 questions, 90 of 3,000 neurons')
    expect(card.textContent).toContain('wxyz')
    expect(card.textContent).toContain('up to 3,000 neurons')
  })

  it('adds a place with a key, shows the key, and drops it from the page when told to', async () => {
    const { card, sent, button, input } = setup([], () => ({ status: 201, body: { place: PLACE, key: KEY } }))
    input('name').value = 'Meteora'
    card.querySelector<HTMLInputElement>('input[value="key"]')!.click()
    button('Add place').click()
    await until(() => card.querySelector('li') !== null, 'the new row')
    expect(sent[0]).toMatchObject({ method: 'POST', body: { name: 'Meteora', kind: 'key', dailyLimit: 2000 } })
    expect(sent[0].body).not.toHaveProperty('origin')
    const field = card.querySelector<HTMLInputElement>('input[readonly]')!
    expect(field.value).toBe(KEY)
    expect(document.activeElement).toBe(field)
    button('I saved it').click()
    expect(card.querySelector('input[readonly]')).toBeNull()
  })

  it('marks a bad address and sends nothing', () => {
    const { sent, button, input } = setup([], () => ({ status: 500, body: {} }))
    input('name').value = 'A site'
    input('origin').value = 'https://*.example.org'
    button('Add place').click()
    expect(input('origin').getAttribute('aria-invalid')).toBe('true')
    expect(document.activeElement).toBe(input('origin'))
    expect(sent).toHaveLength(0)
  })

  it('puts a refusal from the node on its field', async () => {
    const { status, button, input } = setup([], () => ({ status: 400, body: { errors: [{ field: 'name', code: 'taken', message: 'x' }] } }))
    input('name').value = 'Meteora'
    input('origin').value = 'https://www.example.org'
    button('Add place').click()
    await until(() => status() !== '', 'the refusal')
    expect(input('name').getAttribute('aria-invalid')).toBe('true')
  })

  it('saves a limit and the switch for one place', async () => {
    const { card, sent, status, button } = setup([PLACE], (_u, _m, body) => ({ status: 200, body: { place: { ...PLACE, ...(body as object) } } }))
    card.querySelector<HTMLInputElement>('li input[type="number"]')!.value = '1500'
    card.querySelector<HTMLInputElement>('li input[type="checkbox"]')!.checked = false
    button('Save').click()
    await until(() => status() !== '', 'the save')
    expect(sent[0]).toMatchObject({ url: '/api/v1/publish/orbit-places/P1', method: 'PUT', body: { dailyLimit: 1500, enabled: false } })
    expect(card.textContent).toContain('90 of 1,500')
  })

  it('asks before replacing a key or removing a place', async () => {
    const { card, sent, confirm, button } = setup([PLACE], (_u, method) =>
      method === 'DELETE' ? { status: 200, body: { deleted: true } } : { status: 200, body: { place: { ...PLACE, keyHint: 'abcd' }, key: KEY } },
    )
    confirm.mockReturnValueOnce(false)
    button('New key').click()
    expect(sent).toHaveLength(0)
    button('New key').click()
    await until(() => card.querySelector('input[readonly]') !== null, 'the key')
    expect(card.textContent).toContain('abcd')
    button('Remove').click()
    await until(() => card.querySelector('li') === null, 'the row to go')
    expect(card.textContent).toContain('No places yet')
  })

  it('takes a place another admin already removed off the list', async () => {
    const { card, button } = setup([PLACE], () => ({ status: 404, body: { error: 'not_found' } }))
    button('Remove').click()
    await until(() => card.querySelector('li') === null, 'the row to go')
    expect(card.textContent).toContain('No places yet')
  })

  it('keeps a key nobody has saved when another is made', async () => {
    let n = 0
    const { card } = setup([PLACE, { ...PLACE, id: 'P2', name: 'Helix' }], () => ({ status: 200, body: { place: PLACE, key: `tvo_${++n}` } }))
    const keys = () => [...card.querySelectorAll<HTMLInputElement>('input[readonly]')].map(i => i.value)
    for (const b of [...card.querySelectorAll('button')].filter(b => b.textContent === 'New key')) {
      const before = keys().length
      b.click()
      await until(() => keys().length > before, 'the key')
    }
    expect(keys()).toEqual(['tvo_1', 'tvo_2'])
  })

  it('marks a bad limit in its own row until it is changed', () => {
    const { card, sent, button } = setup([PLACE], () => ({ status: 500, body: {} }))
    const limit = card.querySelector<HTMLInputElement>('li input[type="number"]')!
    limit.value = '5'
    button('Save').click()
    expect(limit.getAttribute('aria-invalid')).toBe('true')
    expect(card.querySelector(`#${limit.getAttribute('aria-describedby')}`)!.textContent).toContain('1,000')
    limit.dispatchEvent(new Event('input'))
    expect(limit.hasAttribute('aria-invalid')).toBe(false)
    expect(sent).toHaveLength(0)
  })

  it('reads anything but a list as no card', () => {
    expect(orbitPlacesFromResponse({ places: [PLACE] })).toEqual([PLACE])
    for (const body of [null, {}, { places: 'x' }, { error: 'x' }]) expect(orbitPlacesFromResponse(body)).toBeNull()
  })
})

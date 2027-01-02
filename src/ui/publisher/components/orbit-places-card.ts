// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * "Places that can use Orbit" on /publish/node-profile: the sites,
 * servers and in-world scripts an admin lets ask this node's Orbit
 * (`docs/ORBIT_EVERYWHERE_PLAN.md`, `src/types/orbit-places.ts`).
 *
 * Each place has a daily limit and a switch, saved on its own row, and
 * shows what it has used today. A place with a key gets it in a box that
 * stays until the admin says they have saved it: the node keeps only a
 * hash, so closing the page early means making another. The box is the
 * card's and outside what a repaint replaces, so saving another row
 * cannot take it away.
 *
 * A place's name and address are fixed once it is added. To change one,
 * remove the place and add it again; the row is kept to what an admin
 * comes back for.
 *
 * Admins only. The API refuses everyone else, and the page then builds
 * no card.
 */

import { plural, t, type MessageKey } from '../../../i18n'
import { formatNumber } from '../../../i18n/format'
import { isolate } from '../../../i18n/rtl'
import {
  ORBIT_ASK_HOLD,
  ORBIT_LIMIT_DEFAULT,
  ORBIT_LIMIT_MAX,
  ORBIT_LIMIT_MIN,
  ORBIT_NEURONS_PER_QUESTION,
  ORBIT_PLACE_KINDS,
  ORBIT_PLACE_NAME_MAX_LEN,
  validateOrbitPlaceInput,
  type OrbitPlace,
  type OrbitPlaceFieldError,
  type OrbitPlaceKind,
} from '../../../types/orbit-places'
import { handleSessionError, publisherSend, type PublisherSendResult } from '../api'

export const ORBIT_PLACES_ENDPOINT = '/api/v1/publish/orbit-places'

export interface OrbitPlacesCardOptions {
  places: OrbitPlace[]
  fetchFn?: typeof fetch
  navigate?: (url: string) => void
  /** Before a place is removed or its key replaced. Defaults to
   *  `window.confirm`. */
  confirm?: (message: string) => boolean
}

/** The list from a GET response, or null for anything else (an older
 *  node, or one without 0064), which hides the card. */
export function orbitPlacesFromResponse(data: unknown): OrbitPlace[] | null {
  const places = (data as { places?: unknown } | null)?.places
  return Array.isArray(places) ? (places as OrbitPlace[]) : null
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { className?: string } = {},
  children: (HTMLElement | string)[] = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  Object.assign(node, props)
  for (const c of children) node.append(c)
  return node
}

let cardCount = 0

const KIND_KEYS: Record<OrbitPlaceKind, { name: MessageKey; desc: MessageKey }> = {
  site: { name: 'publisher.orbitPlaces.kind.site', desc: 'publisher.orbitPlaces.kind.site.desc' },
  key: { name: 'publisher.orbitPlaces.kind.key', desc: 'publisher.orbitPlaces.kind.key.desc' },
}

/** A refusal in the portal's words. An address shares the Embedding
 *  card's rules but not its wording for each, so one line covers them. */
function errorText(error: OrbitPlaceFieldError): string {
  if (error.code === 'taken') {
    return error.field === 'origin' ? t('publisher.orbitPlaces.error.originTaken') : t('publisher.orbitPlaces.error.nameTaken')
  }
  switch (error.field) {
    case 'name':
      return t('publisher.orbitPlaces.error.name', { max: ORBIT_PLACE_NAME_MAX_LEN })
    case 'origin':
      return t('publisher.orbitPlaces.error.origin')
    case 'dailyLimit':
      return t('publisher.orbitPlaces.error.limit', { min: formatNumber(ORBIT_LIMIT_MIN), max: formatNumber(ORBIT_LIMIT_MAX) })
    default:
      return error.code === 'too_many' ? t('publisher.orbitPlaces.error.tooMany') : t('publisher.nodeProfile.error.generic')
  }
}

export function buildOrbitPlacesCard(options: OrbitPlacesCardOptions): HTMLElement {
  const id = `nodeprofile-orbit-places-${++cardCount}`
  const fetchFn = options.fetchFn
  const confirm = options.confirm ?? ((message: string) => window.confirm(message))
  let places = [...options.places]

  const heading = el('h2', { className: 'publisher-card-heading', id: `${id}-heading`, textContent: t('publisher.orbitPlaces.heading') })
  heading.tabIndex = -1
  const status = el('div', { className: 'publisher-nodeprofile-status', role: 'status' })
  const total = el('p', { className: 'publisher-nodeprofile-hint' })
  const list = el('ul', { className: 'publisher-orbit-places-list' })
  const card = el('section', { className: 'publisher-card publisher-glass publisher-orbit-places' })
  card.setAttribute('aria-labelledby', heading.id)

  const say = (message: string, error = false): void => {
    status.textContent = message
    status.classList.toggle('publisher-nodeprofile-status-error', error)
  }

  /** One request with its button held. `aria-disabled` rather than
   *  `disabled`, which would drop focus on the page's body. */
  const send = async <T>(button: HTMLButtonElement, path: string, method: 'POST' | 'PUT' | 'DELETE', body?: unknown): Promise<PublisherSendResult<T> | null> => {
    if (button.getAttribute('aria-disabled') === 'true') return null
    button.setAttribute('aria-disabled', 'true')
    say('')
    try {
      return await publisherSend<T>(`${ORBIT_PLACES_ENDPOINT}${path}`, body, { method, fetchFn })
    } finally {
      button.removeAttribute('aria-disabled')
    }
  }

  const failed = (res: Extract<PublisherSendResult<unknown>, { ok: false }>): void => {
    if (res.kind === 'session') {
      if (handleSessionError({ navigate: options.navigate }) !== 'navigating') say(t('publisher.nodeProfile.error.session'), true)
    } else if (res.kind === 'validation' && res.errors.length > 0) {
      say(res.errors.map(errorText).join(' '), true)
    } else say(t('publisher.nodeProfile.error.generic'), true)
  }

  // ----- The key, shown once -----
  // One box per key: a second key must not take away a first that
  // nobody has saved yet.
  const keys = el('div')
  let keyCount = 0
  const showKey = (place: OrbitPlace, key: string): void => {
    const keyId = `${id}-key-${++keyCount}`
    const keyBox = el('div', { className: 'publisher-orbit-places-key' })
    const title = el('h3', {
      className: 'publisher-nodeprofile-embed-subheading',
      id: `${keyId}-heading`,
      textContent: t('publisher.orbitPlaces.key.heading', { name: isolate(place.name) }),
    })
    const field = el('input', { type: 'text', readOnly: true, value: key, className: 'publisher-nodeprofile-input publisher-nodeprofile-embed-input', dir: 'ltr' })
    field.setAttribute('aria-labelledby', title.id)
    field.setAttribute('aria-describedby', `${keyId}-help`)
    field.addEventListener('focus', () => field.select())
    const copy = el('button', { type: 'button', className: 'publisher-button publisher-button-small', textContent: t('publisher.orbitPlaces.key.copy') })
    copy.addEventListener('click', () => {
      // No clipboard (an insecure page, a refusal): the field is selected
      // for the admin to copy by hand.
      Promise.resolve()
        .then(() => navigator.clipboard.writeText(key))
        .then(() => say(t('publisher.orbitPlaces.key.copied')))
        .catch(() => {
          field.focus()
          say(t('publisher.orbitPlaces.key.copyFailed'), true)
        })
    })
    const done = el('button', { type: 'button', className: 'publisher-button publisher-button-small', textContent: t('publisher.orbitPlaces.key.done') })
    done.addEventListener('click', () => {
      keyBox.remove()
      say('')
      heading.focus()
    })
    keyBox.replaceChildren(
      title,
      el('p', { className: 'publisher-nodeprofile-hint', id: `${keyId}-help`, textContent: t('publisher.orbitPlaces.key.help') }),
      el('div', { className: 'publisher-orbit-places-key-row' }, [field, copy, done]),
    )
    keys.append(keyBox)
    field.focus()
  }

  // ----- The list -----
  const renderTotal = (): void => {
    const sum = places.filter(p => p.enabled).reduce((n, p) => n + p.dailyLimit, 0)
    total.textContent = places.length === 0 ? t('publisher.orbitPlaces.empty') : t('publisher.orbitPlaces.total', { total: formatNumber(sum) })
  }

  const row = (place: OrbitPlace): HTMLElement => {
    const rowId = `${id}-${place.id}`
    const name = isolate(place.name)
    const limit = el('input', {
      type: 'number',
      id: `${rowId}-limit`,
      className: 'publisher-nodeprofile-input publisher-orbit-places-limit',
      min: String(ORBIT_LIMIT_MIN),
      max: String(ORBIT_LIMIT_MAX),
      value: String(place.dailyLimit),
    })
    const enabled = el('input', { type: 'checkbox', id: `${rowId}-enabled`, checked: place.enabled })
    const button = (text: string, label: string): HTMLButtonElement => {
      const b = el('button', { type: 'button', className: 'publisher-button publisher-button-small', textContent: text })
      b.setAttribute('aria-label', label)
      return b
    }
    const used = el('p', { className: 'publisher-nodeprofile-hint' })
    const limitError = el('p', { className: 'publisher-nodeprofile-status-error publisher-nodeprofile-embed-error', id: `${rowId}-error` })
    limitError.hidden = true
    limit.setAttribute('aria-describedby', limitError.id)
    const markLimit = (message: string | null): void => {
      limitError.textContent = message ?? ''
      limitError.hidden = message === null
      if (message === null) limit.removeAttribute('aria-invalid')
      else limit.setAttribute('aria-invalid', 'true')
    }
    limit.addEventListener('input', () => markLimit(null))
    const showUsed = (p: OrbitPlace): void => {
      used.textContent = plural(
        p.today.questions,
        { one: 'publisher.orbitPlaces.today.one', other: 'publisher.orbitPlaces.today.other' },
        { count: formatNumber(p.today.questions), used: formatNumber(p.today.neurons), limit: formatNumber(p.dailyLimit) },
      )
    }
    showUsed(place)

    const item = el('li', { className: 'publisher-orbit-places-item' })
    const save = button(t('publisher.orbitPlaces.save'), t('publisher.orbitPlaces.save.aria', { name }))
    save.addEventListener('click', () => {
      const input = { name: place.name, origin: place.origin, dailyLimit: limit.valueAsNumber, enabled: enabled.checked }
      const checked = validateOrbitPlaceInput(input, place.kind)
      if (!checked.ok) {
        markLimit(checked.errors.map(errorText).join(' '))
        limit.focus()
        return
      }
      markLimit(null)
      void send<{ place: OrbitPlace }>(save, `/${place.id}`, 'PUT', input).then(res => {
        if (!res) return
        if (!res.ok) return failed(res)
        places = places.map(p => (p.id === place.id ? res.data.place : p))
        showUsed(res.data.place)
        renderTotal()
        say(t('publisher.orbitPlaces.saved', { name }))
      })
    })

    const remove = button(t('publisher.orbitPlaces.remove'), t('publisher.orbitPlaces.remove.aria', { name }))
    remove.addEventListener('click', () => {
      if (!confirm(t('publisher.orbitPlaces.remove.confirm', { name }))) return
      void send(remove, `/${place.id}`, 'DELETE').then(res => {
        if (!res) return
        // Already gone is what the admin asked for.
        if (!res.ok && !(res.kind === 'server' && res.status === 404)) return failed(res)
        places = places.filter(p => p.id !== place.id)
        item.remove()
        renderTotal()
        heading.focus()
        say(t('publisher.orbitPlaces.removed', { name }))
      })
    })

    const actions: HTMLElement[] = [save]
    const where = el('p', { className: 'publisher-orbit-places-where' })
    if (place.kind === 'key') {
      const showHint = (p: OrbitPlace): void => {
        where.textContent = t('publisher.orbitPlaces.keyHint', { hint: isolate(p.keyHint ?? '') })
      }
      showHint(place)
      const renew = button(t('publisher.orbitPlaces.newKey'), t('publisher.orbitPlaces.newKey.aria', { name }))
      renew.addEventListener('click', () => {
        if (!confirm(t('publisher.orbitPlaces.newKey.confirm', { name }))) return
        void send<{ place: OrbitPlace; key: string }>(renew, `/${place.id}/key`, 'POST').then(res => {
          if (!res) return
          if (!res.ok) return failed(res)
          showHint(res.data.place)
          showKey(res.data.place, res.data.key)
        })
      })
      actions.push(renew)
    } else {
      where.textContent = place.origin ?? ''
      where.dir = 'ltr'
    }
    actions.push(remove)

    const title = el('h3', { className: 'publisher-orbit-places-name', id: `${rowId}-name`, textContent: place.name, dir: 'auto' })
    const controls = el('div', { className: 'publisher-orbit-places-controls' }, [
      el('span', {}, [enabled, ' ', el('label', { htmlFor: enabled.id, textContent: t('publisher.orbitPlaces.enabled') })]),
      el('span', {}, [el('label', { htmlFor: limit.id, textContent: t('publisher.orbitPlaces.limit') }), ' ', limit]),
      ...actions,
    ])
    controls.setAttribute('role', 'group')
    controls.setAttribute('aria-labelledby', title.id)
    item.append(title, where, used, controls, limitError)
    return item
  }

  for (const place of places) list.append(row(place))
  renderTotal()

  // ----- Add a place -----
  const field = (key: string, label: string, input: HTMLInputElement, hint?: string): HTMLElement => {
    input.id = `${id}-new-${key}`
    const error = el('p', { className: 'publisher-nodeprofile-status-error publisher-nodeprofile-embed-error', id: `${input.id}-error` })
    error.hidden = true
    const described = [error.id]
    const wrap = el('div', { className: 'publisher-orbit-places-field' }, [el('label', { className: 'publisher-field-label', htmlFor: input.id, textContent: label }), input])
    if (hint) {
      described.push(`${input.id}-hint`)
      wrap.append(el('p', { className: 'publisher-nodeprofile-hint', id: `${input.id}-hint`, textContent: hint }))
    }
    wrap.append(error)
    input.setAttribute('aria-describedby', described.join(' '))
    input.addEventListener('input', () => setError(input, null))
    return wrap
  }
  const setError = (input: HTMLInputElement, message: string | null): void => {
    const error = add.querySelector<HTMLElement>(`#${input.id}-error`)!
    error.textContent = message ?? ''
    error.hidden = message === null
    if (message === null) input.removeAttribute('aria-invalid')
    else input.setAttribute('aria-invalid', 'true')
  }

  const newName = el('input', { type: 'text', className: 'publisher-nodeprofile-input', maxLength: ORBIT_PLACE_NAME_MAX_LEN, autocomplete: 'off' })
  const newOrigin = el('input', {
    type: 'text',
    className: 'publisher-nodeprofile-input publisher-nodeprofile-embed-input',
    placeholder: 'https://www.example.org', // i18n-exempt: an origin, not prose
    spellcheck: false,
    autocomplete: 'off',
    dir: 'ltr',
  })
  newOrigin.setAttribute('inputmode', 'url')
  const newLimit = el('input', {
    type: 'number',
    className: 'publisher-nodeprofile-input publisher-orbit-places-limit',
    min: String(ORBIT_LIMIT_MIN),
    max: String(ORBIT_LIMIT_MAX),
    value: String(ORBIT_LIMIT_DEFAULT),
  })
  const inputs: Record<string, HTMLInputElement> = { name: newName, origin: newOrigin, dailyLimit: newLimit }

  const kinds = el('fieldset', { className: 'publisher-nodeprofile-embed-modes' }, [
    el('legend', { className: 'publisher-field-label', textContent: t('publisher.orbitPlaces.kind.legend') }),
  ])
  const radios = ORBIT_PLACE_KINDS.map(kind => {
    const radio = el('input', { type: 'radio', name: `${id}-kind`, value: kind, id: `${id}-kind-${kind}`, className: 'publisher-nodeprofile-embed-radio', checked: kind === 'site' })
    radio.setAttribute('aria-describedby', `${radio.id}-desc`)
    kinds.append(
      el('div', { className: 'publisher-nodeprofile-feature-row publisher-nodeprofile-embed-mode' }, [
        radio,
        el('span', { className: 'publisher-nodeprofile-feature-text' }, [
          el('label', { className: 'publisher-nodeprofile-feature-name', htmlFor: radio.id, textContent: t(KIND_KEYS[kind].name) }),
          el('span', { className: 'publisher-nodeprofile-feature-desc', id: `${radio.id}-desc`, textContent: t(KIND_KEYS[kind].desc) }),
        ]),
      ]),
    )
    return radio
  })
  const pickedKind = (): OrbitPlaceKind => (radios[1].checked ? 'key' : 'site')

  const addButton = el('button', { type: 'button', className: 'publisher-button publisher-button-primary', textContent: t('publisher.orbitPlaces.add') })
  const originField = field('origin', t('publisher.orbitPlaces.origin'), newOrigin, t('publisher.orbitPlaces.origin.hint'))
  const add = el('div', { className: 'publisher-nodeprofile-embed-live publisher-orbit-places-add' })
  add.append(
    el('h3', { className: 'publisher-nodeprofile-embed-subheading', textContent: t('publisher.orbitPlaces.add.heading') }),
    field('name', t('publisher.orbitPlaces.name'), newName, t('publisher.orbitPlaces.name.hint')),
    kinds,
    originField,
    field(
      'dailyLimit',
      t('publisher.orbitPlaces.limit'),
      newLimit,
      t('publisher.orbitPlaces.limit.hint', { cost: ORBIT_NEURONS_PER_QUESTION, hold: ORBIT_ASK_HOLD }),
    ),
    addButton,
  )
  for (const radio of radios) radio.addEventListener('change', () => void (originField.hidden = pickedKind() === 'key'))

  const showErrors = (errors: OrbitPlaceFieldError[]): void => {
    for (const input of Object.values(inputs)) setError(input, null)
    let first: HTMLInputElement | null = null
    for (const error of errors) {
      const input = inputs[error.field]
      if (!input) continue
      setError(input, errorText(error))
      first ??= input
    }
    say(first ? t('publisher.orbitPlaces.error.summary') : errors.map(errorText).join(' '), true)
    first?.focus()
  }

  addButton.addEventListener('click', () => {
    const kind = pickedKind()
    const input = {
      name: newName.value.trim(),
      kind,
      ...(kind === 'site' ? { origin: newOrigin.value.trim() } : {}),
      dailyLimit: newLimit.valueAsNumber,
    }
    const checked = validateOrbitPlaceInput(input)
    if (!checked.ok) return showErrors(checked.errors)
    void send<{ place: OrbitPlace; key?: string }>(addButton, '', 'POST', input).then(res => {
      if (!res) return
      if (!res.ok) return res.kind === 'validation' && res.errors.length > 0 ? showErrors(res.errors) : failed(res)
      const { place, key } = res.data
      places = [...places, place]
      list.append(row(place))
      renderTotal()
      for (const field of Object.values(inputs)) setError(field, null)
      newName.value = ''
      newOrigin.value = ''
      newLimit.value = String(ORBIT_LIMIT_DEFAULT)
      say(t('publisher.orbitPlaces.added', { name: isolate(place.name) }))
      if (key) showKey(place, key)
    })
  })

  card.append(
    heading,
    el('p', { className: 'publisher-nodeprofile-hint', textContent: t('publisher.orbitPlaces.intro') }),
    status,
    keys,
    total,
    list,
    add,
  )
  return card
}

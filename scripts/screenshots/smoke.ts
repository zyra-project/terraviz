// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Smoke / interaction tests (Phase V8).
 *
 * Drives the live app through a handful of real interactions and
 * asserts on the result — reusing the same capture core, signal
 * collection and route-stub fixtures as the visual report. Unlike the
 * advisory visual diff, this check GATES: any failed assertion or
 * uncaught page error exits non-zero.
 *
 * Covered:
 *   - catalog search narrows the result grid;
 *   - Orbit's local engine answers a chat message (no network/API key —
 *     on a dev server Orbit auto-falls back to the local engine), with
 *     no raw `<<LOAD:…>>` marker leaking into the visible text;
 *   - view-mode navigation mounts each surface without uncaught errors;
 *   - a fixture-backed publisher page renders populated content.
 *
 * The assertion helpers are pure and unit-tested; this file is the thin
 * browser driver. See `docs/VISUAL_REPORT_PLAN.md`.
 */

import { pathToFileURL } from 'node:url'

import type { Browser, Page } from 'playwright'

import { gotoApp, launchBrowser, withScenePage } from './core/browser'
import { installFixtures, type FixtureRule } from './core/fixtures'
import { attachSignalCollectors } from './core/signals'
import { TAP_VIDEO_ID, refuseVideoWithoutTap, tapVideoFixtures } from './core/tapToPlay'
import {
  NOTICE_DATASET_ID,
  NOTICE_TOUR_ID,
  catalogFixtures,
  dataNoticeFixtures,
  outputNoticeFixtures,
} from './fixtures/catalog'
import {
  DATA_NOTICE_ID,
  VOLUME_DATASET_ID,
  blogPublicFixtures,
  publisherConflictFixtures,
  publisherFixtures,
  publisherVolumeFixtures,
} from './fixtures/publisher'

const BASE_URL = process.env.SCREENSHOT_BASE_URL ?? 'http://localhost:4173'
const VIEWPORT = { width: 1440, height: 900 }

/** A catalog picture the failed-load check serves a 404 for. */
const FAILING_IMAGE_ID = 'INTERNAL_OCEAN_SST'
const FAILING_IMAGE_URL = '/assets/smoke-missing.png'

/** `base` with that dataset's picture pointed at the failing address. */
function withFailingImage(base: FixtureRule[]): FixtureRule[] {
  return base.map(rule => {
    if (rule.url !== '/api/v1/catalog') return rule
    const { datasets } = rule.json as { datasets: { id: string }[] }
    return { ...rule, json: { datasets: datasets.map(d => (d.id === FAILING_IMAGE_ID ? { ...d, dataLink: FAILING_IMAGE_URL } : d)) } }
  })
}

/** Thrown by `assert` so a failed check is distinguishable from a crash. */
export class AssertionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AssertionError'
  }
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new AssertionError(message)
}

export interface SmokeResult {
  name: string
  ok: boolean
  error?: string
}

export interface SmokeSummary {
  passed: number
  failed: number
  ok: boolean
}

/** Aggregate results. Pure — exported for tests. */
export function summarizeSmoke(results: readonly SmokeResult[]): SmokeSummary {
  const failed = results.filter((r) => !r.ok).length
  return { passed: results.length - failed, failed, ok: failed === 0 }
}

interface Check {
  name: string
  fixtures?: FixtureRule[]
  run: (page: Page) => Promise<void>
}

/** Wait until the banner's published height and the tabs' published
 *  edge both match the layout at a width: a weaker signal than the
 *  assertions that follow, since it says the layout was seen, not that
 *  anything used it. */
async function waitForBannerLayout(page: Page, width: number, where: string): Promise<void> {
  const read = () => page.evaluate(() => {
    const root = document.documentElement.style
    const t = document.getElementById('catalog-tabs')?.getBoundingClientRect()
    const b = document.getElementById('disclosure-banner')?.getBoundingClientRect()
    return {
      width: window.innerWidth,
      tabsBottom: t ? `${Math.ceil(t.bottom)}px` : null,
      tabsVar: root.getPropertyValue('--catalog-tabs-bottom'),
      bannerHeight: b ? `${Math.ceil(b.height)}px` : null,
      bannerVar: root.getPropertyValue('--disclosure-banner-height'),
    }
  })
  try {
    await page.waitForFunction(
      // No helper functions in here: the runner's transform names them
      // with a `__name` the page does not have.
      (w) => {
        const root = document.documentElement.style
        const t = document.getElementById('catalog-tabs')?.getBoundingClientRect()
        const b = document.getElementById('disclosure-banner')?.getBoundingClientRect()
        return window.innerWidth === w && !!t && !!b &&
          root.getPropertyValue('--catalog-tabs-bottom') === `${Math.ceil(t.bottom)}px` &&
          root.getPropertyValue('--disclosure-banner-height') === `${Math.ceil(b.height)}px`
      },
      width,
      { timeout: 5_000 },
    )
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      throw new AssertionError(
        `${where}: the published tab edge and banner height did not match the layout: ${JSON.stringify(await read())}`,
      )
    }
    throw err
  }
}

/**
 * Where the data notice keeps the wordings a browser has seen
 * (`DATA_NOTICE_SEEN_STORAGE_KEY` in `src/ui/dataNoticeUI.ts`, held
 * equal by `smoke.test.ts`). Copied rather than imported so this
 * script does not load the app's i18n runtime.
 */
export const DATA_NOTICE_SEEN_KEY = 'sos-data-notice-seen'

/**
 * What is drawn at the start, middle and end of the notice's button:
 * `notice` where the notice is on top, else what covers it. Three
 * points, because Orbit's sheet and a tour's caption each covered one
 * end of it while the middle still read as clear.
 */
async function noticeHits(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const toggle = document.querySelector('.data-notice-toggle')
    if (!toggle) return ['no notice button']
    const r = toggle.getBoundingClientRect()
    const y = r.top + r.height / 2
    return [r.left + 8, r.left + r.width / 2, r.right - 8].map(x => {
      const hit = document.elementFromPoint(x, y)
      if (hit?.closest('#data-notice')) return 'notice'
      if (!hit) return 'off screen'
      const covering = hit.closest('[id]')
      return covering ? `#${covering.id}` : hit.tagName.toLowerCase()
    })
  })
}

/** The privacy banner starts below the catalog tabs and overlaps no
 *  visible control outside itself (#133). */
async function assertBannerClear(page: Page, where: string): Promise<void> {
  const r = await page.evaluate(() => {
    const banner = document.getElementById('disclosure-banner')
    const tabs = document.getElementById('catalog-tabs')
    if (!banner || !tabs) return null
    const b = banner.getBoundingClientRect()
    const covered: string[] = []
    const focusable = 'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])'
    for (const el of document.querySelectorAll<HTMLElement>(focusable)) {
      if (banner.contains(el)) continue
      const e = el.getBoundingClientRect()
      if (e.width === 0 || e.height === 0 || getComputedStyle(el).visibility === 'hidden') continue
      if (e.right <= b.left || e.left >= b.right || e.bottom <= b.top || e.top >= b.bottom) continue
      covered.push(el.id ? `#${el.id}` : `${el.tagName.toLowerCase()} "${(el.textContent ?? '').trim().slice(0, 30)}"`)
    }
    return { tabsBottom: tabs.getBoundingClientRect().bottom, bannerTop: b.top, covered }
  })
  assert(r, `${where}: both the tabs and the banner should be in the page`)
  assert(
    r.bannerTop >= r.tabsBottom,
    `${where}: the banner should start below the tabs (tabs end at ${r.tabsBottom}, banner starts at ${r.bannerTop})`,
  )
  assert(r.covered.length === 0, `${where}: the banner covers ${r.covered.join(', ')}`)
}

const checks: Check[] = [
  {
    name: 'catalog search narrows the result grid',
    fixtures: catalogFixtures(),
    async run(page) {
      await gotoApp(page, '/?catalog=true')
      await page.locator('#browse-overlay').waitFor({ state: 'visible' })
      await page.locator('#browse-toolbar').waitFor({ state: 'visible' })
      const before = await page.locator('#browse-grid .browse-card').count()
      assert(before > 0, 'expected the catalog grid to render at least one card')

      await page.locator('#browse-search').fill('ocean')
      await page.locator('#browse-search-clear:not(.hidden)').waitFor()
      const after = await page.locator('#browse-grid .browse-card').count()
      // Strictly fewer — a no-op search (the bug this guards against)
      // would leave the count unchanged.
      assert(
        after < before,
        `search should narrow the grid (before=${before}, after=${after})`,
      )
    },
  },
  {
    name: 'Orbit local engine answers a chat message',
    // The node's AI away, or the live one would answer through the proxy.
    fixtures: [{ url: '/api/v1/orbit/ask', status: 503, json: { error: 'unavailable' } }, ...catalogFixtures()],
    async run(page) {
      await gotoApp(page, '/?catalog=true')
      await page.locator('#browse-overlay').waitFor({ state: 'visible' })
      await page.locator('#browse-chat-btn').click()
      await page.locator('#chat-panel').waitFor({ state: 'visible' })

      await page.locator('#chat-input').fill('Show me ocean datasets')
      await page.locator('#chat-send').click()

      // The local engine responds without any network. Wait for an
      // assistant (docent) bubble with non-empty text.
      const reply = page.locator('#chat-messages .chat-msg-docent').last()
      await reply.waitFor({ state: 'visible', timeout: 20_000 })
      const text = (await reply.locator('.chat-msg-text').innerText()).trim()
      assert(text.length > 0, 'assistant reply should have visible text')
      assert(
        !text.includes('<<LOAD:'),
        'raw <<LOAD:…>> marker must never leak into the visible reply',
      )
    },
  },
  {
    // #133: on a catalog-mode first launch the privacy banner, the
    // higher layer, covered the Catalog/Sphere tabs completely. It now
    // sits below the tabs, and the catalog starts below it, so it
    // covers no control at all; the Help dialog draws over it; and the
    // tabs never move. Playwright's click refuses an element something
    // else would receive the click for, so clicking Sphere with the
    // banner up is itself the proof that nothing covers the tab.
    name: 'the first-launch privacy banner covers no catalog control',
    fixtures: catalogFixtures(),
    async run(page) {
      await gotoApp(page, '/?catalog=true')
      const tabs = page.locator('#catalog-tabs')
      const banner = page.locator('#disclosure-banner')
      await tabs.waitFor({ state: 'visible' })
      await banner.waitFor({ state: 'visible' })
      await page.locator('#browse-search').waitFor({ state: 'visible' })

      await waitForBannerLayout(page, 1440, '1440x900')
      await assertBannerClear(page, '1440x900')

      await page.setViewportSize({ width: 1280, height: 720 })
      await waitForBannerLayout(page, 1280, '1280x720')
      await assertBannerClear(page, '1280x720')
      const before = await tabs.boundingBox()

      // The Help dialog is modal; the banner is not, so it draws under.
      await page.locator('#help-trigger-browse').click()
      await page.locator('#help-panel').waitFor({ state: 'visible' })
      const help = await page.evaluate(() => {
        const notice = document.getElementById('disclosure-banner')
        const b = notice?.getBoundingClientRect()
        let overlapping = 0
        const buried: string[] = []
        for (const el of document.querySelectorAll<HTMLElement>('#help-panel button, #help-panel a[href], #help-panel input, #help-panel select, #help-panel textarea')) {
          const r = el.getBoundingClientRect()
          if (r.width === 0 || r.height === 0 || !b) continue
          if (r.right <= b.left || r.left >= b.right || r.bottom <= b.top || r.top >= b.bottom) continue
          overlapping += 1
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
          if (hit && notice?.contains(hit)) buried.push(el.id || (el.textContent ?? '').trim())
        }
        return { overlapping, buried }
      })
      // Without an overlap the step proves nothing: a shorter guide or
      // a taller window would leave Help clear of the banner anyway.
      assert(help.overlapping > 0, '1280x720: no Help control shares the banner\'s area, so the layering is untested')
      assert(help.buried.length === 0, `1280x720: the banner covers Help's controls: ${help.buried.join(', ')}`)
      await page.keyboard.press('Escape')
      await page.locator('#help-panel').waitFor({ state: 'hidden' })

      await page.locator('#catalog-tab-sphere').click()
      assert(
        (await page.locator('#catalog-tab-sphere').getAttribute('aria-pressed')) === 'true',
        'the Sphere tab should take a click with the banner up',
      )
      // And back, so the dismissal happens where the room is made.
      await page.locator('#catalog-tab-catalog').click()
      await page.waitForFunction(() => document.body.classList.contains('catalog-empty'), undefined, { timeout: 5_000 })
      await waitForBannerLayout(page, 1280, 'back in the catalog')
      const atDismissal = await tabs.boundingBox()
      const searchBefore = await page.locator('#browse-search').boundingBox()
      assert(
        before && atDismissal && atDismissal.x === before.x && atDismissal.y === before.y,
        `the tabs should not move with the banner up (before ${JSON.stringify(before)}, now ${JSON.stringify(atDismissal)})`,
      )

      await page.locator('#disclosure-banner-dismiss').click()
      await banner.waitFor({ state: 'detached' })
      const after = await tabs.boundingBox()
      assert(
        atDismissal && after && after.x === atDismissal.x && after.y === atDismissal.y,
        `dismissing the banner should not move the tabs (before ${JSON.stringify(atDismissal)}, after ${JSON.stringify(after)})`,
      )
      const searchAfter = await page.locator('#browse-search').boundingBox()
      assert(
        searchBefore && searchAfter && searchAfter.y < searchBefore.y,
        `dismissing the banner should give its room back to the catalog (search at ${searchBefore?.y}, then ${searchAfter?.y})`,
      )
      const leftover = await page.evaluate(() => document.documentElement.style.getPropertyValue('--disclosure-banner-height'))
      assert(leftover === '', `the banner's height should be cleared on dismissal, not ${leftover}`)
    },
  },
  {
    // The phone's half of #133: a small screen gets the shield badge
    // first, which must not sit on the tabs, and tapping it opens the
    // banner below them with focus on "Got it", on screen.
    name: 'on a phone the privacy badge opens a banner below the catalog tabs',
    fixtures: catalogFixtures(),
    async run(page) {
      await page.setViewportSize({ width: 390, height: 844 })
      await gotoApp(page, '/?catalog=true')
      const tabs = page.locator('#catalog-tabs')
      const badge = page.locator('#disclosure-badge')
      await tabs.waitFor({ state: 'visible' })
      await badge.waitFor({ state: 'visible' })
      await page.locator('#browse-search').waitFor({ state: 'visible' })

      const t = await tabs.boundingBox()
      const b = await badge.boundingBox()
      assert(t && b, 'phone: both the tabs and the badge should have a box')
      assert(
        b.x + b.width <= t.x || b.y >= t.y + t.height,
        `phone: the badge should not sit on the tabs (tabs ${JSON.stringify(t)}, badge ${JSON.stringify(b)})`,
      )

      await badge.click()
      await page.locator('#disclosure-banner').waitFor({ state: 'visible' })
      await waitForBannerLayout(page, 390, 'phone')
      await assertBannerClear(page, 'phone')
      const focus = await page.evaluate(() => {
        const el = document.activeElement
        const r = el?.getBoundingClientRect()
        return { id: el?.id ?? '', onScreen: !!r && r.top >= 0 && r.bottom <= window.innerHeight }
      })
      assert(focus.id === 'disclosure-banner-dismiss', `phone: focus should move to "Got it", not #${focus.id}`)
      assert(focus.onScreen, 'phone: "Got it" should be on screen')
    },
  },
  {
    // The page-wide playback shortcuts once took Space everywhere but a
    // text field and cancelled it, video or not, so no focused button
    // could be pressed with it; this fails against that handler. With no
    // video loaded the handler now takes nothing, so this pins the
    // end-to-end path, not the button rule itself: the unit tests in
    // `playbackController.shortcuts.test.ts` pin that, since a video
    // cannot be relied on to load in this headless Chromium.
    name: 'Space presses a focused button rather than toggling playback',
    fixtures: catalogFixtures(),
    async run(page) {
      await gotoApp(page, '/')
      const toggle = page.locator('#tools-menu-toggle')
      await toggle.waitFor({ state: 'visible' })
      await toggle.focus()
      await page.keyboard.press(' ')
      await page.locator('#tools-menu-popover').waitFor({ state: 'visible', timeout: 5_000 })
    },
  },
  {
    name: 'a node with Orbit turned off offers no Orbit',
    fixtures: [
      { url: '/api/v1/node-profile', json: { profile: null, features: { orbit: false } } },
      ...catalogFixtures(),
    ],
    async run(page) {
      // `?labels=on` is the anchor: the poster deep links click it and
      // then handle `?orbit=open` in the same synchronous pass, so once
      // labels read pressed, the request to open Orbit has been made.
      await gotoApp(page, '/?catalog=true&labels=on&orbit=open')
      await page.locator('#browse-overlay').waitFor({ state: 'visible' })
      await page.locator('body.orbit-disabled').waitFor({ state: 'attached' })
      await page.locator('#tools-menu-labels[aria-pressed="true"]').waitFor({ state: 'attached' })
      assert(!(await page.locator('#chat-panel').isVisible()), '?orbit=open must not open Orbit on a node that turned it off')
      assert(!(await page.locator('#browse-chat-btn').isVisible()), 'browse must not offer the Ask-Orbit button')

      // A search with no results offers no "ask Orbit" hint at all —
      // not one that is merely hidden.
      await page.locator('#browse-search').fill('zzzz no such dataset')
      await page.locator('#browse-grid .browse-no-results').waitFor()
      assert(
        (await page.locator('.browse-docent-hint').count()) === 0,
        'an empty search must not render the Orbit hint',
      )
    },
  },
  {
    name: 'view-mode navigation mounts each surface',
    async run(page) {
      await gotoApp(page, '/?catalog=true')
      await page.locator('#browse-overlay').waitFor({ state: 'visible' })
      for (const [mode, panel] of [
        ['graph', '#browse-graph'],
        ['timeline', '#browse-timeline'],
        ['map', '#browse-map'],
      ] as const) {
        await page.locator(`#browse-view-mode [data-view-mode="${mode}"]`).click()
        await page.locator(`${panel}:not(.hidden)`).waitFor()
      }
    },
  },
  {
    name: 'embed mode strips the app shell',
    fixtures: catalogFixtures(),
    async run(page) {
      // Baseline: this chrome is genuinely visible on a bare globe, so
      // asserting embed mode hides it is a real gate (not a no-op that
      // passes because the element was hidden for some other reason).
      //
      // **The globe has to actually be bare for that to hold.** The
      // browse overlay auto-opens on a fresh launch, and
      // `body.browse-open` hides `#help-trigger` outright — correctly,
      // since the overlay carries its own (`#help-trigger-browse`). So
      // the overlay is closed first. Before `gotoApp` waited out the
      // boot splash this passed anyway, by reading a frame from
      // *during* boot in which the overlay had not opened yet: a
      // state no user ever sees, asserted as the baseline for
      // everything below.
      await gotoApp(page, '/')
      await page.locator('#browse-close').click()
      await page.locator('body:not(.browse-open)').waitFor()
      for (const id of ['#map-controls', '#help-trigger']) {
        await page.locator(id).waitFor({ state: 'visible' })
      }
      // Embed mode hides it.
      await gotoApp(page, '/?embed=1')
      await page.locator('body.embed-mode').waitFor()
      // The overlay auto-opens here too, so `body.browse-open` is set
      // and hides both of these *on its own* — this assertion would
      // pass with every embed rule deleted, which is the vacuous gate
      // the baseline above exists to rule out. Drop that one class and
      // re-read, leaving `embed-mode` as the only cause left standing.
      // Same technique as the chat-trigger check below, for the same
      // reason: assert the rule, not a state several rules can produce.
      const hiddenByEmbedAlone = await page.evaluate(() =>
        ['#map-controls', '#help-trigger'].map(sel => {
          document.body.classList.remove('browse-open')
          const el = document.querySelector(sel)
          return el ? getComputedStyle(el).display === 'none' : false
        }),
      )
      for (const [i, id] of ['#map-controls', '#help-trigger'].entries()) {
        assert(hiddenByEmbedAlone[i], `embed mode should hide ${id} on its own`)
      }
      // The ?chat=1 sub-flag (body.embed-show-chat) must stop embed.css from
      // hiding the Orbit chat trigger. The app only adds `.visible` to the
      // trigger once a dataset loads (never in offline CI), so its live
      // visibility isn't observable here — assert the embed.css rule both
      // ways against the app's real "shown" class instead. A regression on
      // the `:not(.embed-show-chat)` selector flips one of these.
      const rule = await page.evaluate(() => {
        const el = document.getElementById('chat-trigger')
        if (!el) return { hiddenInEmbed: false, shownWithChatFlag: false }
        el.classList.add('visible') // simulate the app having shown the trigger
        const body = document.body
        body.classList.add('embed-mode')
        body.classList.remove('embed-show-chat')
        const hiddenInEmbed = getComputedStyle(el).display === 'none'
        body.classList.add('embed-show-chat')
        const shownWithChatFlag = getComputedStyle(el).display !== 'none'
        return { hiddenInEmbed, shownWithChatFlag }
      })
      assert(rule.hiddenInEmbed, 'embed mode should hide a shown #chat-trigger')
      assert(rule.shownWithChatFlag, '?chat=1 (embed-show-chat) should un-hide #chat-trigger')
    },
  },
  {
    // `docs/DATA_DISCLAIMER_PLAN.md` 1b. A strip that never appeared, a
    // disclosure that took focus away, or a Dataset info switch that
    // hid the notice with the panel would each pass every unit test of
    // the parts.
    name: 'a data notice opens and closes by keyboard, and outlasts the Dataset info switch',
    fixtures: dataNoticeFixtures(catalogFixtures()),
    async run(page) {
      await gotoApp(page, `/dataset/${NOTICE_DATASET_ID}`)
      const toggle = page.locator('.data-notice-toggle')
      await toggle.waitFor({ state: 'visible' })
      // First contact opens it by itself.
      await page.locator('.data-notice-toggle[aria-expanded="true"]').waitFor()
      await toggle.focus()
      await page.keyboard.press('Enter')
      await page.locator('.data-notice-toggle[aria-expanded="false"]').waitFor()
      assert(await page.locator('#data-notice-text').isHidden(), 'Enter should close the notice text')
      await page.keyboard.press(' ')
      await page.locator('.data-notice-toggle[aria-expanded="true"]').waitFor()
      assert(await page.locator('#data-notice-text').isVisible(), 'Space should open the notice text')
      const focused = await page.evaluate(() => document.activeElement?.classList.contains('data-notice-toggle'))
      assert(focused, 'focus should stay on the notice button through both presses')

      // Switching Dataset info off hides the header and details, never
      // the notice.
      await page.locator('#tools-menu-toggle').click()
      await page.locator('#tools-menu-info').click()
      await page.locator('#info-panel.info-panel--strip').waitFor()
      assert(await toggle.isVisible(), 'the notice should stay when Dataset info is off')
      assert(await page.locator('#info-header').isHidden(), 'Dataset info off should hide the header')
    },
  },
  {
    name: 'embed mode and a second globe keep the data notice',
    fixtures: dataNoticeFixtures(catalogFixtures()),
    async run(page) {
      // The shape `docs/EMBED_URL_GRAMMAR.md` documents, not the path
      // form the app rewrites to.
      await gotoApp(page, `/?dataset=${NOTICE_DATASET_ID}&embed=1`)
      await page.locator('body.embed-mode').waitFor()
      await page.locator('#data-notice:not(.hidden)').waitFor({ state: 'visible' })
      const embedHits = await noticeHits(page)
      assert(embedHits.every(h => h === 'notice'), `nothing should cover the notice in an embed: ${embedHits.join(', ')}`)
      // Without chat=1 the embed hides Orbit's button, and the "Ask the
      // Docent about …" prompt with it. The notice above proves the
      // dataset loaded, and a URL load marks the button shown (which
      // embed.css overrides) in the same synchronous block that decides
      // on the prompt, so once it is marked the decision has been made.
      // The prompt's text, not its visibility, is asserted: dismissing
      // it never clears the text, so an empty prompt on a fresh page
      // means it was never shown, not that it was shown and taken down.
      await page.locator('#chat-trigger.visible').waitFor({ state: 'attached' })
      const promptText = () => page.locator('#chat-dataset-prompt').evaluate(el => el.textContent ?? '')
      assert(await promptText() === '', 'a minimal embed should show no dataset prompt')

      await gotoApp(page, `/dataset/${NOTICE_DATASET_ID}?layout=2h`)
      await page.locator('#data-notice:not(.hidden)').waitFor({ state: 'visible' })
      // Outside an embed the same dataset fills it, so the check above
      // is not passing for some other reason. Text again, so the
      // prompt's 8 s auto-hide cannot race the check.
      await page.locator('#chat-trigger.visible').waitFor({ state: 'attached' })
      assert(await promptText() !== '', 'outside an embed the dataset prompt should be shown')
      await page.locator('.viewport-indicator--noticed').waitFor({ state: 'visible' })
      const noticed = await page.locator('.viewport-indicator--noticed').count()
      assert(noticed === 1, `one panel's indicator should carry the notice, not ${noticed}`)
      const names = await page.locator('.data-notice-panels').allTextContents()
      // The span also holds the separator a screen reader hears and the
      // dot a reader sees: ", · panel 1".
      assert(names.length === 1 && /(?:^|\s)panel 1$/.test(names[0]), `the strip should name panel 1, not ${JSON.stringify(names)}`)
    },
  },
  {
    // A tour hides the info panel at 768 px and below, and its own
    // captions and controls sit over the globe at any width; the plan
    // asks for both a phone and a phone turned sideways, since a bug
    // that shows only in one passes a check in the other. Each size is
    // a first contact, so the notice opens in full beside the tour's
    // caption and legend, the most crowded the screen gets, and is
    // then checked closed.
    name: 'a tour leaves the data notice on screen and uncovered, upright and sideways',
    fixtures: dataNoticeFixtures(catalogFixtures()),
    async run(page) {
      await page.addInitScript(key => localStorage.removeItem(key), DATA_NOTICE_SEEN_KEY)
      for (const size of [{ width: 390, height: 844 }, { width: 812, height: 375 }]) {
        await page.setViewportSize(size)
        await gotoApp(page, `/dataset/${NOTICE_TOUR_ID}`)
        await page.locator('body.tour-active').waitFor()
        await page.locator('#data-notice:not(.hidden)').waitFor({ state: 'visible' })
        await page.locator('.data-notice-toggle[aria-expanded="true"]').waitFor()
        if (size.width <= 600) await page.locator('.tour-textbox').first().waitFor({ state: 'visible' })
        for (const state of ['open', 'closed']) {
          if (state === 'closed') {
            await page.locator('.data-notice-toggle').click()
            await page.locator('.data-notice-toggle[aria-expanded="false"]').waitFor()
          }
          const where = `${size.width}x${size.height}, ${state}`
          const layout = await page.evaluate(() => {
            const toggle = document.querySelector('.data-notice-toggle')!.getBoundingClientRect()
            const controls = document.getElementById('tour-controls')?.getBoundingClientRect()
            const notice = document.getElementById('data-notice')!.getBoundingClientRect()
            return {
              inView: toggle.top >= 0 && toggle.bottom <= window.innerHeight,
              clearOfControls: !controls || controls.height === 0 || notice.bottom <= controls.top + 1
                || notice.right <= controls.left || notice.left >= controls.right,
            }
          })
          const hits = await noticeHits(page)
          if (size.width <= 600) {
            // A phone held upright shows the caption as a sheet, which
            // the notice opened on first contact covered whole.
            const caption = await page.evaluate(() => {
              const cap = document.querySelector('.tour-textbox')
              if (!cap) return ['no caption']
              const b = cap.getBoundingClientRect()
              return [0.1, 0.5, 0.9].flatMap(fx => [0.2, 0.8].map(fy => {
                const hit = document.elementFromPoint(b.left + b.width * fx, b.top + b.height * fy)
                return hit && cap.contains(hit) ? 'caption' : `#${hit?.closest('[id]')?.id ?? '?'}`
              }))
            })
            assert(caption.every(h => h === 'caption'), `${where}: the notice should not cover the tour's caption: ${caption.join(', ')}`)
          }
          assert(layout.inView, `${where}: the notice should be on screen during a tour`)
          assert(hits.every(h => h === 'notice'), `${where}: nothing should cover the notice during a tour: ${hits.join(', ')}`)
          assert(layout.clearOfControls, `${where}: the notice should sit clear of the tour controls`)
        }
      }
    },
  },
  {
    // Orbit's chat panel shares the bottom-start corner with the info
    // panel, and its own sheet covered the notice at every size until
    // it learned to open above a noticed panel. Above it, it must still
    // be usable: its Close button once sat under Help on a phone turned
    // sideways, and on a desktop it covered its own button. Where there
    // is no room above (a page zoomed to 400 %, 320 x 256), `orbit=open`
    // shows Orbit's button instead of opening over the notice, in an
    // embed too, with the link's question waiting in the input; the
    // visitor who presses it gets the panel where it always opened, and
    // must be able to use it there.
    name: 'Orbit opens above a data notice, not over it, and stays usable',
    fixtures: dataNoticeFixtures(catalogFixtures()),
    async run(page) {
      // Each load a first contact, so the notice opens: the tallest the
      // panel gets, which leaves Orbit the least room. Closed, Orbit was
      // short enough to miss the top row even where its cap was wrong.
      await page.addInitScript(key => localStorage.removeItem(key), DATA_NOTICE_SEEN_KEY)
      // Everything the live region says, in order, so the offer can be
      // checked to come after the notice it gave way to.
      await page.addInitScript(() => {
        const said: string[] = []
        ;(window as unknown as { __said: string[] }).__said = said
        document.addEventListener('DOMContentLoaded', () => {
          const live = document.getElementById('a11y-announcer')
          if (!live) return
          new MutationObserver(() => { if (live.textContent) said.push(live.textContent) })
            .observe(live, { childList: true, subtree: true, characterData: true })
        })
      })
      const sizes = [
        { width: 390, height: 844, above: true },
        { width: 667, height: 375, above: true },
        { width: 1280, height: 800, above: true },
        { width: 320, height: 256, above: false },
      ]
      for (const size of sizes) {
        await page.setViewportSize({ width: size.width, height: size.height })
        await gotoApp(page, `/?dataset=${NOTICE_DATASET_ID}&orbit=open`)
        await page.locator('#data-notice:not(.hidden)').waitFor({ state: 'visible' })
        const where = `${size.width}x${size.height}`
        if (!size.above) {
          // Offered, not opened: the class only the offer adds outside
          // an embed is the sign the link's request has been decided.
          await page.locator('body.embed-show-chat').waitFor({ state: 'attached' })
          assert(await page.locator('#chat-panel').isHidden(), `${where}: orbit=open should not open Orbit over the notice`)
          const hits = await noticeHits(page)
          assert(hits.every(h => h === 'notice'), `${where}: nothing should cover the notice: ${hits.join(', ')}`)
          // One offer: the button, not the dataset prompt beside it.
          assert(await page.locator('#chat-dataset-prompt').isHidden(), `${where}: the dataset prompt should give way to the offer`)
          // Said, since nothing else tells a screen reader, and after
          // the notice rather than ahead of it.
          const said = await page.waitForFunction(() => {
            const log = (window as unknown as { __said: string[] }).__said
            return log.some(s => s.includes('Orbit is ready')) ? log : null
          }).then(h => h.jsonValue() as Promise<string[]>)
          const orbitAt = said.findIndex(s => s.includes('Orbit is ready'))
          const noticeAt = said.findIndex(s => s.includes('has a notice'))
          assert(
            noticeAt !== -1 && (noticeAt < orbitAt || (noticeAt === orbitAt && said[orbitAt].indexOf('has a notice') < said[orbitAt].indexOf('Orbit is ready'))),
            `${where}: the offer should be said after the notice: ${JSON.stringify(said)}`,
          )
          // By keyboard, as a visitor who heard that would.
          await page.locator('#chat-trigger').focus()
          await page.keyboard.press('Enter')
        }
        await page.locator('#chat-panel').waitFor({ state: 'visible' })
        if (size.above) {
          await page.locator('#chat-panel.chat-panel--above-notice').waitFor({ state: 'visible' })
          const hits = await noticeHits(page)
          assert(hits.every(h => h === 'notice'), `${where}: Orbit should not cover the notice: ${hits.join(', ')}`)
        }
        const layout = await page.evaluate(() => {
          const chat = document.getElementById('chat-panel')!.getBoundingClientRect()
          const panel = document.getElementById('info-panel')!.getBoundingClientRect()
          const trigger = document.getElementById('chat-trigger')!.getBoundingClientRect()
          const help = document.getElementById('help-trigger')?.getBoundingClientRect()
          const reachable = ['chat-close', 'chat-input'].map(id => {
            const el = document.getElementById(id)!
            const r = el.getBoundingClientRect()
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
            return hit && el.contains(hit) ? 'ok' : `#${id} under ${hit?.closest('[id]')?.id ?? '?'}`
          })
          return {
            aboveNotice: chat.bottom <= panel.top + 1,
            belowTopRow: !help || chat.top >= help.bottom || chat.right <= help.left || chat.left >= help.right,
            onScreen: chat.top >= 0,
            clearOfTrigger: trigger.height === 0 || chat.bottom <= trigger.top + 1,
            reachable,
          }
        })
        assert(layout.reachable.every(r => r === 'ok'), `${where}: Orbit's controls should be reachable: ${layout.reachable.join(', ')}`)
        assert(layout.onScreen && layout.belowTopRow, `${where}: Orbit's panel should be on screen and clear of Help`)
        if (size.above) assert(layout.aboveNotice, `${where}: Orbit's panel should sit above the info panel`)
        if (size.width > 768) assert(layout.clearOfTrigger, `${where}: Orbit's panel should not cover its own button`)
      }
      // An embed hides Orbit's button unless `chat=1` asks for it, so
      // the button `orbit=open` falls back to has to show regardless,
      // or the link's request would leave no Orbit at all.
      await page.setViewportSize({ width: 320, height: 256 })
      await gotoApp(page, `/?dataset=${NOTICE_DATASET_ID}&embed=1&orbit=open&prompt=tour`)
      await page.locator('#data-notice:not(.hidden)').waitFor({ state: 'visible' })
      await page.locator('body.embed-show-chat').waitFor({ state: 'attached' })
      assert(await page.locator('#chat-panel').isHidden(), 'embed at 320x256: orbit=open should not open Orbit over the notice')
      await page.locator('#chat-trigger').click()
      await page.locator('#chat-panel').waitFor({ state: 'visible' })
      const seeded = await page.locator('#chat-input').inputValue()
      // `prompt=tour`'s text (ORBIT_PROMPT_TEMPLATES in posterDeepLinks.ts).
      assert(seeded === "I'm new here. What tour should I start with?", `embed at 320x256: the link's question should be waiting in Orbit's input, not "${seeded}"`)

      // Above a closed notice there is room for Orbit, and none once
      // the visitor opens it: Orbit gives way rather than cover the
      // text they asked to read, and focus stays on the notice.
      await page.setViewportSize({ width: 812, height: 375 })
      await gotoApp(page, `/dataset/${NOTICE_DATASET_ID}`)
      await page.locator('#data-notice:not(.hidden)').waitFor({ state: 'visible' })
      const toggle = page.locator('.data-notice-toggle')
      if ((await toggle.getAttribute('aria-expanded')) === 'true') await toggle.click()
      await page.locator('.data-notice-toggle[aria-expanded="false"]').waitFor()
      await page.locator('#chat-trigger').click()
      await page.locator('#chat-panel.chat-panel--above-notice').waitFor({ state: 'visible' })
      await toggle.focus()
      await page.keyboard.press('Enter')
      await page.locator('.data-notice-toggle[aria-expanded="true"]').waitFor()
      assert(await page.locator('#chat-panel').isHidden(), '812x375: Orbit should close when the notice opened under it leaves it no room')
      const opened = await noticeHits(page)
      assert(opened.every(h => h === 'notice'), `812x375: nothing should cover the notice the visitor opened: ${opened.join(', ')}`)
      assert(await toggle.evaluate(el => el === document.activeElement), '812x375: focus should stay on the notice\'s button')
    },
  },
  {
    // The same give-way in an embed without `chat=1`, which hides
    // Orbit's button: Orbit closes to a button it has to show, or the
    // visitor would lose Orbit and their conversation with it. The
    // memory of a met notice is kept for this check, so the second
    // load starts with the notice closed and room for Orbit above it.
    name: 'Orbit gives way to a data notice the visitor opens, in an embed too',
    fixtures: dataNoticeFixtures(catalogFixtures()),
    async run(page) {
      await page.setViewportSize({ width: 812, height: 375 })
      await gotoApp(page, `/?dataset=${NOTICE_DATASET_ID}&embed=1`)
      const toggle = page.locator('.data-notice-toggle')
      // First contact opens the notice; met, it starts closed next time.
      await page.locator('.data-notice-toggle[aria-expanded="true"]').waitFor()
      await toggle.click()
      await page.locator('.data-notice-toggle[aria-expanded="false"]').waitFor()

      await gotoApp(page, `/?dataset=${NOTICE_DATASET_ID}&embed=1&orbit=open`)
      await page.locator('.data-notice-toggle[aria-expanded="false"]').waitFor()
      await page.locator('#chat-panel.chat-panel--above-notice').waitFor({ state: 'visible' })
      assert(await page.locator('#chat-trigger').isHidden(), 'embed at 812x375: Orbit\'s button should be hidden without chat=1 while Orbit is open')
      await page.locator('#chat-input').fill('half a question')
      await toggle.focus()
      await page.keyboard.press('Enter')
      await page.locator('.data-notice-toggle[aria-expanded="true"]').waitFor()
      await page.locator('#chat-trigger').waitFor({ state: 'visible' })
      assert(await page.locator('#chat-panel').isHidden(), 'embed at 812x375: Orbit should close when the notice opened under it leaves it no room')
      const hits = await noticeHits(page)
      assert(hits.every(h => h === 'notice'), `embed at 812x375: nothing should cover the notice the visitor opened: ${hits.join(', ')}`)
      assert(await toggle.evaluate(el => el === document.activeElement), 'embed at 812x375: focus should stay on the notice\'s button')
      // Said why, since the visitor did not ask Orbit to close.
      await page.waitForFunction(() => document.getElementById('a11y-announcer')?.textContent?.includes('Orbit closed so it would not cover the data notice'))
      await page.locator('#chat-trigger').click()
      await page.locator('#chat-panel').waitFor({ state: 'visible' })
      const kept = await page.locator('#chat-input').inputValue()
      assert(kept === 'half a question', `embed at 812x375: what the visitor typed should be kept, not "${kept}"`)
    },
  },
  {
    // The transport and the Tools bar both move to clear a data notice,
    // and the Tools bar stands on the transport, so each move can land
    // one on the other: on a phone the Tools bar landed on the lifted
    // transport, and on a phone turned sideways (667 px) the transport
    // covered the end of the notice. The fixture is a picture, which
    // shows no transport, so the check shows it the way
    // `showPlaybackControls` does and asks the layout code to place it.
    name: 'the playback and Tools bars clear a data notice and each other',
    fixtures: dataNoticeFixtures(catalogFixtures()),
    async run(page) {
      for (const size of [{ width: 390, height: 844 }, { width: 667, height: 375 }, { width: 1280, height: 800 }]) {
        await page.setViewportSize(size)
        await gotoApp(page, `/dataset/${NOTICE_DATASET_ID}`)
        await page.locator('#data-notice:not(.hidden)').waitFor({ state: 'visible' })
        await page.locator('#map-controls:not(.hidden)').waitFor({ state: 'visible' })
        for (const state of ['open', 'closed']) {
          const toggle = page.locator('.data-notice-toggle')
          if ((await toggle.getAttribute('aria-expanded')) !== (state === 'open' ? 'true' : 'false')) {
            await toggle.click()
            await page.locator(`.data-notice-toggle[aria-expanded="${state === 'open'}"]`).waitFor()
          }
          await page.evaluate(() => {
            document.getElementById('playback-controls')!.classList.remove('hidden')
            window.dispatchEvent(new Event('resize'))
          })
          const where = `${size.width}x${size.height}, ${state}`
          const overlaps = await page.evaluate(() => {
            const ids = ['data-notice', 'playback-controls', 'map-controls']
            const boxes = ids.map(id => document.getElementById(id)!.getBoundingClientRect())
            const out: string[] = []
            for (let i = 0; i < ids.length; i++) {
              for (let j = i + 1; j < ids.length; j++) {
                const a = boxes[i], b = boxes[j]
                if (a.height && b.height && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top) {
                  out.push(`#${ids[i]} and #${ids[j]}`)
                }
              }
            }
            return out
          })
          assert(overlaps.length === 0, `${where}: these overlap: ${overlaps.join('; ')}`)
        }
      }
    },
  },
  {
    // A panel's dataset changes when a load starts, but its picture only
    // when the load succeeds: a failed image load leaves the old texture
    // on the globe. The notice follows the picture, so a noticed picture
    // left up by a failed load keeps its notice, and a good load that
    // replaces it takes the notice away. Unit tests cover
    // `noticesOnScreen`; this covers `main.ts` handing it the picture.
    name: 'a data notice stays while its picture does, through a failed load',
    fixtures: withFailingImage(dataNoticeFixtures(catalogFixtures())),
    async run(page) {
      await page.route(`**${FAILING_IMAGE_URL}*`, route => route.fulfill({ status: 404, body: '' }))
      await gotoApp(page, `/dataset/${NOTICE_DATASET_ID}`)
      const strip = page.locator('#data-notice')
      await page.locator('#data-notice:not(.hidden)').waitFor({ state: 'visible' })
      const loadFromCatalog = async (id: string, title: string) => {
        await page.locator('#tools-menu-browse').click()
        await page.locator('#browse-search').fill(title)
        await page.locator(`.browse-card[data-id="${id}"] .browse-card-load`).click()
      }

      await loadFromCatalog(FAILING_IMAGE_ID, 'Ocean Surface Temperature')
      await page.locator('#error-message:not(.hidden)').waitFor({ state: 'visible' })
      assert(await strip.isVisible(), 'the notice should stay while its picture is still on the globe')
      // The header names the dataset that failed, so the notice names
      // its own, to the eye as well as to a screen reader.
      const name = await page.locator('.data-notice-toggle').getAttribute('aria-label')
      assert(name?.includes('for Experimental Smoke Forecast') === true, `the notice should name its dataset, not leave it to the header: "${name}"`)
      const shown = page.locator('.data-notice-toggle .data-notice-dataset')
      assert(await shown.isVisible(), 'the notice should show its dataset on screen while the header names another')
      const shownText = await shown.innerText()
      assert(shownText.includes('for Experimental Smoke Forecast'), `the notice should show its dataset's name: "${shownText}"`)

      await loadFromCatalog('INTERNAL_OCEAN_CURRENTS', 'Ocean Surface Currents')
      // The title changes as the load starts, in the same task that puts
      // up the panel's loading cover; the cover comes down once the
      // picture is up, after the notice has been redrawn.
      await page.locator('#info-title', { hasText: 'Ocean Surface Currents' }).waitFor()
      await page.waitForFunction(() => !document.querySelector('.panel-loading:not(.hidden)'))
      assert(await strip.isHidden(), 'the notice should go once a picture without one replaces it')
    },
  },
  {
    // The banner is up on a narrow phone: its text once wrapped every
    // two words there, and its buttons have to be reachable by thumb.
    name: 'a failed load offers Try again, which loads the dataset',
    fixtures: withFailingImage(catalogFixtures()),
    async run(page) {
      let failing = true
      await page.route(`**${FAILING_IMAGE_URL}*`, route =>
        failing ? route.fulfill({ status: 404, body: '' }) : route.fulfill({ path: 'public/assets/equirect-sample.png' }))
      await page.setViewportSize({ width: 390, height: 844 })
      await gotoApp(page, `/dataset/${FAILING_IMAGE_ID}`)
      const banner = page.locator('#error-message:not(.hidden)')
      await banner.waitFor({ state: 'visible' })
      const box = await banner.boundingBox()
      assert(box !== null && box.x >= 0 && box.x + box.width <= 390, `the banner should fit the screen: ${JSON.stringify(box)}`)

      const retry = page.getByRole('button', { name: 'Try again' })
      await retry.focus()
      await page.keyboard.press('Enter')
      await banner.waitFor({ state: 'detached' })
      // It fails again: the banner is back, with focus on the button for
      // another go rather than left on the globe behind it.
      await page.waitForFunction(() => document.activeElement?.id === 'error-retry')

      failing = false
      await page.keyboard.press('Enter')
      await banner.waitFor({ state: 'detached' })
      // Focus lands on the dataset once it has loaded, so this is the
      // load finishing as well as focus not being dropped.
      await page.waitForFunction(() => ['play-btn', 'info-header'].includes(document.activeElement?.id ?? ''))
      assert(await page.locator('#error-message').isHidden(), 'the banner should stay down once the load succeeds')
    },
  },
  {
    // An iPhone can refuse to play or load a video until it is tapped. The
    // play has to happen in the click itself, which unit tests cannot show
    // for a browser: a wait before it would let the click run out.
    name: 'a video the browser wants a tap for asks for one, and plays inside it',
    fixtures: tapVideoFixtures(catalogFixtures()),
    async run(page) {
      await refuseVideoWithoutTap(page)
      await page.setViewportSize({ width: 390, height: 844 })
      await gotoApp(page, `/dataset/${TAP_VIDEO_ID}`)
      const banner = page.locator('#error-message:not(.hidden)')
      await banner.waitFor({ state: 'visible' })
      const load = page.getByRole('button', { name: 'Load video' })
      assert(await load.isVisible(), 'the banner should offer Load video')
      const plays = (): Promise<string[]> => page.evaluate(() => (window as unknown as { __plays: string[] }).__plays)
      const before = await plays()
      assert(before.length === 1 && before[0] === 'refused', `one refused play, not a second try: ${before.join(', ')}`)

      await load.click()
      await banner.waitFor({ state: 'detached' })
      // The load's own play(), which only the click's element is allowed.
      await page.waitForFunction(() => (window as unknown as { __plays: string[] }).__plays.length > 2)
      const after = (await plays()).slice(1, 3).join(', ')
      assert(after === 'in a click, allowed since', `the click's own video should be the one that loads: ${after}`)
    },
  },
  {
    // Phase 1d: the output page in an ordinary browser captions a noticed
    // dataset; in a Second Life viewer it doesn't, since the page is
    // painted onto the sphere; and a node that keeps noticed datasets off
    // its output page gets the live Earth, its media never asked for.
    // Unit tests hold each piece; this holds main.ts's wiring of them.
    name: 'the output page captions a noticed dataset, except in Second Life and on a node that refuses it',
    fixtures: outputNoticeFixtures(),
    async run(page) {
      const address = `/output/output?dataset=${NOTICE_DATASET_ID}`
      await gotoApp(page, address)
      const caption = page.locator('#output-data-notice')
      await caption.waitFor({ state: 'visible', timeout: 15_000 })
      assert((await caption.getAttribute('role')) === 'note', 'the caption should be a note')
      assert((await caption.getAttribute('lang')) === 'en', "the caption should carry the notice's language")
      const text = (await caption.textContent()) ?? ''
      assert(text.includes('RESEARCH PURPOSES ONLY') && text.includes('NO GUARANTEE'), `the caption should hold the label and the text, not "${text}"`)

      // A Second Life viewer: the same page, no caption. The caption is
      // built before the page asks for anything, so once the manifest is
      // asked for (the dataset is loading, the page is past boot), a
      // browser would have one in the page.
      const cdp = await page.context().newCDPSession(page)
      const ua = await page.evaluate(() => navigator.userAgent)
      await cdp.send('Emulation.setUserAgentOverride', { userAgent: `${ua} SecondLife/7.1.11.10000 (Second Life Release; default skin)` })
      const manifest = page.waitForRequest(req => req.url().endsWith(`/api/v1/datasets/${NOTICE_DATASET_ID}/manifest`))
      await gotoApp(page, address)
      await manifest
      assert((await page.locator('#output-data-notice').count()) === 0, 'a Second Life viewer should get no caption')
      await cdp.send('Emulation.setUserAgentOverride', { userAgent: ua })

      // A node that refuses: the record is read, the setting says refuse,
      // and the page says so and asks for nothing more. Routes added
      // later are matched first, so this answer replaces the fixture's.
      await page.route('**/api/v1/node-profile', route =>
        route.fulfill({ contentType: 'application/json', body: JSON.stringify({ profile: null, features: {}, dataNotices: { output: 'refuse' } }) }),
      )
      const asked: string[] = []
      page.on('request', req => asked.push(new URL(req.url()).pathname))
      const refused = page.waitForEvent('console', { predicate: m => m.text().includes('keeps off its output page'), timeout: 15_000 })
      await gotoApp(page, address)
      await refused
      assert(asked.includes(`/api/v1/datasets/${NOTICE_DATASET_ID}`), 'the record should be read')
      assert(!asked.includes(`/api/v1/datasets/${NOTICE_DATASET_ID}/manifest`), 'a refused dataset should not have its manifest read')
      assert(await page.locator('#output-data-notice').isHidden(), 'a refused dataset should leave no caption')
    },
  },
  {
    name: 'catalog Timeline exposes the current-event legend',
    async run(page) {
      // The catalog Timeline ships an amber "current event" legend swatch
      // as the user-visible affordance for the event overlays. The swatch
      // is static markup, so asserting it is data-independent.
      //
      // The equivalent MAP-view assertion used to live here too, but the
      // map view lazy-loads the heavy MapLibre chunk before its toolbar
      // (legend) mounts, so on a cold CI runner it occasionally tailed
      // past the wait and flaked this gating check. The map legend swatch
      // is now covered deterministically by the catalogMapUI unit test
      // (`browse-map-legend-dot-event`), and the map view's *mount* is
      // already covered by the "view-mode navigation mounts each surface"
      // check — so the flaky live-map wait was pure redundancy.
      await gotoApp(page, '/?catalog=true')
      await page.locator('#browse-overlay').waitFor({ state: 'visible' })
      await page.locator('#browse-toolbar').waitFor({ state: 'visible' })

      await page.locator('#browse-view-mode [data-view-mode="timeline"]').click()
      await page.locator('#browse-timeline:not(.hidden)').waitFor()
      await page.locator('.browse-timeline-legend-dot-event').first().waitFor({ timeout: 30_000 })
    },
  },
  {
    name: 'publisher conflicts stay visible without losing draft edits',
    fixtures: publisherConflictFixtures(),
    async run(page) {
      await gotoApp(page, '/publish/datasets/new')
      await page.locator('#dataset-title').fill('Unsaved ocean observations')
      await page.locator('#dataset-title').blur()
      await page.locator('.publisher-form-nav-link[data-section="ds-section-timespace"]').click()
      await page.locator('.publisher-dataset-form-header-actions .publisher-button-primary').click()
      const summary = page.locator('.publisher-form-error-summary')
      await summary.waitFor({ state: 'visible' })
      assert((await summary.textContent())?.includes('Reload and retry.'), 'conflict message must be visible')
      assert(await summary.evaluate(node => document.activeElement === node), 'error summary must receive focus')
      assert(await page.locator('[aria-current="step"]').getAttribute('data-section') === 'ds-section-timespace', 'unknown errors must not move the stepper')
      assert(await page.locator('#dataset-title').inputValue() === 'Unsaved ocean observations', 'unsaved edits must survive a conflict')
    },
  },
  {
    name: 'publisher data-encoded controls gate the upload',
    fixtures: publisherFixtures({ admin: true }),
    async run(page) {
      await gotoApp(page, '/publish/datasets/new')
      await page.locator('#publisher-root .publisher-sidebar').waitFor({ state: 'visible' })
      await page
        .locator('.publisher-form-nav-link[data-section="ds-section-media"]')
        .click()
      // Off by default, and the sidecar field does not exist yet.
      const scale = page.locator('#dataset-color-scale')
      await page.locator('#dataset-data-encoded').waitFor({ state: 'visible' })
      if (await scale.count()) throw new Error('colour-scale field shown before the mode was enabled')
      await page.locator('#dataset-data-encoded').check()
      await scale.waitFor({ state: 'visible' })
      // The interaction that actually matters: with the mode on and no
      // readable sidecar, the uploader must not be mounted. Bytes
      // uploaded here would transcode as a picture and lose the values
      // the row would then claim to carry.
      if (await page.locator('.publisher-form-data-upload .publisher-asset-uploader').count()) {
        throw new Error('asset uploader mounted while the colour scale was missing')
      }
      await scale.fill(JSON.stringify({
        stops: [{ t: 0, rgba: [0, 0, 0, 0] }, { t: 1, rgba: [255, 255, 255, 255] }],
        vmin: -35, vmax: 78.025, units: 'dBZ', dataMinLuma: 8,
      }))
      // `fill()` emits `input` but does not blur, and the form
      // reconciles the upload gate on `change` — re-rendering per
      // keystroke would move focus out of the field mid-paste. Blur
      // explicitly, which is what a publisher leaving the field does.
      await scale.blur()
      await page.locator('.publisher-form-data-upload .publisher-asset-uploader').waitFor({ state: 'visible', timeout: 15_000 })
    },
  },
  {
    name: 'publisher 3D volume step checks as typed and keeps the atlas link reachable',
    fixtures: publisherVolumeFixtures(),
    async run(page) {
      await gotoApp(page, `/publish/datasets/${VOLUME_DATASET_ID}/edit`)
      await page.locator('#publisher-root .publisher-sidebar').waitFor({ state: 'visible' })
      await page.locator('.publisher-form-nav-link[data-section="ds-section-volume"]').click()
      await page.locator('#ds-section-volume .publisher-volume-plan-rows').waitFor({ state: 'visible', timeout: 15_000 })
      const link = page.locator('.publisher-volume-atlas-link')
      await link.waitFor({ state: 'visible' })
      // A codec viewers cannot decode is named as it is left.
      const codec = page.locator('#dataset-volume-codec')
      await codec.fill('vp09.00.10.08')
      await page.locator('#dataset-volume-codec-status', { hasText: 'H.264' }).waitFor({ timeout: 5_000 })
      // Leaving the field repaints the card; Shift+Tab must still land
      // on the link above it, which an earlier build rebuilt under the
      // keystroke, dropping focus on the page.
      await codec.focus()
      await page.keyboard.press('Shift+Tab')
      assert(
        await link.evaluate(node => document.activeElement === node),
        'Shift+Tab from the codec field must reach the atlas link after an edit',
      )
      assert(
        (await page.locator('#dataset-volume-codec').getAttribute('aria-invalid')) === 'true',
        'a codec the form refuses must be marked invalid',
      )
    },
  },
  {
    name: 'publisher datasets page renders populated content',
    fixtures: publisherFixtures({ admin: true }),
    async run(page) {
      await gotoApp(page, '/publish/datasets')
      await page.locator('#publisher-root .publisher-sidebar').waitFor({ state: 'visible' })
      await page
        .locator('#publisher-root', { hasText: 'Global Sea Surface Temperature' })
        .waitFor({ timeout: 15_000 })
    },
  },
  {
    name: 'publisher events review queue renders proposed events + links',
    fixtures: publisherFixtures({ admin: true }),
    async run(page) {
      await gotoApp(page, '/publish/events')
      await page.locator('#publisher-root .publisher-sidebar').waitFor({ state: 'visible' })
      // Direction A master–detail: the queue (left) lists events; the
      // first auto-selects into the detail (right).
      //
      // 30s rather than the 15s its siblings use, matching the timeline
      // legend check above. This is the slowest publisher surface to
      // first paint: the queue appears only after the lazy portal chunk
      // loads and then three *serialized* round trips complete
      // (`fetchFeatures` → `me` → the events read), where the datasets
      // check next to it needs one. It timed out once in CI at 15s and
      // passed the re-run in 5.2s, so the render is fine and the budget
      // was simply the same one given to a much shorter chain.
      await page.locator('.publisher-events-queue-list').first().waitFor({ timeout: 30_000 })
      await page
        .locator('.publisher-events-detail-title', { hasText: 'Hurricane Lena makes landfall' })
        .first()
        .waitFor()
      // The dataset pairing rows render in the detail, each with a Match Badge.
      const pairings = page.locator('.publisher-events-pairing')
      assert((await pairings.count()) >= 1, 'detail should render at least one dataset pairing')
      assert(
        (await page.locator('.publisher-events-match-badge').count()) >= 1,
        'each pairing should render a Match Badge',
      )
      // Selecting the AI-enriched fixture event surfaces the slice-C
      // "AI-inferred" provenance badge in the meta strip.
      await page
        .locator('.publisher-events-queue-row', { hasText: 'wildfire smoke' })
        .first()
        .click()
      await page.locator('.publisher-events-inferred-badge').first().waitFor({ timeout: 5_000 })
      // The pairings toolbar exposes the one-shot Generate-tour action
      // (event + vetted pairings → editable draft tour).
      await page.locator('.publisher-events-tour-btn').first().waitFor({ timeout: 5_000 })
      // The status filter row lets a curator reach reviewed events.
      const filters = page.locator('.publisher-events-filters button')
      assert((await filters.count()) >= 5, 'queue header should expose the status filter (incl. All)')
      // Search narrows the loaded queue client-side and the count says
      // so; Clear brings the whole bucket back.
      await page.locator('.publisher-events-query-input').fill('hurricane')
      await page.locator('.publisher-events-query-count', { hasText: '1 of 2' }).waitFor({ timeout: 5_000 })
      assert(
        (await page.locator('.publisher-events-queue-row').count()) === 1,
        'search should narrow the queue to the one matching event',
      )
      await page.locator('.publisher-events-query-clear').click()
      await page.locator('.publisher-events-query-count', { hasText: '2 events' }).waitFor({ timeout: 5_000 })
      // The authoring toolbar exposes Refresh + New event; clicking New
      // opens the Direction-D drawer (compose + search/pair datasets).
      const toolbarButtons = page.locator('.publisher-events-toolbar button')
      assert((await toolbarButtons.count()) >= 2, 'queue header should expose the Refresh + New-event actions')
      await toolbarButtons.nth(1).click()
      await page.locator('.publisher-events-drawer').first().waitFor({ timeout: 5_000 })
      await page.locator('.publisher-events-drawer-pair').first().waitFor({ timeout: 5_000 })
    },
  },
  {
    name: 'publisher node-profile form renders populated and pre-filled',
    fixtures: publisherFixtures({ admin: true }),
    async run(page) {
      await gotoApp(page, '/publish/node-profile')
      await page.locator('#publisher-root .publisher-sidebar').waitFor({ state: 'visible' })
      const org = page.locator('#nodeprofile-org')
      await org.waitFor({ timeout: 15_000 })
      assert(
        (await org.inputValue()) === 'Coastal Science Center',
        'org-name input should pre-fill from the stored profile',
      )
      assert(
        (await page.locator('.publisher-nodeprofile-link-row').count()) >= 1,
        'stored links should render as editable rows',
      )
    },
  },
  {
    name: 'publisher Orbit places card: refuses a bad address, adds a place and shows its key once',
    fixtures: [
      {
        url: '/api/v1/publish/orbit-places',
        method: 'POST',
        status: 201,
        json: {
          place: {
            id: '01JORBPLACE00000000000003', name: 'Helix globe', kind: 'key', origin: null, keyHint: 'wxyz',
            dailyLimit: 1000, enabled: true, today: { neurons: 0, questions: 0 },
          },
          key: 'tvo_shown-once-wxyz',
        },
      },
      ...publisherFixtures({ admin: true }),
    ],
    async run(page) {
      await gotoApp(page, '/publish/node-profile')
      const card = page.locator('.publisher-orbit-places')
      await card.waitFor({ timeout: 15_000 })
      assert((await card.locator('.publisher-orbit-places-item').count()) === 2, 'the stored places should be listed')
      await card.getByRole('textbox', { name: 'Name' }).fill('Helix globe')
      const address = card.getByRole('textbox', { name: 'Website address' })
      await address.fill('https://*.example.org')
      const add = card.getByRole('button', { name: 'Add place' })
      await add.click()
      assert((await address.getAttribute('aria-invalid')) === 'true', 'a wildcard address should be refused inline')
      await card.locator('input[type="radio"][value="key"]').check()
      assert(!(await address.isVisible()), 'a place with a key has no address to enter')
      await add.click()
      const key = card.locator('.publisher-orbit-places-key')
      await key.waitFor({ timeout: 5_000 })
      assert((await key.locator('input').inputValue()) === 'tvo_shown-once-wxyz', 'the new key should be shown')
      await key.getByRole('button', { name: 'I saved it' }).click()
      assert(!(await card.innerHTML()).includes('tvo_'), 'the key should be gone from the page')
    },
  },
  {
    name: 'publisher Embedding card: the list posture edits sites and refuses a bad one inline',
    fixtures: publisherFixtures({ admin: true }),
    async run(page) {
      await gotoApp(page, '/publish/node-profile')
      const card = page.locator('.publisher-nodeprofile-embedding')
      await card.waitFor({ timeout: 15_000 })
      const inputs = card.locator('.publisher-nodeprofile-embed-input')
      assert((await inputs.count()) === 2, 'the stored list should pre-fill one row per site')
      assert(
        await card.locator('input[type="radio"][value="list"]').isChecked(),
        'the stored posture should be selected',
      )
      // A bad site is refused inline before any request.
      await inputs.nth(1).fill('http://coastal.example.org/')
      await card.getByRole('button', { name: 'Save embedding' }).click()
      await card.locator('.publisher-nodeprofile-embed-error:not([hidden])').first().waitFor({ timeout: 5_000 })
      assert(
        (await inputs.nth(1).getAttribute('aria-invalid')) === 'true',
        'the refused row should be marked invalid',
      )
      // Choosing "No other site" hides the list.
      await card.locator('input[type="radio"][value="self"]').check()
      await card.locator('.publisher-nodeprofile-embed-origins').waitFor({ state: 'hidden', timeout: 5_000 })
    },
  },
  {
    name: 'publisher dataset form: choosing a data notice shows it in the preview',
    fixtures: publisherFixtures({ admin: true }),
    async run(page) {
      await gotoApp(page, '/publish/datasets/new')
      await page.locator('#publisher-root .publisher-sidebar').waitFor({ state: 'visible' })
      await page.locator('.publisher-form-nav-link[data-section="ds-section-licensing"]').click()
      const select = page.locator('#dataset-data-notice')
      await select.waitFor({ state: 'visible', timeout: 15_000 })
      const section = page.locator('#ds-section-licensing')
      const strip = section.locator('.publisher-notice-preview')
      // A new dataset starts on the node's default notice, previewed as
      // the public app's own strip draws it.
      assert((await select.inputValue()) === DATA_NOTICE_ID, 'a new dataset should start on the default notice')
      await strip.getByText('RESEARCH PURPOSES ONLY').first().waitFor({ timeout: 5_000 })
      // No notice: the strip gives way to the words saying so.
      await select.selectOption('none')
      await section.getByText('Visitors see no notice on this dataset.').waitFor({ timeout: 5_000 })
      assert((await strip.count()) === 0 || !(await strip.isVisible()), 'No notice should preview no strip')
      // Choosing the notice again previews it again.
      await select.selectOption(DATA_NOTICE_ID)
      await section.locator('.publisher-notice-preview').getByText('RESEARCH PURPOSES ONLY').first().waitFor({ timeout: 5_000 })
    },
  },
  {
    name: 'publisher Data notices card: assign from the drawer, then open the filtered list from the usage link',
    fixtures: publisherFixtures({ admin: true }),
    async run(page) {
      await gotoApp(page, '/publish/node-profile')
      const card = page.locator('.publisher-nodeprofile-notices')
      const entry = card.locator(`[data-notice-id="${DATA_NOTICE_ID}"]`)
      await entry.waitFor({ timeout: 15_000 })
      // The drawer opens inside the entry, focused on its heading, and
      // lists only the undecided datasets until told otherwise.
      const open = entry.getByRole('button', { name: 'Assign to datasets…' })
      await open.click()
      assert((await open.getAttribute('aria-expanded')) === 'true', 'the drawer button should say it is open')
      const drawer = entry.locator('[id$="-drawer"]')
      await drawer.locator('input[type="search"]').waitFor()
      const focusedHeading = await page.evaluate(() => document.activeElement?.id ?? '')
      assert(focusedHeading.endsWith('-drawer-heading'), `focus should land on the drawer's heading, not ${focusedHeading}`)
      const picks = drawer.locator('input[type="checkbox"][id*="-pick-"]')
      await picks.first().waitFor({ timeout: 10_000 })
      const assign = drawer.locator('.publisher-nodeprofile-notice-assign')
      assert((await assign.getAttribute('aria-disabled')) === 'true', 'Assign should wait for a pick')
      await picks.first().check()
      await assign.click()
      await card.getByRole('status').filter({ hasText: 'Assigned to 1 dataset.' }).waitFor({ timeout: 5_000 })
      await drawer.waitFor({ state: 'detached', timeout: 5_000 })
      // The usage count opens the datasets list filtered to the notice,
      // every lifecycle under All, with the column naming it. The
      // fixture answers every list alike, so the request is what proves
      // the filter reached the server.
      const filtered = page.waitForRequest(req => {
        const url = new URL(req.url())
        return url.pathname === '/api/v1/publish/datasets' && url.searchParams.get('notice') === DATA_NOTICE_ID
      })
      await entry.getByRole('link', { name: 'Assigned to 2 datasets' }).click()
      await page.waitForURL(url => url.pathname === '/publish/datasets' && url.searchParams.get('notice') === DATA_NOTICE_ID)
      const listed = new URL((await filtered).url())
      assert(!listed.searchParams.has('status'), 'a notice filter alone should ask for every lifecycle')
      const filter = page.locator('#publisher-datasets-notice-filter')
      await filter.waitFor({ timeout: 15_000 })
      assert((await filter.inputValue()) === DATA_NOTICE_ID, 'the filter should show the notice the link named')
      const active = page.locator('.publisher-tab-active')
      assert((await active.textContent()) === 'All', 'a notice filter alone should list every lifecycle')
      await page.locator('.publisher-cell-notice', { hasText: 'RESEARCH PURPOSES ONLY' }).first().waitFor()
      // Another filter applies on its button, and focus comes back to it.
      await filter.selectOption('undecided')
      assert(new URL(page.url()).searchParams.get('notice') === DATA_NOTICE_ID, 'choosing an option alone should not reload the list')
      await page.locator('#publisher-datasets-notice-apply').click()
      await page.waitForURL(url => url.searchParams.get('notice') === 'undecided')
      await page.waitForFunction(() => document.activeElement?.id === 'publisher-datasets-notice-filter', null, { timeout: 5_000 })
    },
  },
  {
    name: 'blog editor renders grounding pickers + Generate; public post renders sanitized markdown',
    fixtures: [...publisherFixtures({ admin: true }), ...blogPublicFixtures()],
    async run(page) {
      // Authoring: the editor is a tabbed stepper (Content / Sources /
      // Media / AI draft). Content is the default tab; the picker,
      // Media grid, and Generate live behind their tabs, so open each
      // before asserting on it.
      await gotoApp(page, '/publish/blog/new')
      await page.locator('#publisher-root .publisher-sidebar').waitFor({ state: 'visible' })
      await page.locator('#blog-title').waitFor({ timeout: 15_000 })
      // Sources tab — the dataset picker enables once the catalog loads.
      await page.locator('.publisher-form-nav-link[data-section="blog-sources"]').click()
      await page.locator('#publisher-root input[type="search"]:not([disabled])').first().waitFor({ timeout: 10_000 })
      // Media tab — the cover picker + suggestion grid (empty until an
      // event is cited, so it shows the "cite an event" hint here).
      await page.locator('.publisher-form-nav-link[data-section="blog-media"]').click()
      await page.locator('.publisher-blog-media-grid').waitFor()
      // AI draft tab — the Generate control.
      await page.locator('.publisher-form-nav-link[data-section="blog-aidraft"]').click()
      await page.locator('.publisher-blog-generate-btn').waitFor()

      // Public: the post page renders the sanitized body, the dataset
      // deep link, and the event citation.
      await gotoApp(page, '/blog/city-lights-spread')
      await page.locator('.blog-post-body h2').waitFor({ timeout: 15_000 })
      const explore = page.locator('.blog-post-explore-list a').first()
      assert(
        (await explore.getAttribute('href')) === '/dataset/01HXDS0000000000000000000A',
        'cited dataset should deep-link into the globe',
      )
      await page.locator('.blog-post-citation a').waitFor()
    },
  },
  {
    name: 'publisher feeds console renders connectors + preset gallery',
    fixtures: publisherFixtures({ admin: true }),
    async run(page) {
      await gotoApp(page, '/publish/feeds')
      await page.locator('#publisher-root .publisher-sidebar').waitFor({ state: 'visible' })
      // The registered connectors render with state dots + bookkeeping.
      await page
        .locator('.publisher-feeds-row', { hasText: 'NASA EONET' })
        .first()
        .waitFor({ timeout: 15_000 })
      assert(
        (await page.locator('.publisher-feeds-dot-off').count()) >= 1,
        'the paused fixture connector should render a paused dot',
      )
      // The curated preset gallery renders grouped suggestions; the
      // already-registered EONET preset shows as added (disabled).
      const presets = page.locator('.publisher-feeds-preset')
      assert((await presets.count()) >= 10, 'the preset gallery should list the curated feeds')
      assert(
        (await page.locator('.publisher-feeds-preset button[disabled]').count()) >= 1,
        'an already-registered preset should show as added',
      )
      // The bring-your-own form is present.
      await page.locator('#feeds-custom-url').waitFor()
      // Preview dry-runs the feed and lists the latest mapped items
      // inline (fixture-backed `/feeds/preview` response).
      await page
        .locator('.publisher-feeds-row', { hasText: 'NASA EONET' })
        .locator('button[aria-expanded]')
        .first()
        .click()
      await page.locator('.publisher-feeds-preview-item').first().waitFor({ timeout: 5_000 })
      assert(
        (await page.locator('.publisher-feeds-preview-item').count()) >= 3,
        'the feed preview should list the fixture items',
      )
      // The admin-only re-score card is present and enabled. It is the
      // only way an operator recovers scores after a scoring change,
      // so its absence from this page is a regression worth catching
      // here rather than the next time the matcher changes.
      const rematch = page.locator('#feeds-rematch-run')
      await rematch.waitFor({ timeout: 5_000 })
      assert(await rematch.isEnabled(), 'the re-score button should start enabled')
    },
  },
  {
    name: 'workflow template picker fills the drought recall pipeline',
    fixtures: publisherFixtures(),
    async run(page) {
      await gotoApp(page, '/publish/workflows/new')
      await page.locator('#publisher-root .publisher-sidebar').waitFor({ state: 'visible' })

      // Pick the curated drought template via the template <select>,
      // identified by its option value (the visible label is i18n).
      const templatePicker = page.locator('select', {
        has: page.locator('option[value="ftp-frames-sos"]'),
      })
      await templatePicker.waitFor({ state: 'visible' })
      await templatePicker.selectOption('ftp-frames-sos')

      // The pipeline textarea (first of the two) now holds the
      // recall-enabled drought pipeline: a basemap pad-missing stage
      // and NO compose-video (it publishes frames, not an MP4).
      const pipeline = page.locator('.publisher-form-textarea').first()
      const yaml = await pipeline.inputValue()
      assert(yaml.includes('command: pad-missing'), 'pipeline should include the pad-missing stage')
      assert(
        yaml.includes('fill-mode: basemap'),
        'drought pad-missing should fill gaps from the basemap',
      )
      assert(
        !yaml.includes('compose-video'),
        'recall-enabled drought template should not compose a video',
      )

      // The metadata template textarea (the second) is seeded too.
      const meta = page.locator('.publisher-form-textarea').nth(1)
      assert(
        (await meta.inputValue()).includes('{{data_start}}'),
        'metadata template should be seeded with the data-range placeholders',
      )
    },
  },
  {
    name: 'globe-thumbnail generator renders a preview and re-renders on rotation',
    fixtures: publisherFixtures(),
    async run(page) {
      await gotoApp(page, '/publish/datasets/01HEXAMPLEDATASET00000001/edit')
      await page.locator('#publisher-root .publisher-sidebar').waitFor({ state: 'visible' })
      // The dataset form is a stepper — open the Media section (where
      // the thumbnail uploader lives) before interacting with it.
      await page.locator('.publisher-form-nav-link[data-section="ds-section-media"]').click()
      // The thumbnail uploader's globe-thumbnail generator block.
      await page
        .locator('.publisher-asset-uploader-generate')
        .first()
        .waitFor({ timeout: 15_000 })
      // Pick a 2:1 equirectangular frame; the in-browser WebGL globe
      // render must produce a preview.
      await page
        .locator('input[type="file"][id^="dataset-asset-generate-"]')
        .first()
        .setInputFiles('scripts/screenshots/fixtures/equirect-sample.png')
      const preview = page.locator('.publisher-asset-uploader-generate-preview')
      await preview.waitFor({ state: 'visible', timeout: 20_000 })
      const before = await preview.getAttribute('src')
      assert(
        !!before && before.startsWith('blob:'),
        'generated preview should be a blob-URL image',
      )
      // Rotating must re-render: moving the longitude slider swaps the
      // preview to a freshly captured image (a new object URL).
      await page
        .locator('input[type="range"][id$="-lon"]')
        .evaluate((el: HTMLInputElement) => {
          el.value = '120'
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new Event('change', { bubbles: true }))
        })
      await page.waitForFunction(
        (prev) => {
          const img = document.querySelector('.publisher-asset-uploader-generate-preview')
          return img instanceof HTMLImageElement && img.getAttribute('src') !== prev
        },
        before,
        { timeout: 20_000 },
      )
    },
  },
]

async function runCheck(browser: Browser, check: Check): Promise<SmokeResult> {
  try {
    await withScenePage(browser, { viewport: VIEWPORT, baseURL: BASE_URL }, async (page) => {
      const signals = attachSignalCollectors(page)
      if (check.fixtures) await installFixtures(page, check.fixtures)
      await check.run(page)
      // An uncaught page error (a real JS exception) fails the check even
      // when the assertions passed. We deliberately do NOT gate on
      // `console` errors: the browser logs every failed resource load
      // (map tiles, GIBS imagery, external CDNs) as a console error, so
      // gating on them would make this job flaky on transient
      // network/CDN/cert issues. Those are captured as failedRequests /
      // badResponses signals in the advisory report instead.
      assert(
        signals.signals.pageErrors.length === 0,
        `uncaught page error(s): ${signals.signals.pageErrors.join('; ')}`,
      )
    })
    return { name: check.name, ok: true }
  } catch (err) {
    return {
      name: check.name,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

async function run(): Promise<void> {
  // eslint-disable-next-line no-console
  console.log(`Running ${checks.length} smoke check(s) against ${BASE_URL}`)
  const browser = await launchBrowser()
  const results: SmokeResult[] = []
  try {
    for (const check of checks) {
      const result = await runCheck(browser, check)
      results.push(result)
      // eslint-disable-next-line no-console
      console.log(
        result.ok ? `✓ ${result.name}` : `✗ ${result.name}\n    ${result.error}`,
      )
    }
  } finally {
    await browser.close()
  }

  const summary = summarizeSmoke(results)
  // eslint-disable-next-line no-console
  console.log(`\n${summary.passed} passed, ${summary.failed} failed.`)
  if (!summary.ok) process.exitCode = 1
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  run().catch((err) => {
    if (err instanceof Error) {
      console.error(err.message)
      process.exit(1)
    }
    throw err
  })
}

export { run }

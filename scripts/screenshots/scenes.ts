// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Scene manifest for the Weblate screenshot pipeline.
 *
 * This is the one artifact a human maintains. Each scene is a stable
 * name plus an async `setup()` that drives the running app to a state
 * worth screenshotting. The capturer
 * (`scripts/screenshots/capture.ts`) handles the rest: it resets the
 * key trace, runs `setup()`, reads which i18n keys the scene
 * rendered (`window.__i18nTrace`), and screenshots the viewport.
 *
 * Keep scenes coarse — one per meaningful UI surface, ~15–30 total
 * at full coverage. The string→screenshot association falls out of
 * the capture automatically (via the `VITE_I18N_TRACE` hook in
 * `src/i18n/screenshotTrace.ts`); you never list individual keys
 * here.
 *
 * Prefer stable `#id` / role / text selectors over brittle CSS so a
 * styling change doesn't silently break a scene — and when a
 * selector *does* go stale, the capture step fails loudly in CI
 * rather than uploading a blank image.
 *
 * This is the **starter** set (phase S3). Broaden it to the full
 * high-traffic surface in S6. See
 * `docs/WEBLATE_SCREENSHOT_SYNC_PLAN.md`.
 */

import type { Page } from 'playwright'

import { gotoApp } from './core/browser'
import type { FixtureRule } from './core/fixtures'
import type { ExpectedBadResponse } from './core/signals'
import type { Box } from './core/types'
import { analyticsFixtures, feedbackFixtures } from './fixtures/admin'
import {
  NOTICE_DATASET_ID,
  NOTICE_TOUR_ID,
  catalogReportFixtures,
  dataNoticeFixtures,
  orbitNoticeFixtures,
  outputNoticeFixtures,
} from './fixtures/catalog'
import {
  blogPublicFixtures,
  publisherConflictFixtures,
  publisherFixtures,
  publisherVolumeFixtures,
  VOLUME_DATASET_ID,
} from './fixtures/publisher'

export interface Scene {
  /** Stable id — used as the screenshot filename and Weblate name. */
  name: string
  /** Human-readable note for the manifest reviewer. */
  description: string
  /** Drive the app to the state to capture. */
  setup: (page: Page) => Promise<void>
  /**
   * Optional selector for a single element to *additionally* capture as
   * a tightly-cropped PNG (`<scene>-<viewport>-crop.png`), alongside the
   * full-viewport shot. Use it to make a component the focus of the
   * report — a panel / popover / form — when the full viewport is mostly
   * context. The report capturer crops to this element's bounding box;
   * the Weblate capturer ignores it. The full shot is always captured.
   */
  crop?: string
  /**
   * Opt this scene out of the Weblate string-screenshot capturer
   * (`capture.ts`) — it is still captured by the report capturer.
   *
   * Use for scenes whose heavy WebGL rendering (the globe) destabilizes
   * the Weblate capturer's long-lived shared browser: that capturer
   * takes *full-page* screenshots, and the globe's GPU pressure makes
   * the *following* scenes' captures fail with Chromium's "Unable to
   * capture screenshot". The report capturer is unaffected — it takes
   * viewport screenshots and masks the globe (`#map-grid`).
   */
  skipWeblate?: boolean
  /**
   * Selectors for non-deterministic regions to mask out of the visual
   * regression diff (the WebGL globe, MapLibre tiles, a force-directed
   * graph). Consumed by the report capturer's `screenshot({ mask })`;
   * the Weblate capturer ignores it (translators want to see the
   * content). See `docs/VISUAL_REPORT_PLAN.md`.
   */
  masks?: string[]
  /**
   * `/api/**` route-stub fixtures installed before `setup()` so
   * data-backed surfaces (publisher / admin) render populated views
   * instead of a "Loading…" state. See `core/fixtures.ts` and
   * `fixtures/publisher.ts` (Phase V7).
   */
  fixtures?: FixtureRule[]
  /**
   * Minimum viewport width (CSS px) this scene applies to. The report
   * capturer *skips* (does not fail) the scene at narrower viewports —
   * used for surfaces the product itself hides on small screens, e.g.
   * the Graph / Timeline views, whose toggles are absent under the app's
   * `(max-width: 768px) and (orientation: portrait)` gate. Omit to
   * capture at every viewport.
   */
  minWidth?: number
  /**
   * This scene's state is *forced* by fixtures (an empty list, a 500
   * error) and cannot be reproduced against a real backend. The report
   * capturer skips it when fixtures are disabled (the authenticated live
   * deploy-report run), where it would otherwise hang waiting for a state
   * the live data never reaches. The Weblate capturer always runs it (it
   * is always local + stubbed).
   */
  requiresFixtures?: boolean
  /**
   * Bad responses this scene is *supposed* to provoke.
   *
   * A scene that exists to capture a failure surface stubs the failure
   * deliberately, and the report would otherwise badge it forever —
   * which is how a badge stops being read. Declaring the expectation
   * keeps the badge meaningful and keeps the scene honest: a *different*
   * endpoint failing, or the same one failing with a different code,
   * still reports.
   */
  expectedBadResponses?: ExpectedBadResponse[]
}

/** Open the catalog landing surface (the Browse overlay). */
async function openCatalog(page: Page): Promise<void> {
  await gotoApp(page, '/?catalog=true')
  await page.locator('#browse-overlay').waitFor({ state: 'visible' })
  // Let the filter rail / grid paint before keys are read.
  await page.locator('#browse-toolbar').waitFor({ state: 'visible' })
}

/**
 * Open a publisher-portal route.
 *
 * The portal lives behind Cloudflare Access with a Pages-Functions
 * API backend — neither exists against a local dev server. What
 * *does* render without a backend is the part translators most need
 * context for: the sidebar + section nav, page headings, and (for
 * the static-form pages) field labels/placeholders. Every page
 * mounts its chrome synchronously before fetching data.
 *
 * Scenes that set `fixtures` (Phase V7) stub `/api/**` with
 * `installFixtures` *before* this navigates, so the data-backed
 * list/detail/admin pages render *populated* views instead of the
 * "Loading…" state they show without a backend. Scenes without fixtures
 * still capture the chrome + nav strings (already more context than an
 * empty Weblate screenshot field).
 */
async function openPublish(page: Page, path: string): Promise<void> {
  await gotoApp(page, path)
  await page.locator('#publisher-root .publisher-sidebar').waitFor({ state: 'visible' })
}

/**
 * Open the globe (Sphere) view with no dataset loaded.
 *
 * The desktop landing auto-opens the Browse overlay over the globe once
 * the catalog data renders (a few seconds in); narrow viewports land on
 * the globe with the overlay closed. We dismiss it on desktop so the
 * Tools bar (and the playback transport / info panel) behind it is
 * reachable. We deliberately do *not* load a dataset: dataset imagery is
 * fetched from external tile/video hosts that aren't reachable in the
 * offline CI capture, so the info-panel / playback surfaces (which only
 * appear once a dataset loads) are out of scope here and would hang. The
 * chrome that renders without a dataset — the Tools bar and its popover
 * — is the target.
 */
async function openGlobe(page: Page): Promise<void> {
  await gotoApp(page, '/')
  const overlay = page.locator('#browse-overlay')
  const close = page.locator('#browse-close')
  // Only the desktop landing auto-opens the overlay (mirrors the app's
  // 769px breakpoint used by the Graph/Timeline scenes' `minWidth`). On
  // desktop, wait for it to open, then click close until it reports
  // hidden — its close handler can wire a beat after the button paints,
  // so a single early click sometimes misses, leaving the overlay
  // intercepting clicks on the Tools bar behind it (`.hidden` =>
  // display:none).
  const viewportWidth = page.viewportSize()?.width ?? 0
  if (viewportWidth >= 769) {
    await overlay.waitFor({ state: 'visible', timeout: 15000 })
    let hidden = false
    for (let i = 0; i < 8 && !hidden; i++) {
      await close.click().catch(() => {})
      hidden = await overlay
        .waitFor({ state: 'hidden', timeout: 750 })
        .then(() => true)
        .catch(() => false)
    }
    // Fail loudly rather than proceeding with the overlay still up — it
    // would intercept clicks on the Tools bar and surface as an opaque
    // click-timeout deep in the scene's setup.
    if (!hidden) {
      throw new Error(
        'openGlobe: Browse overlay did not close after retries — it would ' +
          'intercept clicks on the Tools bar.',
      )
    }
  }
  await page.locator('#tools-menu-toggle').waitFor({ state: 'visible' })
}

/**
 * Load the data-encoded fixture dataset onto the globe from the browse
 * overlay, and wait for its colorbar to mount.
 *
 * Goes through the real browse card rather than a deep link so the
 * scene exercises the path a viewer actually takes — and so a
 * regression in `refreshPanelLegends` (which decides colorbar vs.
 * legend image) is what fails, rather than being bypassed.
 */
async function openDataEncodedDataset(page: Page): Promise<void> {
  await page.locator('#browse-search').fill('smoke')
  const card = page.locator('.browse-card').first()
  await card.waitFor({ state: 'visible' })
  // The card's own Load button, not the card: clicking the card body
  // opens its detail rather than loading the dataset, which leaves the
  // browse overlay up and no globe behind it.
  await card.locator('.browse-card-load').click()
  await page.locator('.panel-colorbar').first().waitFor({ state: 'visible' })
}

/**
 * Open a dataset carrying a data notice by its address, as a direct
 * link does, and wait for the strip. Each scene's context is new, so
 * this is first contact: the strip opens by itself.
 */
async function openNoticedDataset(page: Page, path = `/dataset/${NOTICE_DATASET_ID}`): Promise<void> {
  await gotoApp(page, path)
  await page.locator('#data-notice:not(.hidden)').waitFor({ state: 'visible' })
}

/**
 * Pick a point on `canvas` at the given fractions, moved clear of a
 * fixed overlay panel if it would otherwise land on it.
 *
 * Exported for tests: a click that lands on a panel instead of the map
 * fails as a bare 30-second `waitFor` timeout on whatever the map was
 * supposed to produce, which says nothing about the cause. That is not
 * hypothetical — see `analyze-panel`, where it broke one viewport for
 * a week and froze the whole repository's visual baseline.
 *
 * A point that would not land on the panel is returned untouched, so a
 * layout the panel does not cover is unaffected pixel for pixel. Only
 * one that would land on it takes `fy` of the clear strip above the
 * panel instead. Only the strip *above* is used: these panels anchor
 * to the bottom edge, so below is where there is nothing.
 *
 * "Would land on it" tests both axes. Testing x alone is not a
 * conservative approximation of that — it moves points that share the
 * panel's columns while sitting well above its top edge, which for a
 * bottom-anchored panel is most of the canvas above it.
 */
export function pointClearOfPanel(
  canvas: Box,
  panel: Box | null,
  fx: number,
  fy: number,
  minClear = 120,
): { x: number; y: number } {
  const x = canvas.x + canvas.width * fx
  const y = canvas.y + canvas.height * fy
  if (panel === null) return { x, y }

  const onPanel =
    x >= panel.x && x <= panel.x + panel.width &&
    y >= panel.y && y <= panel.y + panel.height
  if (!onPanel) return { x, y }

  const clear = panel.y - canvas.y
  if (clear < minClear) {
    throw new Error(
      `pointClearOfPanel: only ${Math.round(clear)}px of canvas is clear of the ` +
        `panel (need ${minClear}px). The panel has grown or the viewport has ` +
        'shrunk; give the scene its own geometry rather than widening this ' +
        'threshold — a click that lands on the panel fails as an unrelated ' +
        'timeout somewhere downstream.',
    )
  }
  return { x, y: canvas.y + clear * fy }
}

export const scenes: Scene[] = [
  {
    name: 'catalog-landing',
    description: 'Dataset browser as the catalog landing surface, no filters applied',
    // The "Right now" hero (heroService) re-rolls its dataset on each
    // fresh capture, so its thumbnail/title differ run-to-run — mask it
    // out of the diff (it's prominent on mobile and flapped the gate).
    masks: ['#hero-panel'],
    fixtures: catalogReportFixtures(),
    async setup(page) {
      await openCatalog(page)
    },
  },
  {
    name: 'browse-filters-open',
    description:
      'Browse overlay with the inline filter rail and an active facet filter applied',
    fixtures: catalogReportFixtures(),
    async setup(page) {
      await openCatalog(page)
      // At the capturer's 1440px desktop viewport the Cards view shows
      // the filter rail inline at every breakpoint; the small-screen
      // "Filters" drawer toggle (#browse-filters-btn) is display:none
      // here and only appears ≤1024px on the Graph/Timeline/Map views.
      // So drive the inline rail directly and activate the first facet
      // chip — that captures the rail plus the active-filter chrome.
      const rail = page.locator('#browse-filter-rail')
      await rail.waitFor({ state: 'visible' })
      await rail.locator('.browse-chip[data-facet]').first().click()
      await rail.locator('.browse-chip[aria-pressed="true"]').first().waitFor()
    },
  },
  {
    name: 'browse-search-active',
    description: 'Browse overlay with an active search query and the clear button shown',
    fixtures: catalogReportFixtures(),
    async setup(page) {
      await openCatalog(page)
      await page.locator('#browse-search').fill('ocean')
      // The clear button un-hides once the query is non-empty.
      await page.locator('#browse-search-clear:not(.hidden)').waitFor()
    },
  },
  {
    name: 'orbit-chat-open',
    description: 'Orbit (digital docent) chat panel opened from the browser',
    fixtures: catalogReportFixtures(),
    async setup(page) {
      await openCatalog(page)
      await page.locator('#browse-chat-btn').click()
      await page.locator('#chat-panel').waitFor({ state: 'visible' })
    },
  },
  {
    name: 'orbit-voice-notice',
    description:
      'Orbit — the first-use voice notice, shown before the microphone is first used (browser engine)',
    fixtures: catalogReportFixtures(),
    async setup(page) {
      await openCatalog(page)
      await page.locator('#browse-chat-btn').click()
      await page.locator('#chat-panel').waitFor({ state: 'visible' })
      // Each capture starts with empty storage, so the first tap asks.
      await page.locator('#chat-mic').click()
      await page.locator('dialog.voice-notice').waitFor({ state: 'visible' })
    },
  },
  {
    name: 'help-panel',
    description: 'Help & feedback panel (Guide tab + feedback form)',
    fixtures: catalogReportFixtures(),
    async setup(page) {
      await openCatalog(page)
      await page.locator('#help-trigger-browse').click()
      await page.locator('#help-panel').waitFor({ state: 'visible' })
    },
  },
  {
    name: 'browse-graph-view',
    description: 'Browse overlay switched to the Graph view',
    // The cytoscape force layout settles to slightly different pixel
    // positions per run; mask it so the diff doesn't flap.
    masks: ['#browse-graph'],
    fixtures: catalogReportFixtures(),
    // The Graph toggle is dropped on portrait phones (Cards + Map only),
    // so only capture this on wider viewports.
    minWidth: 769,
    async setup(page) {
      await openCatalog(page)
      await page.locator('#browse-view-mode [data-view-mode="graph"]').click()
      await page.locator('#browse-graph:not(.hidden)').waitFor()
    },
  },
  {
    name: 'browse-timeline-view',
    description: 'Browse overlay switched to the Timeline view',
    fixtures: catalogReportFixtures(),
    // Like Graph, the Timeline toggle is absent on portrait phones.
    minWidth: 769,
    async setup(page) {
      await openCatalog(page)
      await page.locator('#browse-view-mode [data-view-mode="timeline"]').click()
      await page.locator('#browse-timeline:not(.hidden)').waitFor()
    },
  },
  {
    name: 'browse-map-view',
    description: 'Browse overlay switched to the Map (geographic coverage) view',
    // MapLibre renders tiles asynchronously and non-deterministically;
    // mask the map canvas so only the surrounding chrome is diffed.
    masks: ['#browse-map'],
    fixtures: catalogReportFixtures(),
    async setup(page) {
      await openCatalog(page)
      await page.locator('#browse-view-mode [data-view-mode="map"]').click()
      await page.locator('#browse-map:not(.hidden)').waitFor()
    },
  },

  // ── Globe / immersive UI surfaces ─────────────────────────────
  // The chrome that overlays the WebGL globe. No dataset is loaded
  // (dataset imagery is network-gated and unreachable in offline
  // capture — see openGlobe()), so these capture the surfaces that
  // render without one.
  {
    name: 'tools-menu',
    description:
      'Globe view — Tools popover (view toggles, layout picker, Orbit settings entry)',
    // The WebGL globe renders behind the popover and is non-deterministic
    // (rotation, tiles). The report capturer hides `#map-grid` before
    // every shot (`stabilizeBackdrop`), so no per-scene mask is needed —
    // and dropping it lets the full-viewport shot diff the popover instead
    // of being painted over by a full-viewport mask.
    // The popover is the focus; emit a tight crop of it alongside the
    // full-viewport shot.
    crop: '#tools-menu-popover',
    fixtures: catalogReportFixtures(),
    // The full globe renders behind the popover. In the Weblate
    // capturer (long-lived shared browser, full-page screenshots) that
    // GPU load makes the *following* scenes' captures fail, so opt this
    // scene out there — it still runs in the report capturer.
    skipWeblate: true,
    async setup(page) {
      await openGlobe(page)
      await page.locator('#tools-menu-toggle').click()
      await page.locator('#tools-menu-popover:not(.hidden)').waitFor()
    },
  },
  {
    name: 'orbit-settings',
    description:
      'Orbit chat — settings form (LLM endpoint, model, reading level)',
    fixtures: catalogReportFixtures(),
    async setup(page) {
      await openCatalog(page)
      await page.locator('#browse-chat-btn').click()
      await page.locator('#chat-panel').waitFor({ state: 'visible' })
      await page.locator('#chat-settings-btn').click()
      await page.locator('#chat-settings').waitFor({ state: 'visible' })
    },
  },
  {
    name: 'embed-globe',
    description:
      'Embed mode (?embed=1) — globe with the app shell stripped for iframe hosting (no tools bar, help, chat trigger, or home button)',
    fixtures: catalogReportFixtures(),
    // Boots the full WebGL globe (embed mode is presentational — the same
    // app, minus chrome), so it carries the same GPU pressure that
    // destabilizes the Weblate capturer's shared browser as the other
    // globe scenes; and embed mode renders no unique translatable strings.
    // Report-capturer only. The report capturer hides `#map-grid` via
    // stabilizeBackdrop, so the shot is the stripped shell, not the globe.
    skipWeblate: true,
    async setup(page) {
      await gotoApp(page, '/?embed=1')
      // The mode class is applied synchronously at boot (before the WebGL
      // check), so it is set even on a headless capture.
      await page.locator('body.embed-mode').waitFor()
      // Assert the app-shell chrome stays suppressed, so a regression that
      // re-introduces it fails the capture loudly rather than silently.
      await page.locator('#map-controls').waitFor({ state: 'hidden' })
    },
  },

  {
    name: 'orbit-disabled',
    description:
      'A node with Orbit turned off (Node profile → Features) — catalog with no Ask-Orbit button and no Orbit section in Tools',
    // First match wins, so this rule overrides the all-enabled
    // node-profile read in the catalog fixtures.
    fixtures: [
      { url: '/api/v1/node-profile', json: { profile: null, features: { orbit: false } } },
      ...catalogReportFixtures(),
    ],
    requiresFixtures: true,
    // Orbit-off renders no strings of its own; Weblate has nothing to gain.
    skipWeblate: true,
    // The same landing as `catalog-landing`, whose hero picks a
    // different dataset on each capture.
    masks: ['#hero-panel'],
    async setup(page) {
      await openCatalog(page)
      // Set once boot has heard the node's answer and before the browse
      // panel is shown. Assert the chrome is gone, so a regression that
      // brings Orbit back fails the capture rather than diffing quietly.
      // (The floating trigger is not checked: a catalog boot with no
      // dataset never shows it, Orbit on or off.)
      await page.locator('body.orbit-disabled').waitFor({ state: 'attached' })
      await page.locator('#browse-chat-btn').waitFor({ state: 'hidden' })
      // Catalog mode has no Tools toggle to open, and a section inside a
      // closed popover reads hidden either way — so ask for the
      // section's own computed display, which only the Orbit-off rule
      // sets to none.
      await page.waitForFunction(() => {
        const section = document.querySelector('.tools-menu-section-orbit')
        return !!section && getComputedStyle(section).display === 'none'
      })
    },
  },

  {
    name: 'colorbar-controls',
    description:
      'Color & range controls for a data-encoded dataset — palette swatches, contrast stretch, and the value threshold, opened from the floating colorbar',
    fixtures: catalogReportFixtures(),
    // Loads a dataset onto the WebGL globe, so it carries the same GPU
    // pressure as the other globe scenes; and the controls are captured
    // as a crop, which the Weblate capturer ignores anyway.
    skipWeblate: true,
    crop: '.colorbar-controls',
    async setup(page) {
      await openCatalog(page)
      await openDataEncodedDataset(page)
      // The colorbar replaces the uploaded legend image for a
      // data-encoded row; asserting on it here means a regression that
      // silently falls back to the image legend fails the capture.
      await page.locator('.panel-colorbar').first().click()
      await page.locator('.colorbar-controls').waitFor({ state: 'visible' })
    },
  },

  {
    name: 'data-notice-strip',
    description:
      "A dataset carrying a data notice, met for the first time: the strip atop the info panel, opened to the operator's full text",
    fixtures: dataNoticeFixtures(catalogReportFixtures()),
    crop: '#info-panel',
    async setup(page) {
      await openNoticedDataset(page)
      await page.locator('.data-notice-toggle[aria-expanded="true"]').waitFor()
    },
  },
  {
    name: 'data-notice-catalog-card',
    description:
      "A catalog card for a dataset carrying a data notice: the label by the categories, and the full text leading the card's details",
    fixtures: dataNoticeFixtures(catalogReportFixtures()),
    masks: ['#hero-panel'],
    crop: `.browse-card[data-id="${NOTICE_DATASET_ID}"]`,
    async setup(page) {
      await openCatalog(page)
      await page.locator('#browse-search').fill('experimental smoke forecast')
      const card = page.locator(`.browse-card[data-id="${NOTICE_DATASET_ID}"]`)
      await card.locator('.browse-card-notice').waitFor({ state: 'visible' })
      // The card body, not Load: the body opens the details.
      await card.locator('.browse-card-title').click()
      await card.locator('.browse-card-notice-text').waitFor({ state: 'visible' })
    },
  },
  {
    name: 'data-notice-tour',
    description:
      'A tour that loads a dataset carrying a data notice, with the strip closed to its label: it stays on screen, and at phone width it docks above the tour controls',
    fixtures: dataNoticeFixtures(catalogReportFixtures()),
    skipWeblate: true,
    async setup(page) {
      await gotoApp(page, `/dataset/${NOTICE_TOUR_ID}`)
      await page.locator('body.tour-active').waitFor()
      await page.locator('#data-notice:not(.hidden)').waitFor({ state: 'visible' })
      // Closed, the state a visitor sees after first contact, so the
      // report shows the strip both ways across this scene and
      // `data-notice-strip`.
      await page.locator('.data-notice-toggle').click()
      await page.locator('.data-notice-toggle[aria-expanded="false"]').waitFor()
    },
  },
  {
    name: 'data-notice-orbit',
    description:
      "Orbit's reply offering a dataset that carries a data notice: the line under the reply with the notice's label, opened to the operator's full text",
    fixtures: orbitNoticeFixtures(),
    crop: '#chat-panel',
    async setup(page) {
      await openCatalog(page)
      await page.locator('#browse-chat-btn').click()
      await page.locator('#chat-panel').waitFor({ state: 'visible' })
      // The fixtures answer for the model with a canned reply that
      // offers the noticed dataset, so the scene is the same every run.
      await page.locator('#chat-input').fill('Show me a smoke forecast')
      await page.locator('#chat-send').click()
      const toggle = page.locator('#chat-messages .chat-notice-toggle').last()
      await toggle.waitFor({ state: 'visible', timeout: 20_000 })
      // Opened, so translators see the full-text line as well as the
      // label; the strip scenes show a notice closed and open already.
      await toggle.click()
      await page.locator('#chat-messages .chat-notice-toggle[aria-expanded="true"]').last().waitFor()
    },
  },
  {
    name: 'data-notice-output',
    description:
      "The output page (/output/output, the unwrapped globe a sphere or a Second Life screen shows) with a dataset carrying a data notice: the operator's label and text in a caption across the foot of the page, which the page lifts the picture clear of",
    fixtures: outputNoticeFixtures(),
    requiresFixtures: true,
    // The caption is the operator's text, never a translated string, and
    // the page draws a WebGL frame behind it.
    skipWeblate: true,
    crop: '#output-data-notice',
    async setup(page) {
      // The page's documented address (`docs/EMBED_URL_GRAMMAR.md`),
      // which the dev server serves too.
      await gotoApp(page, `/output/output?dataset=${NOTICE_DATASET_ID}`)
      await page.locator('#output-data-notice:not([hidden])').waitFor({ state: 'visible' })
      await page.locator('body.output-has-notice').waitFor({ state: 'attached' })
      // The frame is the full-page canvas, so a mask over it would cover
      // the caption too (a mask paints over its element's whole box).
      // Hidden instead, as the report hides the main app's globe.
      await page.addStyleTag({ content: '#output-canvas { visibility: hidden !important; }' })
    },
  },
  {
    name: 'volume-controls',
    description:
      'A 3D volume (the dev server\'s synthetic smoke fixture): its "Heights ×50 · 0–12 km" disclosure chip over the named, captioned colorbar (in the full shot; the report hides the globe around it), and the 3D view controls opened from the chip, captured as the crop: exaggeration, opacity, show grid cells, tilted view',
    fixtures: catalogReportFixtures(),
    // The march runs on the WebGL globe, heavier than any other globe
    // scene; the controls are captured as a crop.
    skipWeblate: true,
    crop: '.volume-controls',
    async setup(page) {
      // Camera moves jump rather than ease, so the framing on load does
      // not cancel tile requests and flap this scene's problem badge.
      await page.emulateMedia({ reducedMotion: 'reduce' })
      // `?volumeFixture` exists only under the dev server, which is
      // what the capture tools run against.
      await gotoApp(page, '/?volumeFixture')
      // The report hides `#map-grid`, the globe behind every scene, and
      // the chip and its bars live inside it: the disclosure is what this
      // scene is for, so it is shown over the hidden globe.
      await page.addStyleTag({ content: '.panel-volume { visibility: visible !important; }' })
      const chip = page.locator('.panel-volume-chip').first()
      await chip.waitFor({ state: 'visible' })
      await chip.click()
      await page.locator('.volume-controls').waitFor({ state: 'visible' })
    },
  },

  {
    name: 'analyze-panel',
    description:
      'Analyze panel for a data-encoded dataset — region picker, palette-coloured histogram, area-weighted statistics, coverage, the quantisation caveat, and a drawn transect with its value profile. NOT captured: the zonal profile (between the statistics and the transect) and the contour section (below it). Both fall outside the full shot and this scene\'s single crop — see the note on `crop` below',
    fixtures: catalogReportFixtures(),
    // Loads a dataset onto the WebGL globe; the panel is captured as a
    // crop, which the Weblate capturer ignores anyway.
    skipWeblate: true,
    // The panel now scrolls — statistics *and* a transect no longer fit
    // in one screenful at either viewport. The full shot catches the top
    // (histogram, tiles, coverage) and this crop catches the transect,
    // which `Locator.screenshot` scrolls into view for us. Taken after
    // the full shot, so that scroll cannot disturb it.
    crop: '.analyze-transect-section',
    async setup(page) {
      await openCatalog(page)
      await openDataEncodedDataset(page)
      await page.locator('#tools-menu-toggle').click()
      await page.locator('#tools-menu-popover:not(.hidden)').waitFor()
      await page.locator('#tools-menu-analyze').click()
      await page.locator('.analyze-panel').waitFor({ state: 'visible' })
      // The statistics, not just the shell: a panel that mounted but
      // computed nothing would otherwise capture as a plausible-looking
      // empty state.
      await page.locator('.analyze-stat').first().waitFor({ state: 'visible' })

      // The transect is drawn into *this* scene rather than given one of
      // its own. A separate scene meant one more page that loads the
      // globe and takes a WebGL2 context, and the run is already close
      // enough to the limit that adding it made three later scenes —
      // including this one at the mobile viewport — fail to get a
      // sampler and render the empty state instead. One scene, both
      // surfaces: the transect section renders below the statistics, so
      // the crop is a superset of what this captured before.
      await page.locator('.analyze-transect-section button').first().click()
      // Clicks in canvas space rather than by lat/lon, because reading
      // the pointer's map coordinates is the path being exercised.
      const globe = page.locator('.map-viewport canvas').first()
      const box = await globe.boundingBox()
      if (!box) throw new Error('analyze-panel: no globe canvas to click')

      // The panel is `position: fixed` *over* the globe, so a point
      // chosen as a fraction of the canvas can land on the panel rather
      // than the map — and then the map never sees the click, no
      // endpoint is set, and the wait below times out 30 s later saying
      // only that `.analyze-transect` never appeared.
      //
      // That is not hypothetical: it is why this scene failed at the
      // mobile viewport on every run from at least 2026-08-30. At
      // ≤600px `analyze.css` swaps the panel to `inset-inline`, so it
      // spans the full width instead of sitting in the bottom-right
      // corner, and at its `max-block-size` of 34rem it covers y≈284
      // to 828 of an 844px-tall viewport. Both old points (38% and 56%
      // of the canvas) sat inside that. On desktop the same points are
      // far to the *left* of a 352px-wide panel, which is why only one
      // viewport ever broke — and why a hardcoded pair of fractions is
      // the wrong shape for this: it encodes one viewport's layout.
      //
      // So derive the points from where the panel actually is. A point
      // that would not land on the panel keeps its original position
      // (desktop is unchanged, pixel for pixel); one that would land on
      // it is placed in the clear strip above it instead.
      const panel = await page.locator('.analyze-panel').boundingBox()
      const a = pointClearOfPanel(box, panel, 0.4, 0.38)
      const b = pointClearOfPanel(box, panel, 0.6, 0.56)
      await page.mouse.click(a.x, a.y)
      await page.mouse.click(b.x, b.y)
      await page.locator('.analyze-transect').waitFor({ state: 'visible' })
    },
  },

  // ── Publisher portal ──────────────────────────────────────────
  // Populated via route-stub fixtures (Phase V7); see openPublish().
  {
    name: 'publish-overview',
    description: 'Publisher portal — command-center Overview landing (populated via fixtures)',
    // The Overview fans out beyond publisherFixtures' coverage; these
    // extra rules (hero / feedback / analytics / public node-profile /
    // workflow runs) precede the base set so the workflow-runs regex
    // wins over the general `/publish/workflows` list rule.
    fixtures: [
      {
        url: /\/publish\/workflows\/[^/?]+\/runs/,
        json: {
          runs: [
            {
              status: 'failed',
              created_at: '2026-07-06T02:14:00Z',
              finished_at: '2026-07-06T02:15:00Z',
              error_summary: 'exit code 1',
            },
          ],
        },
      },
      {
        url: '/api/v1/featured-hero',
        json: {
          hero: {
            datasetId: 'ds-hero',
            window: { start: '2026-07-01T00:00:00Z', end: '2026-07-10T00:00:00Z' },
            headline: 'Far-Flung Filaments of Fungi',
          },
        },
      },
      {
        url: '/api/v1/publish/feedback',
        json: {
          data: {
            byDay: [{ up: 22, down: 2 }],
            recentFeedback: [
              {
                rating: 'thumbs-up',
                comment: 'Orbit explained the temperature ramp perfectly.',
                dataset_id: 'sst-2026-04',
                created_at: '2026-07-08T09:00:00Z',
              },
              {
                rating: 'thumbs-down',
                comment: "Sea ice dataset wouldn't load on mobile.",
                created_at: '2026-07-08T06:00:00Z',
              },
            ],
          },
        },
      },
      { url: '/api/v1/publish/analytics', json: { data: { totals: { sessions: 44200 } } } },
      {
        url: '/api/v1/node-profile',
        json: { profile: { orgName: 'The Zyra Project', logoUrl: null } },
      },
      ...publisherFixtures({ admin: true }),
    ],
    async setup(page) {
      await openPublish(page, '/publish/overview')
      await page.locator('.publisher-overview').waitFor({ state: 'visible' })
    },
  },
  {
    name: 'publish-datasets',
    description: 'Publisher portal — datasets list (populated via fixtures)',
    fixtures: publisherFixtures(),
    async setup(page) {
      await openPublish(page, '/publish/datasets')
    },
  },
  {
    name: 'publish-import',
    description: 'Publisher portal — bulk import: method cards + validated manifest preview',
    fixtures: publisherFixtures({ admin: true }),
    async setup(page) {
      await openPublish(page, '/publish/import')
      // Inject a manifest so the ready/warning/error preview renders
      // populated (the page parses + validates client-side; no backend).
      const csv = [
        'title,slug,format,data_ref,license',
        'Sea Surface Temp — May 2026,sst-2026-05,mp4,https://example.org/sst.mp4,CC-BY-4.0',
        'Arctic Sea Ice Extent — 2026,sea-ice-2026,mp4,https://example.org/ice.mp4,CC0-1.0',
        'Global Nightlights 2026,nightlights-2026,png,https://example.org/nl.png,',
        'Drought Risk — Q2 2026,drought-q2-2026,,,',
        'CO2 Concentration 2026,co2-2026,png,https://example.org/co2.png,CC-BY-4.0',
      ].join('\n')
      await page.setInputFiles('.publisher-import-file-input', {
        name: 'publisher-datasets.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv, 'utf-8'),
      })
      await page.locator('.publisher-import-preview').waitFor({ state: 'visible' })
    },
  },
  {
    name: 'publish-dataset-new',
    description: 'Publisher portal — new-dataset form (field labels & placeholders)',
    fixtures: publisherFixtures(),
    async setup(page) {
      await openPublish(page, '/publish/datasets/new')
    },
  },
  {
    name: 'publish-dataset-conflict',
    description: 'Publisher dataset save conflict with a visible, focused validation summary',
    fixtures: publisherConflictFixtures(),
    expectedBadResponses: [{ url: /\/api\/v1\/publish\/datasets(?:\?|$)/, status: 409 }],
    async setup(page) {
      await openPublish(page, '/publish/datasets/new')
      await page.locator('#dataset-title').fill('Unsaved ocean observations')
      await page.locator('#dataset-title').blur()
      await page.locator('.publisher-form-nav-link[data-section="ds-section-timespace"]').click()
      await page.locator('.publisher-dataset-form-header-actions .publisher-button-primary').click()
      await page.locator('.publisher-form-error-summary').waitFor({ state: 'visible' })
    },
  },
  {
    name: 'publish-dataset-data-encoded',
    description:
      'Publisher portal — new-dataset form, Media step: the data-encoded toggle and its colour-scale sidecar field',
    fixtures: publisherFixtures(),
    async setup(page) {
      await openPublish(page, '/publish/datasets/new')
      // The form is a stepper; the encoding controls live on the Media
      // step, above the upload control.
      await page.locator('.publisher-form-nav-link[data-section="ds-section-media"]').click()
      await page.locator('#dataset-data-encoded').check()
      // The sidecar field only exists once the mode is on, so wait for
      // it rather than capturing the frame before it mounts.
      await page.locator('#dataset-color-scale').waitFor({ state: 'visible' })
    },
  },
  {
    name: 'publish-dataset-notice',
    description:
      'Publisher portal — new-dataset form, Licensing step: the Data notice select, preselected on the default notice, with the strip visitors will see previewed beneath it',
    fixtures: publisherFixtures(),
    crop: '#ds-section-licensing',
    async setup(page) {
      await openPublish(page, '/publish/datasets/new')
      await page.locator('.publisher-form-nav-link[data-section="ds-section-licensing"]').click()
      // The field appears once the library read lands, preselected on
      // the default entry, so wait for the preview it draws.
      await page.locator('#dataset-data-notice').waitFor({ state: 'visible' })
      await page.locator('#ds-section-licensing .publisher-notice-preview').waitFor({ state: 'visible' })
    },
  },
  {
    name: 'publish-dataset-volume',
    description:
      "Publisher portal — dataset edit, 3D volume step: the atlas and codec, the layout's plan (frame size, tile grid, heights, grid spacing, timing), the node's check, and the volume's readiness items",
    fixtures: publisherVolumeFixtures(),
    requiresFixtures: true,
    async setup(page) {
      await openPublish(page, `/publish/datasets/${VOLUME_DATASET_ID}/edit`)
      await page.locator('.publisher-form-nav-link[data-section="ds-section-volume"]').click()
      // The plan is drawn from the layout once the step is shown. It
      // sits below the four fields, so bring it into the shot with the
      // atlas and codec above it and the node's check below.
      const plan = page.locator('#ds-section-volume .publisher-volume-plan-rows')
      await plan.waitFor({ state: 'visible' })
      await page.evaluate(() => {
        document.querySelector('#dataset-volume-ref')?.scrollIntoView({ block: 'start' })
      })
    },
  },
  {
    name: 'publish-dataset-edit-thumbnail',
    description:
      'Publisher portal — dataset edit, globe-thumbnail generator: a rendered preview with longitude/latitude rotation sliders',
    fixtures: publisherFixtures(),
    requiresFixtures: true,
    // Focus the report on the generator block (sources, the rendered
    // globe preview, and the rotation sliders).
    crop: '.publisher-asset-uploader-generate',
    // The generated preview is a live WebGL render of the globe —
    // non-deterministic at the pixel level, so mask it from the diff.
    masks: ['.publisher-asset-uploader-generate-preview'],
    async setup(page) {
      await openPublish(page, '/publish/datasets/01HEXAMPLEDATASET00000001/edit')
      // The dataset form is a stepper — open the Media section (where
      // the thumbnail uploader lives) before interacting with it.
      await page.locator('.publisher-form-nav-link[data-section="ds-section-media"]').click()
      // The thumbnail uploader's generator block (thumbnail kind only).
      await page.locator('.publisher-asset-uploader-generate').first().waitFor()
      // Feed a 2:1 equirectangular frame (the bundled Earth specular
      // map) and let the in-browser globe render produce a preview.
      await page
        .locator('input[type="file"][id^="dataset-asset-generate-"]')
        .first()
        .setInputFiles('scripts/screenshots/fixtures/equirect-sample.png')
      await page.locator('.publisher-asset-uploader-generate-preview').waitFor()
      // Rotation sliders accompany the preview.
      await page.locator('input[type="range"][id$="-lon"]').waitFor()
    },
  },
  {
    name: 'publish-workflows',
    description: 'Publisher portal — Zyra workflows list (populated via fixtures)',
    fixtures: publisherFixtures(),
    async setup(page) {
      await openPublish(page, '/publish/workflows')
    },
  },
  {
    name: 'publish-workflow-new',
    description: 'Publisher portal — new-workflow form (YAML editor + validate)',
    fixtures: publisherFixtures(),
    async setup(page) {
      await openPublish(page, '/publish/workflows/new')
    },
  },
  {
    name: 'publish-tours',
    description: 'Publisher portal — tour-creator landing page',
    fixtures: publisherFixtures(),
    async setup(page) {
      await openPublish(page, '/publish/tours')
    },
  },
  {
    name: 'publish-featured-hero',
    description: 'Publisher portal — "Right now" featured-hero override',
    fixtures: publisherFixtures({ admin: true }),
    async setup(page) {
      await openPublish(page, '/publish/featured-hero')
    },
  },
  {
    name: 'publish-events',
    description: 'Publisher portal — current-events review queue (populated via fixtures)',
    fixtures: publisherFixtures({ admin: true }),
    async setup(page) {
      // The detail pane's Suggested-media sources hit external hosts
      // (Worldview snapshot preview, Commons geosearch) — stub them so
      // the scene is deterministic and free of failed-request noise.
      // An empty/invalid image body makes the card self-remove.
      await page.route('https://wvs.earthdata.nasa.gov/**', r => r.fulfill({ status: 204, body: '' }))
      await page.route('https://commons.wikimedia.org/**', r =>
        r.fulfill({ status: 200, contentType: 'application/json', body: '{"query":{"pages":{}}}' }),
      )
      await page.route('https://earthquake.usgs.gov/**', r =>
        r.fulfill({ status: 200, contentType: 'application/json', body: '{"features":[]}' }),
      )
      await openPublish(page, '/publish/events')
      // Direction A master–detail: wait for the detail title (the first
      // event auto-selects) so the capture includes the populated panes.
      await page.locator('.publisher-events-detail-title').first().waitFor()
    },
  },
  {
    name: 'publish-feeds',
    description: 'Publisher portal — current-events feed console (connectors + preset gallery)',
    fixtures: publisherFixtures({ admin: true }),
    async setup(page) {
      await openPublish(page, '/publish/feeds')
      await page.locator('.publisher-feeds-row').first().waitFor()
    },
  },
  {
    name: 'publish-node-profile',
    description:
      'Publisher portal — node / host-organization profile form, the admin Features toggles card (Phase 3d) and the Embedding card (who may frame the public app)',
    fixtures: publisherFixtures({ admin: true }),
    async setup(page) {
      // The Embedding card reads the node's own headers with `HEAD /`.
      // The dev server sends none, so answer it with the policy the
      // fixture saved: the capture then shows the readout's settled
      // state rather than whatever the dev server happens to send.
      await page.route(
        url => url.pathname === '/',
        async route => {
          if (route.request().method() !== 'HEAD') return route.fallback()
          await route.fulfill({
            status: 200,
            headers: {
              'Content-Type': 'text/html',
              'Content-Security-Policy':
                "frame-ancestors 'self' https://www.coastal.example.org https://coastal.example.org",
            },
          })
        },
      )
      await openPublish(page, '/publish/node-profile')
      await page.locator('#nodeprofile-org').waitFor()
      await page.locator('.publisher-nodeprofile-feature-toggle').first().waitFor()
      await page.locator('.publisher-nodeprofile-embed-input').first().waitFor()
      // The readout is filled after a HEAD of `/`; wait for it so the
      // capture does not race a half-drawn card.
      await page.locator('.publisher-nodeprofile-embed-finding').first().waitFor()
    },
  },
  {
    name: 'publish-node-profile-orbit-places',
    description:
      'Publisher portal — Node profile, the "Places that can use Orbit" card: a place with a key, a website that is off, today\'s use, and the form that adds one',
    fixtures: publisherFixtures({ admin: true }),
    crop: '.publisher-orbit-places',
    async setup(page) {
      await openPublish(page, '/publish/node-profile')
      const card = page.locator('.publisher-orbit-places')
      await card.locator('.publisher-orbit-places-item').nth(1).waitFor()
      await card.scrollIntoViewIfNeeded()
    },
  },
  {
    name: 'publish-node-profile-notices',
    description:
      'Publisher portal — Node profile, the Data notices card: what undecided datasets show, the library entry with its usage, and the editor open with its counters, icons and live preview',
    fixtures: publisherFixtures({ admin: true }),
    crop: '.publisher-nodeprofile-notices',
    async setup(page) {
      // As in publish-node-profile: answer the Embedding card's HEAD of
      // `/`, so the page settles the same way every run.
      await page.route(
        url => url.pathname === '/',
        async route => {
          if (route.request().method() !== 'HEAD') return route.fallback()
          await route.fulfill({ status: 200, headers: { 'Content-Type': 'text/html' } })
        },
      )
      await openPublish(page, '/publish/node-profile')
      const card = page.locator('.publisher-nodeprofile-notices')
      await card.locator('[data-notice-id="NOTICE-GSL"]').waitFor()
      // Open the editor on the seed entry: the strings a translator most
      // needs in place (counters, icon names, the default's help).
      await card.locator('[data-notice-id="NOTICE-GSL"]').getByRole('button', { name: 'Edit' }).click()
      await card.locator('.publisher-nodeprofile-notice-editor').waitFor({ state: 'visible' })
      await card.locator('.publisher-notice-preview').waitFor({ state: 'visible' })
    },
  },
  {
    name: 'publish-blog',
    description: 'Publisher portal — blog authoring list (Phase 3d)',
    fixtures: publisherFixtures({ admin: true }),
    async setup(page) {
      await openPublish(page, '/publish/blog')
      await page.locator('.publisher-blog-badge').first().waitFor()
    },
  },
  {
    name: 'publish-blog-edit',
    description: 'Publisher portal — tabbed blog editor (Content / Sources / Media / AI draft)',
    fixtures: publisherFixtures({ admin: true }),
    async setup(page) {
      await openPublish(page, '/publish/blog/new')
      // Tabbed stepper — the Content tab is the default capture; the
      // rail nav confirms the Sources/Media/AI-draft sections mounted.
      await page.locator('#blog-title').waitFor()
      await page.locator('.publisher-form-nav-link[data-section="blog-media"]').waitFor()
      await page.locator('.publisher-form-nav-link[data-section="blog-aidraft"]').waitFor()
    },
  },
  {
    name: 'blog-public-post',
    description: 'Public blog post page — sanitized markdown + dataset deep links + citation (Phase 3d)',
    fixtures: blogPublicFixtures(),
    async setup(page) {
      await gotoApp(page, '/blog/city-lights-spread')
      await page.locator('.blog-post-body h2').waitFor()
    },
  },
  {
    name: 'publish-me',
    description: 'Publisher portal — current-user identity & role (populated)',
    fixtures: publisherFixtures(),
    async setup(page) {
      await openPublish(page, '/publish/me')
    },
  },

  // ── Admin-only surfaces ───────────────────────────────────────
  // Privileged tabs, populated with an admin identity + the analytics /
  // feedback rollup fixtures so the dashboards render their real charts,
  // tables and stat tiles (synthetic, no-PII data). See fixtures/admin.ts.
  {
    name: 'admin-analytics',
    description: 'Admin — analytics dashboard (populated charts/tables via fixtures)',
    fixtures: [...publisherFixtures({ admin: true }), ...analyticsFixtures()],
    // The spatial-attention heatmap is a non-deterministic MapLibre
    // canvas — mask it out of the diff.
    masks: ['.publisher-analytics-map'],
    async setup(page) {
      await openPublish(page, '/publish/analytics')
      await page.locator('.publisher-analytics-table').first().waitFor()
    },
  },
  {
    name: 'admin-feedback',
    description: 'Admin — feedback review, AI thumbs tab (populated via fixtures)',
    fixtures: [...publisherFixtures({ admin: true }), ...feedbackFixtures()],
    async setup(page) {
      await openPublish(page, '/publish/feedback')
      await page.locator('.publisher-analytics-table').first().waitFor()
    },
  },
  {
    name: 'admin-feedback-general',
    description: 'Admin — feedback review, general (bug/feature) tab',
    fixtures: [...publisherFixtures({ admin: true }), ...feedbackFixtures()],
    async setup(page) {
      await openPublish(page, '/publish/feedback')
      // Second tab = general; the AI tab is the default.
      await page.locator('.publisher-feedback-tab').nth(1).click()
      await page.locator('.publisher-analytics-table').first().waitFor()
    },
  },
  {
    name: 'admin-users',
    description: 'Admin — Users tab (populated via fixtures)',
    fixtures: publisherFixtures({ admin: true }),
    async setup(page) {
      await openPublish(page, '/publish/users')
    },
  },

  // ── Empty / error state variants ──────────────────────────────
  // These force the empty-list and server-error responses so the
  // capture surfaces the empty-state and shared error-card strings
  // (publisher.*.empty.*, publisher.me.error.*, publisher.error.*) that
  // the always-populated fixtures above never reach. High-value for
  // translators; cheap to maintain.
  {
    name: 'publish-datasets-empty',
    description: 'Publisher portal — datasets list, empty state',
    fixtures: publisherFixtures({ datasets: 'empty' }),
    requiresFixtures: true,
    async setup(page) {
      await openPublish(page, '/publish/datasets')
      await page.locator('.publisher-empty-message').first().waitFor()
    },
  },
  {
    name: 'publish-datasets-error',
    description: 'Publisher portal — datasets list, server-error card',
    fixtures: publisherFixtures({ datasets: 'error' }),
    requiresFixtures: true,
    // The 500 *is* the scene: the fixture stubs it so the page renders
    // its error card. Anchored rather than a bare substring, because
    // `/publish/datasets/<id>` is a real route here (the fixtures stub
    // it too) and a plain `includes` would suppress its failures as
    // well — the opposite of what declaring an expectation is for.
    expectedBadResponses: [{ url: /\/api\/v1\/publish\/datasets(\?|$)/, status: 500 }],
    async setup(page) {
      await openPublish(page, '/publish/datasets')
      await page.locator('.publisher-error').first().waitFor()
    },
  },
  {
    name: 'publish-workflows-empty',
    description: 'Publisher portal — workflows list, empty state',
    fixtures: publisherFixtures({ workflows: 'empty' }),
    requiresFixtures: true,
    async setup(page) {
      await openPublish(page, '/publish/workflows')
      await page.locator('.publisher-empty-message').first().waitFor()
    },
  },
  {
    name: 'admin-users-empty',
    description: 'Admin — Users tab, empty state',
    fixtures: publisherFixtures({ admin: true, publishers: 'empty' }),
    requiresFixtures: true,
    async setup(page) {
      await openPublish(page, '/publish/users')
      await page.locator('.publisher-empty').first().waitFor()
    },
  },
  {
    name: 'exhibit-kiosk',
    description:
      "The Second Life exhibit's kiosk screen (/output/kiosk) as a browser window shows it, the reflowing page rather than the 2048x1024 stage Second Life gets: a data-encoded dataset paused on the globe's clock, with its data notice, its colour bar and an abstract written in HTML, as SOS abstracts are",
    // Paused, so the date is the same on every run; a playing clock or
    // the live Earth would date the shot by when it was taken.
    fixtures: [
      {
        url: /\/api\/exhibit\/v1\/datasets\/SMOKE$/,
        json: {
          id: 'SMOKE', page: '/dataset/smoke', kind: 'video', showable: true, title: 'Wildfire Smoke',
          startTime: '2026-10-27T12:00:00Z', endTime: '2026-10-29T12:00:00Z', period: 'PT1H',
          exactDuration: 96, retry: 0, credit: 'NOAA Global Systems Laboratory', license: 'CC0-1.0',
          licenseText: '', abstract: '', truncated: false,
        },
      },
      {
        url: /\/api\/v1\/datasets\/SMOKE$/,
        json: {
          id: 'SMOKE',
          title: 'Wildfire Smoke Forecast, United States',
          abstractTxt:
            '<p>Smoke from wildfires carries fine particles far from the fires themselves.\nThis forecast shows the near-surface concentration of fine particulate matter\nfrom wildfire smoke across the contiguous United States, hour by hour for the next two days.</p>\n<p>Made by <a href="https://gsl.noaa.gov/">NOAA&#39;s Global Systems Laboratory</a> &amp; updated hourly.</p>',
          thumbnailLink: '/assets/basemaps/earth_diffuse_2048.jpg',
          dataNotice: {
            label: 'Research forecast',
            text: 'This forecast comes from a research model. It is not an official forecast, and should not be used for decisions about health or safety.',
            lang: 'en',
            icon: 'research',
          },
          renderEncoding: 'data-luma',
          colorScale: {
            stops: [{ t: 0, rgba: [255, 255, 229, 0] }, { t: 0.3, rgba: [254, 196, 79, 200] }, { t: 1, rgba: [102, 37, 6, 255] }],
            vmin: 0, vmax: 2e-7, units: 'kg m-3', transparentRange: 12 / 256,
          },
        },
      },
    ],
    requiresFixtures: true,
    async setup(page) {
      await gotoApp(page, '/output/kiosk.html#dataset=SMOKE&t=40&paused=1')
      await page.locator('.kiosk-stage[data-view="dataset"] .panel-colorbar').waitFor()
    },
  },
]

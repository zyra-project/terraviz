// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Map Controls positioning helper.
 *
 * The actual toolbar UI lives in `toolsMenuUI.ts` now — this module
 * just exposes the positioning helper that sits the map-controls
 * bar above the playback transport when a video is loaded. Kept as a
 * separate file so callers (main.ts) don't need to pull in the full
 * tools-menu module just to reposition.
 */

/** Gap between the bar and a data notice it moves above, px. */
const ABOVE_NOTICE_GAP = 8

/** Gap between the bar and the playback transport under it, px. */
const ABOVE_PLAYBACK_GAP = 4

/**
 * Update the bottom offset of the map-controls host so it sits above
 * the playback controls when a video is loaded, and above a data
 * notice it would otherwise cover. Called from the transport's own
 * placement (`playbackController.updatePlaybackPosition`, which runs
 * when the transport is shown or the info panel changes size), on
 * window resize, and when the info panel changes size
 * (`watchInfoPanelForMapControls`).
 */
export function updateMapControlsPosition(): void {
  const mapControls = document.getElementById('map-controls')
  if (!mapControls || mapControls.classList.contains('hidden')) return

  const playback = document.getElementById('playback-controls')
  const rootPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
  const floor = mapControls.parentElement?.getBoundingClientRect().bottom ?? window.innerHeight
  let bottom = 0.75 * rootPx
  // From where the transport is, not from its height: it moves up to
  // clear an info panel or a data notice, and a bar placed by height
  // alone landed on it. At the transport's usual place the two agree.
  const transport = playback && !playback.classList.contains('hidden')
    ? playback.getBoundingClientRect()
    : null
  if (transport && transport.height > 0) bottom = floor - transport.top + ABOVE_PLAYBACK_GAP

  // A data notice must stay readable (`docs/DATA_DISCLAIMER_PLAN.md`).
  // On a phone the info panel runs nearly full width, and with Dataset
  // info off the notice is its only row, the very row this bar sits
  // on, so it covered the end of the label ("RESEARCH PURPOSES ON").
  // Where the bar at its usual place would overlap the notice, it
  // moves above it.
  const notice = document.getElementById('data-notice')
  const noticed = document.getElementById('info-panel')?.classList.contains('info-panel--noticed')
  if (notice && noticed) {
    const n = notice.getBoundingClientRect()
    if (n.height > 0) {
      const bar = mapControls.getBoundingClientRect()
      const top = floor - bottom - bar.height
      const overlaps = bar.left < n.right && bar.right > n.left && top < n.bottom && floor - bottom > n.top
      if (overlaps) bottom = Math.max(bottom, floor - n.top + ABOVE_NOTICE_GAP)
    }
  }
  mapControls.style.bottom = `${bottom}px`
}

/**
 * Re-place the bar whenever the info panel changes size: the notice
 * appears, opens or closes inside it.
 */
export function watchInfoPanelForMapControls(): void {
  const panel = document.getElementById('info-panel')
  if (!panel || typeof ResizeObserver === 'undefined') return
  new ResizeObserver(() => updateMapControlsPosition()).observe(panel)
}

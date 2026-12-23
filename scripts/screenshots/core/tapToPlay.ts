// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * A video in a browser that will not play one until the visitor taps.
 *
 * An iPhone can refuse even a muted video, and then never open its player
 * either, so the app asks for the tap. Chromium never does, so the refusal
 * is stood in for: `play()` is refused outside a click, and `sourceopen`
 * is not delivered until one has been allowed.
 */

import type { Page } from 'playwright'

import type { FixtureRule } from './fixtures'

export const TAP_VIDEO_ID = 'INTERNAL_OCEAN_SST'
const PLAYLIST_URL = '/api/screenshot-video.m3u8'

/** `base` with that dataset a video, whose stream has a playlist and no
 *  pictures: nothing asks for one before the player opens. */
export function tapVideoFixtures(base: FixtureRule[]): FixtureRule[] {
  const manifest = `/api/v1/datasets/${TAP_VIDEO_ID}/manifest`
  return [
    { url: manifest, json: { kind: 'video', id: TAP_VIDEO_ID, title: '', duration: 4, hls: PLAYLIST_URL, files: [] } },
    {
      url: PLAYLIST_URL,
      contentType: 'application/vnd.apple.mpegurl',
      body: '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nmissing.ts\n#EXT-X-ENDLIST\n',
    },
    ...base.map(rule => {
      if (rule.url !== '/api/v1/catalog') return rule
      const { datasets } = rule.json as { datasets: { id: string }[] }
      return {
        ...rule,
        json: { datasets: datasets.map(d => (d.id === TAP_VIDEO_ID ? { ...d, format: 'video/mp4', dataLink: manifest } : d)) },
      }
    }),
  ]
}

/** Make the page refuse a video played outside a click, unless that same
 *  element has been played in one, as WebKit does. Each `play()` is
 *  recorded on the page as `__plays`: `refused`, `in a click` or
 *  `allowed since`. */
export async function refuseVideoWithoutTap(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const plays: string[] = []
    Object.assign(window, { __plays: plays })
    const allowed = new WeakSet<HTMLMediaElement>()
    let inClick = false
    // `navigator.userActivation` will not do: Playwright's own calls into
    // the page count as activity.
    window.addEventListener('click', () => {
      inClick = true
      setTimeout(() => { inClick = false }, 0)
    }, true)
    const play = HTMLMediaElement.prototype.play
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      plays.push(inClick ? 'in a click' : allowed.has(this) ? 'allowed since' : 'refused')
      if (inClick) allowed.add(this)
      return allowed.has(this) ? play.call(this) : Promise.reject(new DOMException('wants a tap', 'NotAllowedError'))
    }
    const listen = EventTarget.prototype.addEventListener
    EventTarget.prototype.addEventListener = function (this: EventTarget, ...args: Parameters<typeof listen>) {
      if (args[0] === 'sourceopen' && !plays.includes('in a click')) return
      listen.apply(this, args)
    }
  })
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, expect, it } from 'vitest'

import { droppedLayoutMembers, isAtlasLinkWithoutUserinfo, isVolumeRef, VOLUME_REF_MAX_CHARS } from './volume-fields'
import { parseVolumeLayout } from './volume-layout'
import { VOLUME_ATLAS_URL, volumeLayoutJson } from './volume-wire.test-fixtures'

describe('isVolumeRef', () => {
  it('takes an r2: playlist and a url: atlas link', () => {
    expect(isVolumeRef('r2:videos/DS/UP/master.m3u8')).toBe(true)
    expect(isVolumeRef(`url:${VOLUME_ATLAS_URL}`)).toBe(true)
  })

  it("refuses an r2: key the asset rules refuse, or one that is not a playlist", () => {
    expect(isVolumeRef('r2:videos/x/atlas.mp4')).toBe(false)
    expect(isVolumeRef('r2:videos/../x/master.m3u8')).toBe(false)
    expect(isVolumeRef('r2:videos/x"y/master.m3u8')).toBe(false)
    expect(isVolumeRef('r2:')).toBe(false)
  })

  it('refuses a url: link with a user name or password, another scheme, and one past the cap', () => {
    expect(isVolumeRef('url:https://u:p@example.org/a/master.m3u8')).toBe(false)
    expect(isVolumeRef('url:https://node.example@elsewhere.example/a.m3u8')).toBe(false)
    expect(isVolumeRef('vimeo:123')).toBe(false)
    expect(isVolumeRef(`r2:${'a'.repeat(VOLUME_REF_MAX_CHARS)}.m3u8`)).toBe(false)
  })

  it('shows a link only without a user name or password', () => {
    expect(isAtlasLinkWithoutUserinfo(VOLUME_ATLAS_URL)).toBe(true)
    expect(isAtlasLinkWithoutUserinfo('https://u@example.org/a.m3u8')).toBe(false)
    expect(isAtlasLinkWithoutUserinfo('javascript:alert(1)//.m3u8')).toBe(false)
  })
})

describe('droppedLayoutMembers', () => {
  it('names an optional member the parser dropped as malformed', () => {
    const text = JSON.stringify(volumeLayoutJson({ pressure: { nonsense: true } }))
    const parsed = parseVolumeLayout(text)!
    expect(parsed).not.toBeNull()
    expect(droppedLayoutMembers(text, parsed)).toEqual(['pressure'])
  })

  it('names nothing for a layout that parses whole, or a member given as null', () => {
    const whole = JSON.stringify(volumeLayoutJson())
    expect(droppedLayoutMembers(whole, parseVolumeLayout(whole)!)).toEqual([])
    const nulled = JSON.stringify(volumeLayoutJson({ pressure: null }))
    expect(droppedLayoutMembers(nulled, parseVolumeLayout(nulled)!)).toEqual([])
  })
})

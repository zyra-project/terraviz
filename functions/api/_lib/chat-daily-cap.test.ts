// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

import { describe, expect, it, vi } from 'vitest'
import { asD1, seedFixtures } from '../v1/_lib/test-helpers'
import { bucketFor, chargeDay, dailyCap, DEFAULT_DAILY_CAP, estimateNeurons } from './chat-daily-cap'

const MONDAY = new Date('2027-01-04T10:00:00Z')
const TUESDAY = new Date('2027-01-05T00:00:01Z')
const IP = '203.0.113.7'

function setup(cap?: string) {
  const sqlite = seedFixtures({ count: 0 })
  return { sqlite, env: { CATALOG_DB: asD1(sqlite), ORBIT_ADDRESS_DAILY_NEURONS: cap } }
}

describe('chargeDay', () => {
  it('refuses what does not fit, leaves room for what does, and starts again the next day', async () => {
    const { env, sqlite } = setup('1000')
    expect(await chargeDay(env, IP, 700, MONDAY)).toBe(true)
    expect(await chargeDay(env, IP, 400, MONDAY)).toBe(false)
    expect(await chargeDay(env, IP, 300, MONDAY)).toBe(true)
    expect(await chargeDay(env, IP, 1, MONDAY)).toBe(false)
    expect(await chargeDay(env, IP, 700, TUESDAY)).toBe(true)
    // Monday's row is gone.
    expect(sqlite.prepare('SELECT day, neurons FROM chat_daily_usage').all()).toEqual([{ day: '2027-01-05', neurons: 700 }])
  })

  it('holds when requests arrive together', async () => {
    const { env } = setup('1000')
    const results = await Promise.all(Array.from({ length: 8 }, () => chargeDay(env, IP, 300, MONDAY)))
    expect(results.filter(Boolean)).toHaveLength(3)
  })

  it('refuses a request larger than the whole cap', async () => {
    const { env } = setup('100')
    expect(await chargeDay(env, IP, 101, MONDAY)).toBe(false)
    expect(await chargeDay(env, IP, 100, MONDAY)).toBe(true)
  })

  it('counts an IPv6 caller across its /64, and another address apart', async () => {
    const { env } = setup('1000')
    expect(await chargeDay(env, '2001:db8:1:2::1', 900, MONDAY)).toBe(true)
    expect(await chargeDay(env, '2001:db8:1:2:ffff::9', 900, MONDAY)).toBe(false)
    expect(await chargeDay(env, IP, 900, MONDAY)).toBe(true)
  })

  it('stores a bucket that moves each day, and never an address', async () => {
    const { env, sqlite } = setup()
    await chargeDay(env, IP, 10, MONDAY)
    const [row] = sqlite.prepare('SELECT * FROM chat_daily_usage').all() as Array<{ bucket: number }>
    expect(Object.keys(row)).toEqual(['day', 'bucket', 'neurons'])
    expect(row.bucket).toBe(await bucketFor(IP, '2027-01-04'))
    expect(row.bucket).toBeLessThan(4096)
    expect(await bucketFor(IP, '2027-01-05')).not.toBe(row.bucket)
    expect(await bucketFor(IP, '2027-01-04', 'a-key')).not.toBe(row.bucket)
  })

  it('answers as before when it cannot count, or is turned off', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { env, sqlite } = setup('100')
    sqlite.exec('DROP TABLE chat_daily_usage')
    expect(await chargeDay(env, IP, 50, MONDAY)).toBe(true)
    expect(await chargeDay(env, IP, 101, MONDAY)).toBe(true)
    expect(warn).toHaveBeenCalledTimes(2)
    warn.mockRestore()
    expect(await chargeDay({}, IP, 50, MONDAY)).toBe(true)
    expect(await chargeDay({ ...env, ORBIT_ADDRESS_DAILY_NEURONS: '0' }, IP, 1e9, MONDAY)).toBe(true)
  })
})

describe('the numbers', () => {
  it('takes only a whole number as a cap, so a typo cannot turn it off', () => {
    for (const raw of [undefined, '', 'off', '-1', '1.5', '5,000']) expect(dailyCap({ ORBIT_ADDRESS_DAILY_NEURONS: raw })).toBe(DEFAULT_DAILY_CAP)
    expect(dailyCap({ ORBIT_ADDRESS_DAILY_NEURONS: ' 20000 ' })).toBe(20_000)
  })

  it('charges each model its own rate, and one it does not know the dearest', () => {
    const scout = '@cf/meta/llama-4-scout-17b-16e-instruct'
    expect(estimateNeurons(scout, 30_000, 0, 512)).toBe(224)
    expect(estimateNeurons(scout, 0, 2, 0)).toBe(100)
    expect(estimateNeurons('@cf/meta/llama-3.3-70b-instruct-fp8-fast', 0, 0, 512)).toBe(105)
    expect(estimateNeurons('constructor', 0, 0, 512)).toBe(105)
  })
})

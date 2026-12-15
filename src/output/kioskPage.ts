// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * The kiosk page composed (docs/SECOND_LIFE_COMPAT.md §7 item 9): each
 * reading of the address in, the screen out. `kioskMain` hands it every
 * reading, at load and on each `hashchange`, and calls `tick` a few
 * times a second for the date.
 *
 * Its own module for `webOutput`'s reason: the ordering has wrong answers
 * and the entry point exports nothing. A dataset that loads after the
 * address has moved on is dropped, so a slow read can't put the last
 * dataset's text beside the next one's picture, and so is a failure,
 * which would otherwise cover the next dataset with the last one's
 * error. A read that fails is tried again on a widening schedule while
 * the address still asks for it, since a screen in a permanent exhibit
 * should recover by itself, unless the node said there is no such
 * dataset, or that the globe can't show it: the globe then shows the live
 * Earth, and so does this.
 *
 * A video whose exact length the node can't give yet (it is still
 * reading the stream's playlists) shows its span, and the card is read
 * again when the node says to: a few times at the node's interval, then
 * at the slowest retry's, for as long as the dataset stays up, since a
 * screen left on a span all day is the failure this avoids. A failed
 * re-read leaves the dataset up and is tried again on the failure
 * schedule. A length once given is kept: a read again that comes back
 * without one met a node that couldn't read the playlists in time that
 * once, not a clip that lost its length, and the date stays. Where the
 * globe beside it loops on its element's own length (`exactLoop` false)
 * the date never shows, so the length isn't asked for.
 *
 * While a dataset is up, or kept off the globe for its data notice, it is
 * read again every `KIOSK_RECHECK_MS`, the globe page's own interval, past
 * the browser's cache: a notice assigned, reworded or taken off reaches
 * the screen, and a node that starts keeping noticed datasets off its
 * output page takes the dataset off the screen as the globe page takes it
 * off the globe (and puts it back if it stops), on a page that is never
 * reloaded. A read again that fails changes nothing: the last answer
 * stands, and it is read again at the same interval, as the globe page
 * does. Only a change redraws the screen. The next read is always set
 * before the screen is drawn, so a screen that fails to draw can't stop
 * the reads.
 *
 * The clock is the globe's: an address with no `at` is timed from when
 * this copy read it, and only a change to the clock moves that moment,
 * so a change to the dataset alone doesn't restart the date.
 */
import type { KioskScreen, KioskView } from '../ui/kioskUI'
import { earthWhen, KioskDataError, kioskWhen, type KioskDataset } from './kioskModel'
import { sameClock, type WebClock, type WebOutputSettings } from './webMode'

/** Waits before trying a failed read again, the last repeating. */
export const KIOSK_RETRY_DELAYS_MS: readonly number[] = [5_000, 30_000, 120_000, 300_000]

/** Re-reads for a length at the node's own interval, before they slow to
 *  the last of `KIOSK_RETRY_DELAYS_MS`. */
export const KIOSK_LENGTH_RETRIES = 4

/** How often a dataset that is up, or kept off for its notice, is read
 *  again: the globe page's `NOTICE_RECHECK_MS` (webOutput.ts), which a
 *  test holds this to. Not imported, since that module's graph is the
 *  globe's, and this page draws no globe. */
export const KIOSK_RECHECK_MS = 300_000

export interface KioskPageDeps {
  screen: Pick<KioskScreen, 'show' | 'setWhen'>
  /** `fresh` reads past the browser's cache, for a read whose job is to
   *  see a change: a retry, a re-read for the length, a recheck. */
  fetchDataset: (id: string, opts: { fresh: boolean }) => Promise<KioskDataset>
  /** Whether a globe in this browser loops on the length the node gives
   *  (`globeLoopsOnPlaylist`); a video's date shows only where it does. */
  exactLoop?: boolean
  nowMs?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  log?: (message: string) => void
}

export interface KioskPage {
  apply(reading: Pick<WebOutputSettings, 'datasetId' | 'clock'>): void
  tick(): void
  dispose(): void
}

const SLOWEST_MS = KIOSK_RETRY_DELAYS_MS[KIOSK_RETRY_DELAYS_MS.length - 1]

/** Whether a read again brought nothing the screen shows differently:
 *  everything but when the node said to ask for the length again. */
function sameDataset(a: KioskDataset, b: KioskDataset): boolean {
  return JSON.stringify({ ...a, retryS: 0 }) === JSON.stringify({ ...b, retryS: 0 })
}

export function createKioskPage(deps: KioskPageDeps): KioskPage {
  const now = deps.nowMs ?? (() => Date.now())
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const log = deps.log ?? (() => {})
  const exactLoop = deps.exactLoop ?? true

  // `undefined` until the first reading, so the first is always applied.
  let wanted: string | null | undefined
  let clock: WebClock | null = null
  let readAtMs = 0
  let shown: KioskDataset | null = null
  let view: KioskView['kind'] = 'loading'
  let generation = 0
  let timer: unknown = null
  let disposed = false

  const cancel = (): void => {
    if (timer !== null) clearTimer(timer)
    timer = null
  }

  const show = (next: KioskView): void => {
    view = next.kind
    shown = next.kind === 'dataset' ? next.dataset : null
    deps.screen.show(next)
  }

  const tick = (): void => {
    if (disposed) return
    if (view === 'earth') deps.screen.setWhen(earthWhen(now()))
    else if (view === 'dataset' && shown && clock) deps.screen.setWhen(kioskWhen(shown, clock, now(), readAtMs, exactLoop))
    else deps.screen.setWhen({ state: 'none', text: '', rate: 1 })
  }

  const retryDelay = (attempt: number): number =>
    KIOSK_RETRY_DELAYS_MS[Math.min(attempt, KIOSK_RETRY_DELAYS_MS.length - 1)]

  /**
   * Read `id`. `attempt` is the failed reads so far; `lengthReads` the
   * reads made only to learn the length; `again` says the dataset already
   * has an answer on screen (it is up, or kept off for its notice), so
   * this read is for its length or a recheck, and failing leaves that
   * answer standing.
   */
  const load = (id: string, gen: number, attempt: number, lengthReads: number, again: boolean): void => {
    timer = null
    // Past the cache on a retry and on a read again, which exist to see
    // an answer change, as the globe page reads.
    deps.fetchDataset(id, { fresh: again || attempt > 0 }).then(
      (read) => {
        if (gen !== generation) return
        // A length once given is kept (see the module comment).
        const ds = again && shown && shown.lengthS > 0 && read.lengthS === 0
          ? { ...read, lengthS: shown.lengthS, retryS: 0 }
          : read
        if (exactLoop && ds.lengthS === 0 && ds.retryS > 0) {
          const delay = lengthReads < KIOSK_LENGTH_RETRIES ? ds.retryS * 1000 : SLOWEST_MS
          timer = setTimer(() => load(id, gen, 0, lengthReads + 1, true), delay)
        } else {
          timer = setTimer(() => load(id, gen, 0, 0, true), KIOSK_RECHECK_MS)
        }
        // Read again, it redraws only for a change: a length that arrived,
        // a notice assigned, reworded or taken off, or a dataset the node
        // stopped keeping off the globe.
        if (!again || !shown || !sameDataset(shown, ds)) show({ kind: 'dataset', dataset: ds })
        else shown = ds
        tick()
      },
      (err: unknown) => {
        if (gen !== generation) return
        const failure = err instanceof KioskDataError ? err.failure : null
        const said = `[kiosk] ${err instanceof Error ? err.message : String(err)}`
        // The operator's setting, not a failure: the live Earth, as on the
        // globe, and read again in case it lifts. Said once, when it lands.
        if (failure === 'refused') {
          timer = setTimer(() => load(id, gen, 0, 0, true), KIOSK_RECHECK_MS)
          if (view !== 'earth') {
            log(said)
            show({ kind: 'earth' })
          }
          tick()
          return
        }
        log(said)
        // Read again, a failure leaves the last answer up, a dataset's span
        // and text or the live Earth in its place, until a read succeeds:
        // on the failure schedule while a length is still to come, and
        // otherwise at the full interval, as the globe page rechecks.
        if (again && (shown || view === 'earth') && failure !== 'not_found' && failure !== 'not_playable') {
          const lengthToCome = exactLoop && shown !== null && shown.lengthS === 0 && shown.retryS > 0
          const delay = lengthToCome ? retryDelay(attempt) : KIOSK_RECHECK_MS
          timer = setTimer(() => load(id, gen, attempt + 1, lengthReads, true), delay)
          return
        }
        if (failure === 'not_playable') show({ kind: 'earth' })
        else if (failure === 'not_found') show({ kind: 'notFound' })
        else {
          timer = setTimer(() => load(id, gen, attempt + 1, 0, false), retryDelay(attempt))
          show({ kind: 'unavailable' })
        }
        tick()
      },
    ).catch((err: unknown) => {
      // A screen that failed to draw: the next read is already set.
      log(`[kiosk] the screen failed to draw: ${err instanceof Error ? err.message : String(err)}`)
    })
  }

  const apply = (reading: Pick<WebOutputSettings, 'datasetId' | 'clock'>): void => {
    if (disposed) return
    if (!clock || !sameClock(clock, reading.clock)) {
      clock = reading.clock
      readAtMs = now()
    }
    if (reading.datasetId !== wanted) {
      wanted = reading.datasetId
      generation++
      cancel()
      if (wanted === null) show({ kind: 'earth' })
      else {
        show({ kind: 'loading' })
        load(wanted, generation, 0, 0, false)
      }
    }
    tick()
  }

  const dispose = (): void => {
    disposed = true
    generation++
    cancel()
  }

  return { apply, tick, dispose }
}

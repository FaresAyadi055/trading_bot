// Pure guards for the 1s kline feed (bot/TRAIL_PLAN.md §5).
//
// `KlineGuard` decides which closed bars may be applied and when the feed is too old to trail.
// `ConnectionGuard` owns the reconnect backoff. Neither touches the network, the clock or the DB:
// callers inject `now` and a socket, which keeps both deterministic under test.
import { P } from './params'
import type { ClosedBar } from './trail'

/** One `kline` payload, already parsed (Binance sends `k.t` open time and `k.x` closed). */
export interface KlineMsg {
  t: number
  o: number
  h: number
  l: number
  c: number
  closed: boolean
}

export type GuardEvent = 'accepted' | 'partial' | 'duplicate' | 'gap' | 'malformed'
export interface GuardResult {
  event: GuardEvent
  /** Closed bars the caller may apply, in order. Empty unless `event === 'accepted'`. */
  accepted: ClosedBar[]
  /** First missing second when `event === 'gap'` (open time). */
  missingFrom?: number
  /** First available second again (open time), for the REST backfill range. */
  missingTo?: number
}

/** What the trail/entry gate is allowed to do right now. */
export type FeedHealth = 'healthy' | 'stale' | 'gap' | 'down'

export class KlineGuard {
  /** Open time of the last accepted closed bar. */
  lastOpen: number | null = null
  /** Wall-clock of the last message of any kind. */
  lastSeenAt = 0
  /** Wall-clock of the last accepted closed bar. */
  lastClosedAt = 0
  dupes = 0
  malformed = 0
  gaps = 0
  lastGapMs = 0
  /** Set while a gap is waiting for a REST backfill. */
  missingFrom: number | null = null
  private malformedStreak = 0
  private connDown = true

  constructor(private opts = {
    intervalMs: P.trail.tickSeconds * 1000,
    staleAfterMs: P.feed.staleAfterMs,
    gapToleranceMs: P.feed.gapToleranceMs,
    maxMalformed: P.feed.maxMalformed,
  }) {}

  /**
   * One websocket message. Partial (not closed) messages only refresh `lastSeenAt`: acting on them
   * would flicker health every second. A duplicate/out-of-order bar is ignored. A gap larger than
   * `gapToleranceMs` is not accepted; the caller must REST-backfill from `missingFrom`.
   */
  process(msg: KlineMsg, now = Date.now()): GuardResult {
    if (!valid(msg)) {
      this.malformed++
      this.malformedStreak++
      return { event: 'malformed', accepted: [] }
    }
    this.lastSeenAt = now
    if (!msg.closed) return { event: 'partial', accepted: [] }

    const bar: ClosedBar = { t: msg.t, o: msg.o, h: msg.h, l: msg.l, c: msg.c }
    if (this.lastOpen != null && msg.t <= this.lastOpen) {
      this.dupes++
      return { event: 'duplicate', accepted: [] }
    }
    if (this.lastOpen != null) {
      const expected = this.lastOpen + this.opts.intervalMs
      const gapMs = msg.t - expected
      if (gapMs > 0) {
        this.gaps++
        this.lastGapMs = gapMs
        if (gapMs > this.opts.gapToleranceMs) {
          this.missingFrom = expected
          return { event: 'gap', accepted: [], missingFrom: expected, missingTo: msg.t }
        }
        // a short hole (thin second) is tolerated; the bar is still applied
      }
    }
    this.accept(bar, now)
    return { event: 'accepted', accepted: [bar] }
  }

  /**
   * Replay a REST window after a gap/reconnect. Bars are sorted and de-duplicated, then only the
   * contiguous suffix starting at `lastOpen + interval` is accepted: a hole stops the replay rather
   * than silently skipping it. Returns the accepted bars in order.
   */
  resync(bars: ClosedBar[], now = Date.now()): ClosedBar[] {
    const clean = [...new Map(bars.filter((b) => valid(b)).sort((a, b) => a.t - b.t).map((b) => [b.t, b])).values()]
    const expectedFirst = this.lastOpen == null ? (clean[0]?.t ?? null) : this.lastOpen + this.opts.intervalMs
    if (expectedFirst == null) return []
    let expected = expectedFirst
    const accepted: ClosedBar[] = []
    for (const b of clean) {
      if (b.t < expected) continue
      if (b.t > expected) break // hole: do not skip it
      accepted.push(b)
      expected += this.opts.intervalMs
    }
    if (accepted.length) {
      for (const b of accepted) this.accept(b, now, false)
      this.lastClosedAt = now
      this.missingFrom = null
      this.malformedStreak = 0
    } else if (this.lastOpen != null) {
      this.missingFrom = expectedFirst
    }
    return accepted
  }

  /** Health for decisions. A stale/down feed forbids trailing and new entries. */
  health(now = Date.now()): FeedHealth {
    if (this.connDown) return 'down'
    if (this.malformedStreak > this.opts.maxMalformed) return 'down'
    if (this.lastClosedAt === 0) return 'down'
    if (this.missingFrom != null) return 'gap'
    if (now - this.lastClosedAt > this.opts.staleAfterMs) return 'stale'
    return 'healthy'
  }

  /** Socket opened: no longer down, but still needs a closed bar before it is healthy. */
  markOpen() { this.connDown = false }

  /** Socket closed / errored. */
  markDown() { this.connDown = true }

  private accept(bar: ClosedBar, now: number, bumpSeen = true) {
    this.lastOpen = bar.t
    this.lastClosedAt = now
    if (bumpSeen) this.lastSeenAt = now
    this.missingFrom = null
    this.malformedStreak = 0
  }
}

export type ConnState = 'down' | 'connecting' | 'open'

/** Exponential backoff with jitter; resets on a healthy socket open. */
export class ConnectionGuard {
  state: ConnState = 'down'
  attempts = 0

  constructor(
    private rng: () => number = Math.random,
    private opts = { baseMs: P.feed.backoffBaseMs, capMs: P.feed.backoffCapMs, jitter: P.feed.backoffJitter },
  ) {}

  open() { this.state = 'open'; this.attempts = 0 }

  connecting() { if (this.state !== 'open') this.state = 'connecting' }

  down() { this.state = 'down' }

  /** Delay before the next attempt. Each call counts one failed attempt. */
  nextDelay(): number {
    const exp = Math.min(this.opts.capMs, this.opts.baseMs * 2 ** Math.min(this.attempts, 24))
    const jitter = 1 + (this.rng() * 2 - 1) * this.opts.jitter
    this.attempts++
    return Math.max(0, Math.round(exp * jitter))
  }
}

function valid(m: { t: number; o: number; h: number; l: number; c: number }): boolean {
  return Number.isFinite(m.t) && m.t >= 0 &&
    Number.isFinite(m.o) && m.o > 0 &&
    Number.isFinite(m.h) && m.h > 0 &&
    Number.isFinite(m.l) && m.l > 0 &&
    Number.isFinite(m.c) && m.c > 0 &&
    m.h >= m.l && m.h >= m.o && m.h >= m.c && m.l <= m.o && m.l <= m.c
}

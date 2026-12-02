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

export interface KlineGuardOpts {
  intervalMs?: number
  staleAfterMs?: number
  maxMalformed?: number
  /** Maximum no-trade hole carried forward as flat bars in `process`; a larger hole forces a REST backfill. */
  carryMs?: number
  /** Largest REST-confirmed hole `resync` fills flat; a bigger one stays `gap` for a larger backfill. */
  resyncMaxHoleMs?: number
}

export class KlineGuard {
  /** Open time of the last accepted closed bar. */
  lastOpen: number | null = null
  /** Close of the last accepted (or synthetic) bar; used to fill no-trade seconds. */
  lastClose: number | null = null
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
  private opts: Required<KlineGuardOpts>

  constructor(opts: KlineGuardOpts = {}) {
    this.opts = {
      intervalMs: opts.intervalMs ?? P.trail.tickSeconds * 1000,
      staleAfterMs: opts.staleAfterMs ?? P.feed.staleAfterMs,
      maxMalformed: opts.maxMalformed ?? P.feed.maxMalformed,
      carryMs: opts.carryMs ?? P.feed.carryMs,
      resyncMaxHoleMs: opts.resyncMaxHoleMs ?? P.feed.maxResyncSec * 1000,
    }
  }

  /**
   * One websocket message. Partial (not closed) messages only refresh `lastSeenAt`: acting on them
   * would flicker health every second. A duplicate/out-of-order bar is ignored. Missing seconds up
   * to `carryMs` are filled with flat bars at the previous close (a thin symbol simply did not
   * trade); a larger hole is not accepted and the caller must REST-backfill from `missingFrom`.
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
      if (gapMs > this.opts.carryMs) {
        this.gaps++
        this.lastGapMs = gapMs
        this.missingFrom = expected
        return { event: 'gap', accepted: [], missingFrom: expected, missingTo: msg.t }
      }
      if (gapMs > 0) {
        // No-trade seconds are not a data gap: carry the previous close forward. The real bar is
        // applied afterwards, so a price move inside the hole still triggers on that bar's low.
        this.gaps++
        this.lastGapMs = gapMs
        const accepted: ClosedBar[] = []
        this.fill(expected, msg.t, this.lastClose ?? bar.o, accepted)
        accepted.push(bar)
        for (const b of accepted) this.accept(b, now)
        return { event: 'accepted', accepted }
      }
    }
    this.accept(bar, now)
    return { event: 'accepted', accepted: [bar] }
  }

  /**
   * Replay a REST window after a gap/reconnect. Bars are sorted and de-duplicated. Seconds that REST
   * confirms have no bar are carried forward as flat bars (the symbol did not trade), so a thin symbol
   * cannot leave the feed stuck in `gap` forever. A hole larger than the 1h resync limit is not filled
   * blindly: it stays `gap` for a larger backfill. Returns the accepted bars in order.
   */
  resync(bars: ClosedBar[], now = Date.now()): ClosedBar[] {
    const clean = [...new Map(bars.filter((b) => valid(b)).sort((a, b) => a.t - b.t).map((b) => [b.t, b])).values()]
    if (!clean.length) {
      if (this.lastOpen != null) this.missingFrom = this.lastOpen + this.opts.intervalMs
      return []
    }
    const expectedFirst = this.lastOpen == null ? clean[0]!.t : this.lastOpen + this.opts.intervalMs
    let expected = expectedFirst
    let last = this.lastClose
    const accepted: ClosedBar[] = []
    const maxHole = Math.max(this.opts.intervalMs, this.opts.resyncMaxHoleMs)
    let hole: number | null = null
    for (const b of clean) {
      if (b.t < expected) continue
      if (b.t > expected) {
        if (last == null) {
          // We have no previous close (e.g. a restart boundary), so start at the first REST bar
          // instead of locking the feed on a hole we cannot price.
          expected = b.t
        } else {
          if (b.t - expected > maxHole) { hole = expected; break }
          this.fill(expected, b.t, last, accepted)
          expected = b.t
        }
      }
      accepted.push(b)
      last = b.c
      expected += this.opts.intervalMs
    }
    if (accepted.length) {
      for (const b of accepted) this.accept(b, now, false)
      this.lastClosedAt = now
      // Do not hide a hole after a partially applied prefix: the feed must stay `gap` until the
      // larger backfill covers it (accept() clears missingFrom on every applied bar).
      this.missingFrom = hole
      this.malformedStreak = 0
    } else if (this.lastOpen != null) {
      this.missingFrom = hole ?? expectedFirst
    }
    return accepted
  }

  /** Continue from a known bar (a restart boundary) without replaying it. */
  seedAt(t: number, close?: number | null): void {
    this.lastOpen = t
    if (Number.isFinite(close) && (close as number) > 0) this.lastClose = close as number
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
    this.lastClose = bar.c
    this.lastClosedAt = now
    if (bumpSeen) this.lastSeenAt = now
    this.missingFrom = null
    this.malformedStreak = 0
  }

  /** Flat bars for seconds with no trade, priced at the previous close. */
  private fill(from: number, to: number, close: number, out: ClosedBar[]) {
    const step = this.opts.intervalMs
    for (let t = from; t < to; t += step) out.push({ t, o: close, h: close, l: close, c: close })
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

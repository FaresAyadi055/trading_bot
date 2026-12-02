// 1s kline feed for the dynamic trail (bot/TRAIL_PLAN.md §5).
//
// One socket per held/pending symbol, ref-counted so two bots on the same asset share it. Every
// closed bar goes through KlineGuard; gaps and reconnects trigger a REST backfill that is replayed
// in order. The manager never touches the trail or the DB: `onBars` is the only output.
import { config } from './config'
import { ConnectionGuard, KlineGuard, type FeedHealth, type KlineMsg } from './feed_guard'
import { P } from './params'
import type { ClosedBar } from './trail'

export interface FeedHooks {
  /** Closed bars in order, already de-duplicated. Called once per accepted batch. */
  onBars(symbol: string, bars: ClosedBar[]): void
  /** Health changed for a symbol. */
  onHealth?(symbol: string, health: FeedHealth): void
  /** A restart covered more than the 1s window with 1m klines; the service checks for a blind stop breach. */
  onGap?(symbol: string, gap: { from: number; to: number; low: number; high: number; lastClose: number }): void
  /** Non-fatal transport/backfill problem, for logging. */
  onError?(symbol: string, message: string): void
}

/** The small surface the trail service needs; tests can supply a fake. */
export interface FeedLike {
  /** `lastBarTs` seeds the guard so the backfill starts where the persisted trail left off. */
  acquire(symbol: string, lastBarTs?: number | null): void
  release(symbol: string): void
  health(symbol: string): FeedHealth
  /** Last price seen on the socket (partial bar included), or null when the socket is down. */
  price(symbol: string): number | null
  /** Last `n` closed 1s closes (oldest first), for seeding a new trail at entry. */
  closes(symbol: string, n?: number): number[]
  ensureHealthy(symbol: string, timeoutMs?: number): Promise<boolean>
  symbols(): string[]
  closeAll(): void
}

export interface FeedOpts {
  /** Defaults to `config.binanceWs`; tests point it at a local server. */
  wsBase?: string
  /** REST base for the 1s backfill. Defaults to `config.dataBase`. */
  restBase?: string
  now?: () => number
  backoff?: { baseMs: number; capMs: number; jitter: number }
  staleAfterMs?: number
  carryMs?: number
  maxMalformed?: number
  seedBars?: number
  maxResyncSec?: number
  watchdogMs?: number
}

interface Entry {
  symbol: string
  refs: number
  guard: KlineGuard
  conn: ConnectionGuard
  ws: WebSocket | null
  reconnect: ReturnType<typeof setTimeout> | null
  watchdog: ReturnType<typeof setInterval> | null
  buffer: ClosedBar[]
  backfilling: boolean
  lastBackfillAt: number
  backfillTries: number
  closed: boolean
  lastHealth: FeedHealth
  /** Latest price seen on this socket, partial bars included. Cleared on disconnect. */
  lastPrice: number | null
  /** Recent closed 1s closes (oldest first), used to seed a trail window at entry. */
  recentCloses: number[]
  /** Resume hint from the persisted trail; null when this is a fresh subscription. */
  seedLastBarTs: number | null
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))

export class FeedManager implements FeedLike {
  private entries = new Map<string, Entry>()
  private hooks: FeedHooks
  private wsBase: string
  private restBase: string
  private now: () => number
  private opts: Required<Omit<FeedOpts, 'backoff' | 'now' | 'wsBase' | 'restBase'>> & { backoff: NonNullable<FeedOpts['backoff']> }

  constructor(hooks: FeedHooks, opts: FeedOpts = {}) {
    this.hooks = hooks
    this.wsBase = (opts.wsBase ?? config.binanceWs).replace(/\/$/, '')
    this.restBase = (opts.restBase ?? config.dataBase).replace(/\/$/, '')
    this.now = opts.now ?? Date.now
    this.opts = {
      backoff: opts.backoff ?? { baseMs: P.feed.backoffBaseMs, capMs: P.feed.backoffCapMs, jitter: P.feed.backoffJitter },
      staleAfterMs: opts.staleAfterMs ?? P.feed.staleAfterMs,
      carryMs: opts.carryMs ?? P.feed.carryMs,
      maxMalformed: opts.maxMalformed ?? P.feed.maxMalformed,
      seedBars: opts.seedBars ?? P.trail.seedBars,
      maxResyncSec: opts.maxResyncSec ?? P.feed.maxResyncSec,
      watchdogMs: opts.watchdogMs ?? 1_000,
    }
  }

  /** Subscribe a symbol. Ref-counted: repeated calls for the same symbol share one socket. */
  acquire(symbol: string, lastBarTs?: number | null): void {
    const existing = this.entries.get(symbol)
    if (existing) { existing.refs++; return }
    const entry: Entry = {
      symbol,
      refs: 1,
      guard: new KlineGuard({
        intervalMs: P.trail.tickSeconds * 1000,
        staleAfterMs: this.opts.staleAfterMs,
        carryMs: this.opts.carryMs,
        maxMalformed: this.opts.maxMalformed,
        resyncMaxHoleMs: this.opts.maxResyncSec * 1000,
      }),
      conn: new ConnectionGuard(Math.random, this.opts.backoff),
      ws: null,
      reconnect: null,
      watchdog: null,
      buffer: [],
      backfilling: false,
      lastBackfillAt: 0,
      backfillTries: 0,
      closed: false,
      lastHealth: 'down',
      lastPrice: null,
      recentCloses: [],
      seedLastBarTs: Number.isFinite(lastBarTs as number) && (lastBarTs as number) > 0 ? (lastBarTs as number) : null,
    }
    this.entries.set(symbol, entry)
    entry.watchdog = setInterval(() => this.tick(entry), this.opts.watchdogMs)
    this.connect(entry)
  }

  release(symbol: string): void {
    const entry = this.entries.get(symbol)
    if (!entry) return
    entry.refs--
    if (entry.refs > 0) return
    this.drop(entry)
    this.entries.delete(symbol)
  }

  health(symbol: string): FeedHealth {
    return this.entries.get(symbol)?.guard.health(this.now()) ?? 'down'
  }

  /** Latest socket price (partial bar included) or null when no fresh tick is available. */
  price(symbol: string): number | null {
    return this.entries.get(symbol)?.lastPrice ?? null
  }

  /** Last `n` closed 1s closes (oldest first); empty when the feed has no window yet. */
  closes(symbol: string, n = P.trail.seedBars): number[] {
    const a = this.entries.get(symbol)?.recentCloses ?? []
    return a.slice(Math.max(0, a.length - n))
  }

  /** Symbols currently subscribed, for the dashboard / status. */
  symbols(): string[] { return [...this.entries.keys()].sort() }

  /** Give the feed one REST chance to become healthy (entry gate, bot/TRAIL_PLAN.md §7.2). */
  async ensureHealthy(symbol: string, timeoutMs = 3_000): Promise<boolean> {
    const entry = this.entries.get(symbol)
    if (!entry) return false
    const until = Date.now() + timeoutMs
    while (Date.now() < until) {
      if (entry.guard.health(this.now()) === 'healthy') return true
      if (!entry.backfilling && entry.ws?.readyState === WebSocket.OPEN) {
        try { await this.backfill(entry) }
        catch (e) { this.hooks.onError?.(symbol, `backfill failed: ${e instanceof Error ? e.message : String(e)}`) }
      }
      await delay(50)
    }
    return entry.guard.health(this.now()) === 'healthy'
  }

  closeAll(): void {
    for (const entry of [...this.entries.values()]) this.drop(entry)
    this.entries.clear()
  }

  private connect(entry: Entry) {
    if (entry.closed) return
    entry.conn.connecting()
    const ws = new WebSocket(`${this.wsBase}/${entry.symbol.toLowerCase()}@kline_1s`)
    entry.ws = ws
    ws.onopen = () => {
      if (entry.closed) return
      entry.conn.open()
      entry.guard.markOpen()
      this.pushHealth(entry)
      void this.resume(entry)
    }
    ws.onmessage = (ev) => this.onMessage(entry, ev.data)
    ws.onerror = () => { try { ws.close() } catch { /* already closing */ } }
    ws.onclose = () => {
      if (entry.ws === ws) entry.ws = null
      if (entry.closed) return
      entry.seedLastBarTs = entry.guard.lastOpen
      entry.guard.markDown()
      entry.conn.down()
      entry.buffer = []
      entry.lastPrice = null
      this.pushHealth(entry)
      this.schedule(entry)
    }
  }

  private schedule(entry: Entry) {
    if (entry.closed || entry.reconnect != null) return
    const ms = entry.conn.nextDelay()
    entry.conn.connecting()
    entry.reconnect = setTimeout(() => { entry.reconnect = null; this.connect(entry) }, ms)
  }

  private onMessage(entry: Entry, raw: string | Buffer | ArrayBuffer) {
    let parsed: unknown
    try { parsed = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw as ArrayBuffer)) }
    catch { this.hooks.onError?.(entry.symbol, 'malformed websocket frame'); return }
    const root = parsed as { k?: Record<string, unknown> }
    const k = root.k ?? (parsed as Record<string, unknown>)
    const msg: KlineMsg = {
      t: Number(k.t), o: Number(k.o), h: Number(k.h), l: Number(k.l), c: Number(k.c),
      closed: k.x === true,
    }
    if (Number.isFinite(msg.c) && msg.c > 0) entry.lastPrice = msg.c
    if (entry.backfilling) {
      if (msg.closed && validBar(msg)) entry.buffer.push({ t: msg.t, o: msg.o, h: msg.h, l: msg.l, c: msg.c })
      return
    }
    const r = entry.guard.process(msg, this.now())
    if (r.event === 'accepted') this.emit(entry, r.accepted)
    else if (r.event === 'gap') void this.backfill(entry)
    this.pushHealth(entry)
  }

  private emit(entry: Entry, bars: ClosedBar[]) {
    if (!bars.length) return
    for (const b of bars) entry.recentCloses.push(b.c)
    const overflow = entry.recentCloses.length - P.trail.seedBars
    if (overflow > 0) entry.recentCloses.splice(0, overflow)
    this.hooks.onBars(entry.symbol, bars)
  }

  private pushHealth(entry: Entry) {
    const h = entry.guard.health(this.now())
    if (h === entry.lastHealth) return
    entry.lastHealth = h
    this.hooks.onHealth?.(entry.symbol, h)
  }

  private tick(entry: Entry) {
    if (entry.closed) return
    const h = entry.guard.health(this.now())
    this.pushHealth(entry)
    if (h !== 'stale') return
    // A silent socket on a thin symbol is not automatically a reconnect: try REST first.
    const now = this.now()
    if (!entry.backfilling && entry.ws?.readyState === WebSocket.OPEN && now - entry.lastBackfillAt >= this.opts.watchdogMs) {
      void this.backfill(entry).then((ok) => {
        if (ok || entry.closed) return
        // backfill could not restore the feed: force a reconnect to reset the stream
        try { entry.ws?.close() } catch { /* already closed */ }
      })
    }
  }

  /**
   * First backfill after a (re)connect. A persisted `lastBarTs` inside the 1s window resumes there;
   * an older one is covered with 1m klines first (a blind-breach check), then the last window is
   * seeded in 1s. This avoids replaying hours of stale seconds while still detecting a missed stop.
   */
  private async resume(entry: Entry): Promise<void> {
    const seed = entry.seedLastBarTs
    entry.seedLastBarTs = null
    const now = this.now()
    if (seed != null && seed > 0) {
      const boundary = now - this.opts.maxResyncSec * 1000
      if (seed < boundary) {
        let last1m: ClosedBar | null = null
        try {
          // Cover the whole old gap with 1m klines (the 1s path only replays the last hour). Cap the
          // request count at one week: beyond that the exchange stop is the protection of record.
          const maxBars = Math.min(10_000, Math.ceil((boundary - seed) / 60_000) + 2)
          const bars = await this.fetchRange(entry.symbol, seed + 1_000, boundary, '1m', maxBars)
          if (bars.length) {
            let low = Infinity
            let high = -Infinity
            for (const b of bars) { low = Math.min(low, b.l); high = Math.max(high, b.h) }
            last1m = bars[bars.length - 1]!
            this.hooks.onGap?.(entry.symbol, { from: seed + 1_000, to: last1m.t, low, high, lastClose: last1m.c })
          }
        } catch (e) {
          this.hooks.onError?.(entry.symbol, `1m gap check failed: ${e instanceof Error ? e.message : String(e)}`)
        }
        // Resume the 1s replay at the 1h boundary, not at the stale seed: otherwise the last hour
        // is never fetched and the 59 minutes between the 1m check and the seed are never covered.
        // On a 1m failure we still recover the current feed; the exchange resting stop covers the gap.
        entry.guard.seedAt(boundary, last1m?.c ?? null)
      } else if (seed <= now) {
        entry.guard.seedAt(seed)
      }
    }
    await this.backfill(entry)
  }

  /** Fetch + replay the missing 1s range. Returns true when a contiguous range was accepted. */
  private async backfill(entry: Entry): Promise<boolean> {
    if (entry.closed || entry.backfilling) return false
    entry.backfilling = true
    entry.lastBackfillAt = this.now()
    let needsMore = false
    let acceptedCount = 0
    try {
      const to = this.now()
      const from = entry.guard.lastOpen != null
        ? entry.guard.lastOpen + P.trail.tickSeconds * 1000
        : to - this.opts.seedBars * P.trail.tickSeconds * 1000
      const bars = await this.fetchRange(entry.symbol, from, to)
      const accepted = entry.guard.resync(bars, this.now())
      this.emit(entry, accepted)
      acceptedCount = accepted.length
      if (accepted.length) entry.backfillTries = 0
    } catch (e) {
      entry.backfillTries++
      this.hooks.onError?.(entry.symbol, `backfill failed: ${e instanceof Error ? e.message : String(e)}`)
      return false
    } finally {
      entry.backfilling = false
      // Bars that arrived during the fetch were buffered; replay them now, in order.
      const buffered = entry.buffer
      entry.buffer = []
      for (const b of buffered) {
        if (entry.guard.lastOpen != null && b.t <= entry.guard.lastOpen) continue
        const r = entry.guard.process({ ...b, closed: true }, this.now())
        if (r.event === 'accepted') { this.emit(entry, r.accepted); acceptedCount += r.accepted.length }
        else if (r.event === 'gap') { needsMore = true; break }
      }
      this.pushHealth(entry)
      if (needsMore) {
        if (entry.backfillTries++ < 3) void this.backfill(entry)
        else { entry.backfillTries = 0; try { entry.ws?.close() } catch { /* already closed */ } }
      }
    }
    return acceptedCount > 0 && !needsMore
  }

  private async fetchRange(symbol: string, from: number, to: number, interval: '1s' | '1m' = '1s', maxBars = this.opts.maxResyncSec): Promise<ClosedBar[]> {
    const out: ClosedBar[] = []
    const step = interval === '1m' ? 60_000 : P.trail.tickSeconds * 1000
    let start = Math.floor(from / step) * step
    while (start <= to && out.length < maxBars) {
      const url = `${this.restBase}/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&startTime=${start}&endTime=${to}&limit=1000`
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000) })
      if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
      const rows = await res.json() as unknown[]
      if (!Array.isArray(rows) || rows.length === 0) break
      const before = out.length
      for (const row of rows) {
        const a = row as (string | number)[]
        const b = { t: Number(a[0]), o: Number(a[1]), h: Number(a[2]), l: Number(a[3]), c: Number(a[4]) }
        if (validBar(b)) out.push(b)
      }
      if (out.length === before) break
      if (rows.length < 1_000) break
      const lastT = Number((rows[rows.length - 1] as (string | number)[])[0])
      const next = lastT + step
      if (!(next > start)) break
      start = next
    }
    return out
  }

  private drop(entry: Entry) {
    entry.closed = true
    entry.lastPrice = null
    if (entry.reconnect != null) { clearTimeout(entry.reconnect); entry.reconnect = null }
    if (entry.watchdog != null) { clearInterval(entry.watchdog); entry.watchdog = null }
    const ws = entry.ws
    entry.ws = null
    if (ws) { try { ws.close() } catch { /* already closed */ } }
  }
}

function validBar(b: { t: number; o: number; h: number; l: number; c: number }): boolean {
  return Number.isFinite(b.t) && b.t >= 0 &&
    Number.isFinite(b.o) && b.o > 0 && Number.isFinite(b.h) && b.h > 0 &&
    Number.isFinite(b.l) && b.l > 0 && Number.isFinite(b.c) && b.c > 0
}

// ---------------------------------------------------------------- process-wide feed
let current: FeedLike | null = null
/** The feed used by the entry gate and the trail service; null when the worker is disabled / tests. */
export const currentFeed = (): FeedLike | null => current
export const setCurrentFeed = (f: FeedLike | null) => { current = f }

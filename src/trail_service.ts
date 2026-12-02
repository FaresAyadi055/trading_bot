// Dynamic trail service (bot/TRAIL_PLAN.md §7): the bridge between the 1s kline feed and the positions.
//
// FeedManager owns the socket; this module owns the decisions. For every accepted 1s batch it re-reads the
// bot state inside a transaction, advances the trail, persists `S` and (when needed) writes the exit intent.
// It never places an order: `executeBot()` performs the sell, exactly like the rest of the live path.
import { tx } from './db'
import { feedWants, listBots, loadState, saveState, writeFx } from './bots'
import { executeBot } from './live'
import { barIndex, barOpen } from './time'
import { onClosedBar, type ClosedBar } from './trail'
import { FeedManager, setCurrentFeed, type FeedLike, type FeedOpts } from './feed'
import type { FeedHealth } from './feed_guard'
import { newFx } from './types'

type Runner = (botId: string, now?: number, waitMs?: number) => Promise<void>

export class TrailService {
  private acquired = new Set<string>()

  constructor(readonly feed: FeedLike, private run: Runner = executeBot) {}

  /** One accepted (contiguous) batch of closed 1s bars for a symbol. */
  onBars(symbol: string, bars: ClosedBar[]): void {
    if (!bars.length) return
    const now = Date.now()
    for (const bot of listBots()) {
      if (bot.trail_mode !== 'dynamic') continue
      const { st } = loadState(bot.id)
      if (!st.position || st.position.symbol !== symbol || !st.position.trail) continue
      let exited = false
      tx(() => {
        // Re-read inside the transaction: a 1h bar may have run manage() between our first read and now.
        const { st: cur, last } = loadState(bot.id)
        const pos = cur.position
        if (!pos || pos.symbol !== symbol || !pos.trail || cur.exitNow) return
        const fx = newFx()

        // Blind / live-price check first: on recovery a stale gap must not be replayed as a historical fill.
        const px = this.feed.price(symbol)
        if (px != null && px > 0 && px <= pos.trail.s) {
          const why = pos.ratcheted ? 'STOP' : 'HARD_STOP'
          this.exitNow(cur, pos, px, why)
          fx.events.push({ ts: now, kind: 'exit_triggered', symbol, detail: `live price ${px} <= trail ${pos.trail.s}` })
          exited = true
        } else {
          for (const b of bars) {
            if (pos.trail.lastBarTs != null && b.t <= pos.trail.lastBarTs) continue
            const action = onClosedBar(pos.trail, b)
            pos.stop = pos.trail.s
            pos.restingStop = Math.max(pos.restingStop, pos.stop)
            pos.ratcheted = pos.stop > pos.initialStop
            if (action.kind === 'exit') {
              const why = action.why === 'lag' ? 'TRAIL' : pos.ratcheted ? 'STOP' : 'HARD_STOP'
              this.exitNow(cur, pos, action.level, why)
              fx.events.push({ ts: now, kind: 'exit_triggered', symbol, detail: `trail ${action.why} at ${action.level}` })
              exited = true
              break
            }
          }
        }
        saveState(bot.id, cur, last)
        writeFx(bot.id, fx)
      })
      if (exited) this.runExit(bot.id)
    }
  }

  /** A health transition. On recovery, re-check the live price before the buffered bars are replayed. */
  onHealth(symbol: string, health: FeedHealth): void {
    if (health !== 'healthy') return
    const px = this.feed.price(symbol)
    if (px == null || !(px > 0)) return
    for (const bot of listBots()) {
      if (bot.trail_mode !== 'dynamic') continue
      const { st } = loadState(bot.id)
      if (!st.position || st.position.symbol !== symbol || !st.position.trail || st.exitNow) continue
      if (px > st.position.trail.s) continue
      let exited = false
      tx(() => {
        const { st: cur, last } = loadState(bot.id)
        const pos = cur.position
        if (!pos || pos.symbol !== symbol || !pos.trail || cur.exitNow) return
        if (px > pos.trail.s) return
        this.exitNow(cur, pos, px, pos.ratcheted ? 'STOP' : 'HARD_STOP')
        const fx = newFx()
        fx.events.push({ ts: Date.now(), kind: 'exit_triggered', symbol, detail: `feed recovery: live price ${px} <= trail ${pos.trail.s}` })
        saveState(bot.id, cur, last)
        writeFx(bot.id, fx)
        exited = true
      })
      if (exited) this.runExit(bot.id)
    }
  }

  /** A restart gap covered with 1m klines: a low at/below S is a blind breach, exit at the live price. */
  onGap(symbol: string, gap: { low: number; lastClose: number }): void {
    const px = this.feed.price(symbol) ?? gap.lastClose
    if (!(px > 0)) return
    for (const bot of listBots()) {
      if (bot.trail_mode !== 'dynamic') continue
      const { st } = loadState(bot.id)
      const pos = st.position
      if (!pos || pos.symbol !== symbol || !pos.trail || st.exitNow) continue
      if (!(gap.low <= pos.trail.s)) continue
      let exited = false
      tx(() => {
        const { st: cur, last } = loadState(bot.id)
        const p = cur.position
        if (!p || p.symbol !== symbol || !p.trail || cur.exitNow || !(gap.low <= p.trail.s)) return
        this.exitNow(cur, p, px, p.ratcheted ? 'STOP' : 'HARD_STOP')
        const fx = newFx()
        fx.events.push({ ts: Date.now(), kind: 'exit_triggered', symbol, detail: `restart gap low ${gap.low} <= trail ${p.trail.s}; exit at live price ${px}` })
        saveState(bot.id, cur, last)
        writeFx(bot.id, fx)
        exited = true
      })
      if (exited) this.runExit(bot.id)
    }
  }

  /** Keep one feed subscription per symbol a dynamic bot needs (held position or pending entry). */
  sync(): void {
    const wants = feedWants()
    const want = new Map(wants.map((w) => [w.symbol, w.lastBarTs]))
    for (const s of [...this.acquired]) {
      if (want.has(s)) continue
      this.feed.release(s)
      this.acquired.delete(s)
    }
    for (const [s, lastBarTs] of want) {
      if (this.acquired.has(s)) continue
      this.feed.acquire(s, lastBarTs)
      this.acquired.add(s)
    }
  }

  close(): void {
    this.feed.closeAll()
    this.acquired.clear()
  }

  /** Per-symbol feed health / price for `/api/status` and the dashboard. */
  status() {
    return {
      symbols: this.feed.symbols().map((symbol) => ({ symbol, health: this.feed.health(symbol), price: this.feed.price(symbol) })),
    }
  }

  /**
   * Run the live executor for an exit. `executeBot` normally returns immediately when another order
   * for the bot is in flight; ask it to wait briefly so a 1s trail exit is not deferred to the 15s
   * monitor tick. A failed sell still falls back to the monitor's retry/back-off path.
   */
  private runExit(botId: string): void {
    void this.run(botId, undefined, 5_000).catch((e) => console.error('[trail] exit', botId, e))
  }

  private exitNow(
    st: NonNullable<ReturnType<typeof loadState>['st']>,
    pos: NonNullable<NonNullable<ReturnType<typeof loadState>['st']>['position']>,
    level: number,
    reason: string,
  ) {
    if (st.exitNow) return
    // The 1s bar's open time is inside the current 1h bar: book the exit on that bar, like the live path.
    const t = barOpen(Date.now())
    st.exitNow = { reason, bar: barIndex(t), t }
    pos.stop = Math.max(pos.stop, level)
    pos.restingStop = Math.max(pos.restingStop, pos.stop)
    pos.ratcheted = pos.stop > pos.initialStop
  }
}

// ---------------------------------------------------------------- process-wide service
let active: TrailService | null = null

export interface StartOpts {
  /** Tests can inject a fake feed; production builds a FeedManager against `BINANCE_WS_URL`. */
  feed?: FeedLike
  run?: Runner
  feedOpts?: FeedOpts
}

export function startTrailService(opts: StartOpts = {}): TrailService {
  active?.close()
  let svc!: TrailService
  const feed = opts.feed ?? new FeedManager({
    onBars: (symbol, bars) => svc.onBars(symbol, bars),
    onHealth: (symbol, health) => svc.onHealth(symbol, health),
    onGap: (symbol, gap) => svc.onGap(symbol, gap),
    onError: (symbol, message) => console.error(`[feed] ${symbol}: ${message}`),
  }, opts.feedOpts)
  svc = new TrailService(feed, opts.run)
  setCurrentFeed(feed)
  active = svc
  svc.sync()
  return svc
}

export const trailService = (): TrailService | null => active
export function syncFeeds(): void { active?.sync() }
export function stopTrailService(): void {
  if (!active) return
  active.close()
  active = null
  setCurrentFeed(null)
}

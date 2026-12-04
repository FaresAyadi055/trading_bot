// 1s kline feed for open positions.
//
// One combined websocket carries every symbol a bot is currently trading. It feeds the 1s stop / take-profit
// trigger in src/live.ts, replacing the 15s REST price poll while the socket is healthy. The 15s REST monitor
// stays as the reconciliation + backstop path, so a dead socket only costs latency, never protection.
//
// The feed is deliberately dumb: it only remembers the latest 1s kline per symbol and never touches the DB or
// the engine. `sync()` replaces the subscription set; the socket reconnects with back-off and is considered
// stale when no frame arrives for `staleMs`.
import { config } from './config'

export type FeedHealth = 'down' | 'connecting' | 'healthy' | 'stale'

export interface FeedTick {
  /** Latest 1s close (the current price). */
  price: number
  high: number
  low: number
  /** Local time the tick was received. */
  at: number
}

/** Small surface used by src/live.ts; tests can inject a fake. */
export interface PriceFeedLike {
  /** Replace the subscribed symbol set. A no-op when the set is unchanged. */
  sync(symbols: string[]): void
  /** Latest fresh 1s close, or null when the socket is down / stale. */
  price(symbol: string): number | null
  tick(symbol: string): FeedTick | null
  health(): FeedHealth
  symbols(): string[]
  close(): void
}

const RECONNECT_BASE_MS = 1_000
const RECONNECT_CAP_MS = 30_000
const WATCHDOG_MS = 1_000

export class PriceFeed implements PriceFeedLike {
  private ws: WebSocket | null = null
  private want: string[] = []
  private ticks = new Map<string, FeedTick>()
  private open = false
  private lastMsgAt = 0
  private attempt = 0
  private reconnect: ReturnType<typeof setTimeout> | null = null
  private watchdog: ReturnType<typeof setInterval> | null = null
  private closed = false

  constructor(
    private wsBase = config.binanceWs,
    private staleMs = config.feedStaleMs,
    private now: () => number = Date.now,
  ) {
    this.watchdog = setInterval(() => this.check(), WATCHDOG_MS)
    // The watchdog must not keep a test process (or a shutdown) alive.
    ;(this.watchdog as unknown as { unref?: () => void }).unref?.()
  }

  sync(symbols: string[]) {
    const next = [...new Set(symbols.map((s) => s.toUpperCase()).filter(Boolean))].sort()
    if (next.join() === this.want.join()) return
    this.want = next
    for (const s of [...this.ticks.keys()]) if (!next.includes(s)) this.ticks.delete(s)
    this.disconnect()
    if (next.length) this.connect()
  }

  price(symbol: string): number | null {
    return this.tick(symbol)?.price ?? null
  }

  tick(symbol: string): FeedTick | null {
    const t = this.ticks.get(symbol.toUpperCase())
    return t && this.now() - t.at <= this.staleMs ? t : null
  }

  health(): FeedHealth {
    if (this.closed || !this.want.length) return 'down'
    if (!this.open) return this.ws || this.reconnect ? 'connecting' : 'down'
    return this.now() - this.lastMsgAt > this.staleMs ? 'stale' : 'healthy'
  }

  symbols(): string[] { return [...this.want] }

  close() {
    this.closed = true
    this.disconnect()
    if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = null }
    this.ticks.clear()
  }

  private connect() {
    if (this.closed || !this.want.length || this.ws) return
    const streams = this.want.map((s) => `${s.toLowerCase()}@kline_1s`).join('/')
    let ws: WebSocket
    try { ws = new WebSocket(`${this.wsBase.replace(/\/$/, '')}/stream?streams=${streams}`) }
    catch (e) { console.error('[feed] connect failed:', e); this.schedule(); return }
    this.ws = ws
    this.lastMsgAt = this.now() // a slow handshake is not a stale socket
    ws.onopen = () => {
      if (this.ws !== ws) return
      this.open = true
      this.attempt = 0
      this.lastMsgAt = this.now()
    }
    ws.onmessage = (ev) => { if (this.ws === ws) this.onMessage(ev.data) }
    ws.onerror = () => { try { ws.close() } catch { /* already closing */ } }
    ws.onclose = () => {
      if (this.ws !== ws) return
      this.ws = null
      this.open = false
      if (!this.closed) this.schedule()
    }
  }

  private onMessage(raw: string | Buffer | ArrayBuffer) {
    let j: any
    try { j = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw as ArrayBuffer)) }
    catch { return }
    const k = j?.data?.k ?? j?.k
    if (!k) return
    const symbol = String(k.s ?? j?.data?.s ?? j?.s ?? '').toUpperCase()
    const price = Number(k.c)
    if (!symbol || !(price > 0)) return
    const high = Number(k.h)
    const low = Number(k.l)
    const at = this.now()
    this.lastMsgAt = at
    this.ticks.set(symbol, { price, high: high > 0 ? high : price, low: low > 0 ? low : price, at })
  }

  /** Close a silent socket so the reconnect path resets it. */
  private check() {
    if (this.closed || !this.want.length) return
    if (this.ws) {
      if (this.open && this.now() - this.lastMsgAt > this.staleMs) { try { this.ws.close() } catch { /* already closing */ } }
      return
    }
    if (!this.reconnect) this.connect()
  }

  private schedule() {
    if (this.closed || this.reconnect) return
    const cap = Math.min(RECONNECT_CAP_MS, RECONNECT_BASE_MS * 2 ** Math.min(this.attempt++, 5))
    const ms = cap / 2 + Math.random() * (cap / 2)
    this.reconnect = setTimeout(() => { this.reconnect = null; this.connect() }, ms)
    ;(this.reconnect as unknown as { unref?: () => void }).unref?.()
  }

  private disconnect() {
    if (this.reconnect) { clearTimeout(this.reconnect); this.reconnect = null }
    const ws = this.ws
    this.ws = null
    this.open = false
    if (ws) { try { ws.close() } catch { /* already closed */ } }
  }
}

// ---------------------------------------------------------------- process-wide feed
// Kept on globalThis so `bun run --hot` does not leak a socket per reload; tests inject a fake with setPriceFeed.
declare global { var __tbFeed: PriceFeedLike | undefined }
let current: PriceFeedLike | null = null
export const currentPriceFeed = (): PriceFeedLike | null => globalThis.__tbFeed ?? current
export const setPriceFeed = (f: PriceFeedLike | null) => { current = f; globalThis.__tbFeed = f ?? undefined }
/** (Re)start the real feed on boot; a hot reload closes the previous socket instead of leaking it. */
export function startPriceFeed(): PriceFeedLike {
  const previous = globalThis.__tbFeed ?? current
  if (previous) { try { previous.close() } catch { /* already closed */ } }
  const feed = new PriceFeed()
  current = feed
  globalThis.__tbFeed = feed
  return feed
}

// Bun Worker: the only place that talks to the Binance public REST API. It fetches closed 1h candles for the
// symbols the main thread asks for, refreshes the dynamic universe twice a day, and posts the results back.
// No websocket: one timer wakes the worker just after every 1h boundary, so it is idle in between.
//
// REST budget (important on a Pi Zero 2W): a conservative weight limiter (<=1200 weight/min, Binance allows 6000),
// request spacing, 429/418 Retry-After handling, one exchangeInfo / ticker call for the whole market, a 24h-volume
// pre-filter, and a single kline request per surviving candidate (enough bars for the 450-bar history check and
// the 30-day median daily volume, which also yields the exact 24h volume).
import { P } from './params'
import { BARS_PER_DAY, BAR_INTERVAL, BAR_MS, lastClosedBar } from './time'
import { historyCheck, eligibleSymbol, liquidityOk, medianDailyVolume, quoteVolume24h, selectUniverse, type UniverseCandidate } from './universe'
import type { Candle } from './types'

declare const self: { postMessage(m: unknown): void; onmessage: ((e: { data: any }) => void) | null }
const GRACE_MS = 10 * 60_000 // keep retrying a lagging symbol this long after the bar closed
const MAX_WEIGHT_PER_MIN = 1200 // Binance's IP limit is 6000/min; stay far below it
const MIN_GAP_MS = 40

let base = 'https://api.binance.com'
let delay = 5000
let tagsUrl = ''
/** MODE=test (paper): keep `Monitoring`-tagged assets. Defaults to the live behaviour until config arrives. */
let allowMonitoring = false
let symbols: { symbol: string; since: number | null }[] = []
let timer: ReturnType<typeof setTimeout> | null = null
let running = false
let dirty = false
let universeRunning = false
let exchangeInfoCache: { at: number; list: any[] } | null = null

const post = (m: unknown) => self.postMessage(m)
const sleep = (ms: number) => Bun.sleep(Math.max(0, ms))

// ---------------------------------------------------------------- rate limiter
let weightUsed = 0
let windowStart = 0
let blockedUntil = 0
let lastStart = 0

async function acquire(weight: number) {
  for (;;) {
    const now = Date.now()
    if (now < blockedUntil) { await sleep(blockedUntil - now); continue }
    if (now - windowStart >= 60_000) { windowStart = now; weightUsed = 0 }
    if (weightUsed + weight <= MAX_WEIGHT_PER_MIN) { weightUsed += weight; break }
    await sleep(windowStart + 60_000 - now + 50)
  }
  const wait = lastStart + MIN_GAP_MS - Date.now()
  if (wait > 0) await sleep(wait)
  lastStart = Date.now()
}

class FetchError extends Error { constructor(msg: string, public retryAfterMs: number | null, public permanent = false) { super(msg) } }

async function getJson(url: string, weight: number): Promise<any> {
  await acquire(weight)
  let res: Response
  try { res = await fetch(url, { signal: AbortSignal.timeout(20_000) }) }
  catch (e) { throw new FetchError(`network error: ${String(e)}`, null) }
  if (res.status === 429 || res.status === 418) {
    const ms = (Number(res.headers.get('retry-after')) || 60) * 1000
    blockedUntil = Math.max(blockedUntil, Date.now() + ms)
    throw new FetchError(`HTTP ${res.status} (rate limited)`, ms)
  }
  if (res.status === 400) throw new FetchError(`HTTP 400 (symbol rejected by Binance)`, null, true)
  if (!res.ok) throw new FetchError(`HTTP ${res.status}`, null)
  try { return await res.json() } catch { throw new FetchError('invalid JSON', null) }
}

async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  let i = 0
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await fn(items[i++]!) }))
}

// ---------------------------------------------------------------- public endpoints
async function exchangeInfo(): Promise<any[]> {
  if (exchangeInfoCache && Date.now() - exchangeInfoCache.at < 6 * 3600_000) return exchangeInfoCache.list
  const j = await getJson(`${base}/api/v3/exchangeInfo`, 20)
  const list = (j.symbols ?? []) as any[]
  exchangeInfoCache = { at: Date.now(), list }
  return list
}

/**
 * Monitoring / bStocks tags from Binance's public product metadata. exchangeInfo does not expose them, so
 * this is a best-effort extra request; a failure simply means the tag layer is skipped for this scan.
 */
let tagCache: { at: number; tags: Map<string, string[]> } | null = null
async function symbolTags(): Promise<Map<string, string[]>> {
  if (!tagsUrl) return new Map()
  if (tagCache && Date.now() - tagCache.at < 6 * 3600_000) return tagCache.tags
  try {
    // Plain fetch, not getJson: this host is not the market-data API, so its rate-limit headers must not
    // pause the candle worker's shared backoff.
    const res = await fetch(tagsUrl, { signal: AbortSignal.timeout(15_000), headers: { accept: 'application/json' } })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const j: any = await res.json()
    const tags = new Map<string, string[]>()
    for (const p of j?.data ?? []) if (p?.s && Array.isArray(p.tags)) tags.set(p.s, p.tags)
    tagCache = { at: Date.now(), tags }
    return tags
  } catch (e) {
    console.warn('[universe] tag metadata unavailable, monitoring/bStocks filter skipped:', String(e))
    return new Map()
  }
}

async function ticker24h(): Promise<Map<string, { quoteVolume: number }>> {
  const rows = (await getJson(`${base}/api/v3/ticker/24hr`, 40)) as any[]
  return new Map(rows.map((r) => [r.symbol, { quoteVolume: Number(r.quoteVolume) }]))
}

/** Binance klines request weight by `limit`: 1–100 → 1, 101–500 → 2, 501–1000 → 5, 1001–1500 → 10. */
const klineWeight = (limit: number) => (limit <= 100 ? 1 : limit <= 500 ? 2 : limit <= 1000 ? 5 : 10)

/** Klines. `since` null = newest `bars` candles; otherwise only the missing tail (bot timeframe only). */
async function klines(symbol: string, since: number | null, bars = 1000, interval = BAR_INTERVAL): Promise<Candle[]> {
  const now = Date.now()
  const stale = since == null || (now - since) / BAR_MS > 990
  const limit = stale ? bars : Math.min(bars, Math.max(2, Math.ceil((now - since) / BAR_MS) + 2))
  const url = `${base}/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}${stale ? '' : `&startTime=${since}`}`
  const rows = (await getJson(url, klineWeight(limit))) as any[][]
  return rows.filter((r) => Number(r[6]) < now).map((r) => ({ t: Number(r[0]), o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] }))
}

// ---------------------------------------------------------------- candle cycle (one per bar)
async function cycle() {
  if (running) { dirty = true; return }
  running = true; dirty = false
  if (timer) clearTimeout(timer)
  let retryMs = 0
  let hadError = false
  const want = (ms: number) => { retryMs = retryMs ? Math.min(retryMs, ms) : ms }
  try {
    const expected = Math.floor(Date.now() / BAR_MS) * BAR_MS - BAR_MS
    // only symbols that are missing the latest closed candle need a request
    const todo = symbols.filter((s) => s.since == null || s.since < expected)
    await pool(todo, 2, async (s) => {
      try {
        const cs = await klines(s.symbol, s.since)
        if (cs.length) { s.since = cs[cs.length - 1]!.t; post({ type: 'candles', symbol: s.symbol, candles: cs }) }
        if ((!cs.length || s.since! < expected) && Date.now() < expected + BAR_MS + GRACE_MS) want(15_000) // newest candle not visible yet
      } catch (e) {
        hadError = true
        post({ type: 'error', symbol: s.symbol, message: String(e), permanent: e instanceof FetchError && e.permanent })
        if (!(e instanceof FetchError && e.permanent)) want(e instanceof FetchError && e.retryAfterMs ? e.retryAfterMs : 30_000)
      }
    })
    post({ type: 'cycleDone', at: Date.now(), ok: !hadError })
  } finally {
    running = false
    const next = (Math.floor(Date.now() / BAR_MS) + 1) * BAR_MS + delay
    const wait = retryMs ? Math.min(retryMs, next - Date.now()) : next - Date.now()
    timer = setTimeout(cycle, Math.max(1000, wait))
    if (dirty) { clearTimeout(timer); void cycle() } // a config change arrived mid-cycle
  }
}

// ---------------------------------------------------------------- dynamic universe scan
// Three layers only: eligibility (exchangeInfo + product tags), liquidity (24h volume AND a 30-day median
// daily volume), and >=450 contiguous bars. Survivors rank by 24h volume and cap at `maxAssets`.
interface UniverseReq { id: number; maxAssets: number; slot: number }

/** The scan must never overlap a candle fetch: both read the same bars and share the rate budget. */
async function awaitIdle(deadlineMs = 5 * 60_000): Promise<void> {
  const deadline = Date.now() + deadlineMs
  while (running && Date.now() < deadline) await sleep(500)
}

/**
 * Wait until the exchange has published the bar the snapshot is anchored on. The universe snapshot and the
 * signal pass must be built from the same closed bar: ranking on a tail that is one bar short would shift every
 * median window and admit/drop assets for a whole slot.
 */
async function awaitBar(expect: number, deadlineMs = 120_000): Promise<boolean> {
  const deadline = Date.now() + deadlineMs
  for (;;) {
    try {
      const c = await klines(P.regimeAnchor, null, 2)
      const last = c.length ? c[c.length - 1]!.t : 0
      if (last >= expect) return true
    } catch { /* retry until the deadline */ }
    if (Date.now() >= deadline) return false
    await sleep(5_000)
  }
}

async function scanUniverse(req: UniverseReq) {
  if (universeRunning) { post({ type: 'universeError', id: req.id, message: 'a universe scan is already running' }); return }
  universeRunning = true
  const started = Date.now()
  try {
    await awaitIdle()
    const info = await exchangeInfo()
    const tags = await symbolTags()
    const eligible = info.filter((s) => eligibleSymbol({ ...s, tags: tags.get(s.symbol) }, { allowMonitoring }))
    const ticker = await ticker24h()
    // The ticker is only a cheap pre-filter: the exact 24h volume is re-measured from closed 1h candles below.
    // Half the floor leaves room for the difference between the rolling window and the bar-aligned one.
    const preFloor = P.universe.volume24hMinUsd * 0.5
    const pre = eligible
      .filter((s) => (ticker.get(s.symbol)?.quoteVolume ?? 0) >= preFloor)
      .sort((a, b) => (ticker.get(b.symbol)?.quoteVolume ?? 0) - (ticker.get(a.symbol)?.quoteVolume ?? 0))

    // Anchor the snapshot on the newest bar that is closed right now, and do not rank until it is published.
    const expect = lastClosedBar()
    if (!(await awaitBar(expect))) {
      post({ type: 'universeError', id: req.id, retryable: true, message: `bar ${new Date(expect).toISOString()} is not published yet` })
      return
    }
    // One request per symbol covers both the 450-bar history check and the 30 complete days of the median
    // (30 x 24 = 720 bars at 1h), with 2 spare bars: one for the still-open candle, one of margin.
    const need = Math.max(P.universe.historyBars, P.universe.medianDailyDays * BARS_PER_DAY) + 2

    const candidates: UniverseCandidate[] = []
    let done = 0, stale = 0, noVolume = 0
    for (const s of pre) {
      try {
        const cs = await klines(s.symbol, null, need)
        // Anchor every symbol on the snapshot bar, even if this scan spans the next bar boundary: a symbol that is
        // behind the bar, or missing it, is dropped rather than ranked on a stale/mixed tail.
        const i = cs.findIndex((c) => c.t === expect)
        if (i < 0) { stale++; continue }
        const at = i === cs.length - 1 ? cs : cs.slice(0, i + 1)
        const qv24 = quoteVolume24h(at, expect) // the bot timeframe is 1h, so the same candles give the exact 24h volume
        if (!Number.isFinite(qv24)) { noVolume++; continue }
        candidates.push({ symbol: s.symbol, quoteVolume24h: qv24, medianDailyUsd: medianDailyVolume(at, P.universe.medianDailyDays, expect), ...historyCheck(at) })
      } catch (e) {
        if (!(e instanceof FetchError && e.permanent)) post({ type: 'error', symbol: s.symbol, message: String(e) })
      }
      if (++done % 20 === 0) post({ type: 'universeProgress', id: req.id, done, total: pre.length })
    }
    if (stale || noVolume) console.warn(`[universe] skipped ${stale} stale / ${noVolume} incomplete-volume symbol(s) at ${new Date(expect).toISOString()}`)

    const { rows, selected } = selectUniverse(candidates, { maxAssets: req.maxAssets })
    post({
      type: 'universeResult', id: req.id, at: Date.now(), startedAt: started, slot: req.slot, rows, selected,
      counts: {
        total: info.length,
        eligible: eligible.length,
        volumeOk: candidates.filter(liquidityOk).length,
        historyOk: candidates.filter((c) => c.historyOk).length,
      },
    })
  } catch (e) {
    post({ type: 'universeError', id: req.id, message: String(e) })
  } finally {
    universeRunning = false
  }
}

self.onmessage = (e) => {
  const m = e.data
  if (m.type === 'config') {
    base = m.base; delay = m.delay; tagsUrl = m.tagsUrl ?? ''; allowMonitoring = m.allowMonitoring === true
    const had = new Set(symbols.map((s) => s.symbol))
    const changed = m.symbols.some((s: any) => !had.has(s.symbol))
    symbols = m.symbols
    if (changed || m.force || !timer) void cycle() // new symbols need their history right away
  } else if (m.type === 'universe') {
    void scanUniverse(m as UniverseReq)
  }
}

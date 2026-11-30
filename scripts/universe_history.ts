// Reconstruct the daily universe (00:00 UTC slot) for the last 3 months by replaying the CURRENT filter
// (src/universe.ts: eligibility + liquidity + history) over historical 1h klines from Binance's public API.
//
// Output:
//   data/universe_daily_3m.csv         one row per (date, selected symbol)
//   data/universe_daily_funnel_3m.csv  per-date funnel counts + applied maxAssets
//
// Caveats: eligibility is today's exchangeInfo snapshot (symbols delisted since then are absent / survivorship
// bias), and today's Monitoring / bStocks tags are applied to the whole window.
import { P } from '../src/params'
import { BARS_PER_DAY, BAR_MS, DAY_MS, HOUR_MS } from '../src/time'
import {
  eligibleSymbol, historyCheck, liquidityOk, medianDailyVolume, quoteVolume24h, selectUniverse,
  type EligibilityRow, type UniverseCandidate,
} from '../src/universe'
import type { Candle } from '../src/types'

// Read straight from the environment: importing src/config would require ACCESS_TOKEN / MODE just for this report.
const BASE = (process.env.BINANCE_DATA_URL ?? 'https://api.binance.com').replace(/\/$/, '')
const TAGS_URL = process.env.UNIVERSE_TAGS_URL !== undefined
  ? process.env.UNIVERSE_TAGS_URL.trim()
  : 'https://www.binance.com/bapi/asset/v2/public/asset-service/product/get-products'
const MAX_WEIGHT_PER_MIN = 4000
const MIN_GAP_MS = 20
const CONCURRENCY = 4
const DAYS = 91 // last 90 days + today

const sleep = (ms: number) => Bun.sleep(Math.max(0, ms))
const iso = (t: number) => new Date(t).toISOString().slice(0, 10)
const isoHour = (t: number) => new Date(t).toISOString().slice(0, 16).replace('T', ' ') + 'Z'

// ---------------------------------------------------------------- rate limiter (mirrors src/worker.ts)
let weightUsed = 0
let windowStart = 0
let blockedUntil = 0
let lastStart = 0
const klineWeight = (limit: number) => (limit <= 100 ? 1 : limit <= 500 ? 2 : limit <= 1000 ? 5 : 10)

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

async function getJson(url: string, weight: number, attempt = 0): Promise<any> {
  await acquire(weight)
  let res: Response
  try { res = await fetch(url, { signal: AbortSignal.timeout(30_000) }) }
  catch (e) {
    if (attempt >= 4) throw e
    await sleep(1000 * 2 ** attempt)
    return getJson(url, weight, attempt + 1)
  }
  if (res.status === 429 || res.status === 418) {
    const ms = (Number(res.headers.get('retry-after')) || 60) * 1000
    blockedUntil = Math.max(blockedUntil, Date.now() + ms)
    if (attempt >= 5) throw new Error(`HTTP ${res.status} (rate limited)`)
    return getJson(url, weight, attempt + 1)
  }
  if (!res.ok) {
    if (res.status >= 500 && attempt < 4) { await sleep(1000 * 2 ** attempt); return getJson(url, weight, attempt + 1) }
    throw new Error(`HTTP ${res.status} for ${url}`)
  }
  return res.json()
}

async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  let i = 0
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]!)
  }))
}

// ---------------------------------------------------------------- network
async function exchangeInfo(): Promise<EligibilityRow[]> {
  const j = await getJson(`${BASE}/api/v3/exchangeInfo`, 20)
  return (j.symbols ?? []) as EligibilityRow[]
}

/** Public product metadata tags (Monitoring / bStocks). Best effort: an empty map just skips the tag layer. */
async function symbolTags(): Promise<Map<string, string[]>> {
  const tags = new Map<string, string[]>()
  if (!TAGS_URL) return tags
  try {
    const res = await fetch(TAGS_URL, { signal: AbortSignal.timeout(20_000), headers: { accept: 'application/json' } })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const j: any = await res.json()
    for (const p of j?.data ?? []) if (p?.s && Array.isArray(p.tags)) tags.set(p.s, p.tags)
    console.error(`[tags] ${tags.size} symbols tagged`)
  } catch (e) {
    console.error(`[tags] unavailable, Monitoring/bStocks layer skipped: ${String(e)}`)
  }
  return tags
}

/** All 1h klines from `startTime` up to now, paginated (Binance returns at most 1000 per request). */
async function klinesSince(symbol: string, startTime: number, endTime: number): Promise<Candle[]> {
  const out: Candle[] = []
  let cursor = startTime
  const now = Date.now()
  for (;;) {
    const rows = (await getJson(
      `${BASE}/api/v3/klines?symbol=${symbol}&interval=1h&limit=1000&startTime=${cursor}&endTime=${endTime}`,
      klineWeight(1000),
    )) as any[][]
    for (const r of rows) out.push({ t: Number(r[0]), o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] })
    if (rows.length < 1000) break
    const last = Number(rows[rows.length - 1]![0])
    if (last + BAR_MS >= Math.min(now, endTime)) break
    cursor = last + BAR_MS
  }
  return out
}

// ---------------------------------------------------------------- main
async function main() {
  const endDay = Math.floor(Date.now() / DAY_MS) * DAY_MS // today 00:00 UTC
  const startDay = endDay - (DAYS - 1) * DAY_MS
  const anchors: number[] = []
  for (let d = startDay; d <= endDay; d += DAY_MS) anchors.push(d - HOUR_MS) // 23:00 of the previous day
  const firstAnchor = anchors[0]!
  // 30 complete days for the median ending at the first anchor, plus a little margin.
  const fetchStart = firstAnchor - (P.universe.medianDailyDays + 2) * DAY_MS

  console.error(`[range] ${iso(startDay)} .. ${iso(endDay)} (${anchors.length} daily snapshots at 00:00 UTC)`)
  console.error(`[fetch] klines from ${isoHour(fetchStart)}`)

  // Same mode rule as the bot: MODE=test (paper) keeps Monitoring-tagged assets, live excludes them.
  const allowMonitoring = (process.env.MODE ?? '').toLowerCase() === 'test'
  const info = await exchangeInfo()
  const tags = await symbolTags()
  const eligible = info.filter((s) => eligibleSymbol({ ...s, tags: tags.get(s.symbol) }, { allowMonitoring }))
  console.error(`[exchange] ${info.length} symbols, ${eligible.length} eligible under today's filter${allowMonitoring ? ' (MODE=test: Monitoring allowed)' : ''}`)

  const maxAssets = Number(process.argv[2] ?? P.universe.maxDefault)
  console.error(`[cap] maxAssets=${maxAssets}`)

  const series = new Map<string, Candle[]>()
  let done = 0
  await pool(eligible, CONCURRENCY, async (s) => {
    try {
      const cs = await klinesSince(s.symbol, fetchStart, Date.now())
      if (cs.length) series.set(s.symbol, cs)
    } catch (e) {
      console.error(`[warn] ${s.symbol}: ${String(e)}`)
    }
    if (++done % 25 === 0) console.error(`[klines] ${done}/${eligible.length}`)
  })
  console.error(`[klines] fetched ${series.size}/${eligible.length} symbols`)

  const listRows: string[] = ['date,symbol,rank,quote_volume_24h_usd,median_daily_usd,bars,contiguous,last_bar_utc']
  const funnelRows: string[] = ['date,anchor_bar_utc,listed_candidates,volume_ok,history_ok,selected,max_assets']

  for (const anchor of anchors) {
    const candidates: UniverseCandidate[] = []
    let listed = 0
    for (const [symbol, cs] of series) {
      const i = cs.findIndex((c) => c.t === anchor)
      if (i < 0) continue // not trading / not listed on that day
      listed++
      const at = i === cs.length - 1 ? cs : cs.slice(0, i + 1)
      const qv24 = quoteVolume24h(at, anchor)
      if (!Number.isFinite(qv24)) continue
      candidates.push({
        symbol,
        quoteVolume24h: qv24,
        medianDailyUsd: medianDailyVolume(at, P.universe.medianDailyDays, anchor),
        ...historyCheck(at),
      })
    }
    const { rows, selected } = selectUniverse(candidates, { maxAssets })
    const sel = rows.filter((r) => r.selected)
    for (const r of sel) {
      listRows.push([
        iso(anchor + HOUR_MS), r.symbol, r.rank,
        r.quoteVolume24h.toFixed(2),
        Number.isFinite(r.medianDailyUsd) ? r.medianDailyUsd.toFixed(2) : '',
        r.bars, r.contiguous ? 1 : 0, isoHour(r.lastBar),
      ].join(','))
    }
    funnelRows.push([
      iso(anchor + HOUR_MS), isoHour(anchor), listed,
      candidates.filter(liquidityOk).length,
      candidates.filter((c) => c.historyOk).length,
      selected.length, maxAssets,
    ].join(','))
    if (iso(anchor + HOUR_MS).endsWith('-01')) {
      console.error(`[day] ${iso(anchor + HOUR_MS)}: selected ${selected.length}/${maxAssets} (${listed} listed, ${candidates.filter(liquidityOk).length} liquid)`)
    }
  }

  await Bun.write('data/universe_daily_3m.csv', listRows.join('\n') + '\n')
  await Bun.write('data/universe_daily_funnel_3m.csv', funnelRows.join('\n') + '\n')
  console.error(`[done] ${listRows.length - 1} selected rows -> data/universe_daily_3m.csv`)
}

await main()

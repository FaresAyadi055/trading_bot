import { test, expect } from 'bun:test'
import { BARS_PER_DAY, BAR_INTERVAL, BAR_MS } from '../src/time'
import { P } from '../src/params'

// The real worker (src/worker.ts) against a mock Binance that honours `interval` and `limit`.
// It proves the universe scan runs on the bot timeframe only: one kline request per candidate, enough bars for the
// history check AND the 30-day median, and no request for any other interval.

const NEED = Math.max(P.universe.historyBars, P.universe.medianDailyDays * BARS_PER_DAY) + 2
const px = 100
// per-symbol: volume per 1h bar, number of bars the exchange has, and the 24h ticker volume the pre-filter sees
const SYMS: Record<string, { v: number; bars: number; ticker: number }> = {
  BTCUSDT: { v: 2000, bars: 1000, ticker: 50e6 }, // 2000*100*24 = 4.8M / day  -> passes
  AAAUSDT: { v: 3000, bars: 1000, ticker: 40e6 }, // 7.2M / day               -> passes, ranks first
  LOWUSDT: { v: 100, bars: 1000, ticker: 5e6 },   // 0.24M / day              -> passes the pre-filter, fails 'volume'
  NEWUSDT: { v: 3000, bars: 300, ticker: 30e6 },  // only 300 bars            -> fails 'history'
  DUSTUSDT: { v: 1, bars: 1000, ticker: 1000 },   // dropped by the ticker pre-filter, never fetched
}

test('universe scan: 1h bars only, one request per candidate, volume + median from the same candles', async () => {
  const requests: { symbol: string; interval: string; limit: number }[] = []
  const now = Date.now()
  const openBar = Math.floor(now / BAR_MS) * BAR_MS // the still-open candle must be ignored
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url)
      if (u.pathname === '/api/v3/exchangeInfo')
        return Response.json({ symbols: Object.keys(SYMS).map((symbol) => ({ symbol, status: 'TRADING', quoteAsset: 'USDT', isSpotTradingAllowed: true })) })
      if (u.pathname === '/api/v3/ticker/24hr') return Response.json(Object.entries(SYMS).map(([symbol, s]) => ({ symbol, quoteVolume: String(s.ticker) })))
      if (u.pathname !== '/api/v3/klines') return new Response('nf', { status: 404 })
      const symbol = u.searchParams.get('symbol')!, interval = u.searchParams.get('interval')!, limit = Number(u.searchParams.get('limit'))
      requests.push({ symbol, interval, limit })
      const s = SYMS[symbol]
      if (!s || interval !== BAR_INTERVAL) return Response.json({ code: -1120 }, { status: 400 })
      // newest `limit` bars up to and including the open one, like Binance
      const n = Math.min(limit, s.bars)
      const rows = Array.from({ length: n }, (_, k) => {
        const t = openBar - (n - 1 - k) * BAR_MS
        return [t, String(px), String(px), String(px), String(px), String(s.v), t + BAR_MS - 1]
      })
      return Response.json(rows)
    },
  })

  const worker = new Worker(new URL('../src/worker.ts', import.meta.url))
  try {
    const result: any = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('universe scan timed out')), 20_000)
      worker.onmessage = (e: MessageEvent) => {
        const m = e.data
        if (m.type === 'universeResult' || m.type === 'universeError') { clearTimeout(timer); resolve(m) }
      }
      worker.postMessage({ type: 'config', base: `http://localhost:${server.port}`, delay: 10, tagsUrl: '', symbols: [], force: true })
      worker.postMessage({ type: 'universe', id: 1, maxAssets: 10, slot: 0 })
    })

    expect(result.type).toBe('universeResult')
    // survivors are ranked by the bar-aligned 24h volume
    expect(result.selected).toEqual(['AAAUSDT', 'BTCUSDT'])
    const by = new Map<string, any>(result.rows.map((r: any) => [r.symbol, r]))
    expect(by.get('AAAUSDT').quoteVolume24h).toBeCloseTo(3000 * px * 24, 3)
    expect(by.get('AAAUSDT').medianDailyUsd).toBeCloseTo(3000 * px * 24, 3)
    expect(by.get('LOWUSDT').reason).toBe('volume')
    expect(by.get('NEWUSDT').reason).toBe('history')
    expect(by.has('DUSTUSDT')).toBe(false) // never fetched

    // only the bot timeframe was requested, and exactly once per candidate (plus the anchor-bar probe)
    expect(new Set(requests.map((r) => r.interval))).toEqual(new Set([BAR_INTERVAL]))
    const perCandidate = requests.filter((r) => r.limit === NEED)
    expect(perCandidate.map((r) => r.symbol).sort()).toEqual(['AAAUSDT', 'BTCUSDT', 'LOWUSDT', 'NEWUSDT'])
    expect(requests.some((r) => r.symbol === 'DUSTUSDT')).toBe(false)
    expect(NEED).toBeGreaterThanOrEqual(P.universe.medianDailyDays * BARS_PER_DAY + 1) // 30 full days + the open candle
  } finally {
    worker.terminate()
    server.stop(true)
  }
}, 30_000)

test('universe scan: Monitoring tag is dropped live and kept in paper mode', async () => {
  const now = Date.now()
  const openBar = Math.floor(now / BAR_MS) * BAR_MS
  const PX = 100
  const SYMS2 = ['BTCUSDT', 'MONUSDT']
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url)
      if (u.pathname === '/api/v3/exchangeInfo')
        return Response.json({ symbols: SYMS2.map((symbol) => ({ symbol, status: 'TRADING', quoteAsset: 'USDT', isSpotTradingAllowed: true })) })
      if (u.pathname === '/api/v3/ticker/24hr') return Response.json(SYMS2.map((symbol) => ({ symbol, quoteVolume: '50000000' })))
      // Public product metadata: MONUSDT is under review (delisting risk).
      if (u.pathname === '/tags') return Response.json({ data: [{ s: 'MONUSDT', tags: ['Monitoring'] }] })
      if (u.pathname !== '/api/v3/klines') return new Response('nf', { status: 404 })
      const limit = Number(u.searchParams.get('limit'))
      const n = Math.min(limit, 1000)
      const rows = Array.from({ length: n }, (_, k) => {
        const t = openBar - (n - 1 - k) * BAR_MS
        return [t, String(PX), String(PX), String(PX), String(PX), String(3000), t + BAR_MS - 1]
      })
      return Response.json(rows)
    },
  })
  const scan = async (allowMonitoring: boolean): Promise<any> => {
    const worker = new Worker(new URL('../src/worker.ts', import.meta.url))
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('universe scan timed out')), 20_000)
        worker.onmessage = (e: MessageEvent) => {
          const m = e.data
          if (m.type === 'universeResult' || m.type === 'universeError') { clearTimeout(timer); resolve(m) }
        }
        worker.postMessage({
          type: 'config', base: `http://localhost:${server.port}`, delay: 10,
          tagsUrl: `http://localhost:${server.port}/tags`, allowMonitoring, symbols: [], force: true,
        })
        worker.postMessage({ type: 'universe', id: 1, maxAssets: 10, slot: 0 })
      })
    } finally { worker.terminate() }
  }
  try {
    // Live: Monitoring is an eligibility failure, so the asset never reaches the kline scan.
    const live = await scan(false)
    expect(live.type).toBe('universeResult')
    expect(live.counts.eligible).toBe(1)
    expect(live.selected).toEqual(['BTCUSDT'])
    expect(live.rows.some((r: any) => r.symbol === 'MONUSDT')).toBe(false)

    // Paper mode: the same asset is evaluated and selected.
    const paper = await scan(true)
    expect(paper.type).toBe('universeResult')
    expect(paper.counts.eligible).toBe(2)
    expect(paper.selected).toEqual(['BTCUSDT', 'MONUSDT'])
    expect(paper.rows.find((r: any) => r.symbol === 'MONUSDT').selected).toBe(true)
  } finally {
    server.stop(true)
  }
}, 60_000)

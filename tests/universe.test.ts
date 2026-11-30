import { test, expect } from 'bun:test'
import { eligibleSymbol, historyCheck, medianDailyVolume, nextUniverseSlot, quoteVolume24h, selectUniverse, universeLooksBroken, universeSlotAt, type UniverseCandidate } from '../src/universe'
import { BARS_PER_DAY, BAR_MS } from '../src/time'
import type { Candle } from '../src/types'

const candles = (n: number): Candle[] =>
  Array.from({ length: n }, (_, i) => ({ t: i * BAR_MS, o: 1, h: 1, l: 1, c: 1, v: 1 }))
const candidate = (symbol: string, quoteVolume24h: number, historyOk = true, medianDailyUsd = 50_000_000): UniverseCandidate => ({
  symbol, quoteVolume24h, medianDailyUsd, bars: historyOk ? 500 : 100, contiguous: historyOk, historyOk, lastBar: 0,
})

test('eligibility: USDT spot pairs only, no stablecoins / leveraged / wrapped assets', () => {
  const row = (symbol: string, over: Partial<{ status: string; quoteAsset: string; isSpotTradingAllowed: boolean }> = {}) =>
    ({ symbol, status: 'TRADING', quoteAsset: 'USDT', isSpotTradingAllowed: true, ...over })
  expect(eligibleSymbol(row('BTCUSDT'))).toBe(true)
  expect(eligibleSymbol(row('PEPEUSDT'))).toBe(true)
  expect(eligibleSymbol(row('BTCUSDC', { quoteAsset: 'USDC' }))).toBe(false)
  expect(eligibleSymbol(row('BTCUSDT', { status: 'BREAK' }))).toBe(false)
  expect(eligibleSymbol(row('BTCUSDT', { isSpotTradingAllowed: false }))).toBe(false)
  expect(eligibleSymbol(row('USDCUSDT'))).toBe(false)
  expect(eligibleSymbol(row('RLUSDUSDT'))).toBe(false)
  expect(eligibleSymbol(row('BFUSDUSDT'))).toBe(false)
  expect(eligibleSymbol(row('ETHUPUSDT'))).toBe(false)
  expect(eligibleSymbol(row('WBTCUSDT'))).toBe(false)
})

test('eligibility: newer stablecoins and gold-backed tokens are excluded', () => {
  const row = (symbol: string) => ({ symbol, status: 'TRADING', quoteAsset: 'USDT', isSpotTradingAllowed: true })
  // These passed the old list and were selected by the 2026-11-21 scan.
  expect(eligibleSymbol(row('UUSDT'))).toBe(false)
  expect(eligibleSymbol(row('RWUSDUSDT'))).toBe(false)
  expect(eligibleSymbol(row('KGSTUSDT'))).toBe(false)
  expect(eligibleSymbol(row('XAUTUSDT'))).toBe(false)
  expect(eligibleSymbol(row('PAXGUSDT'))).toBe(false)
})

test('eligibility: crypto bases ending in B stay eligible, tokenized equities are tagged out', () => {
  const row = (symbol: string, tags?: string[]) => ({ symbol, status: 'TRADING', quoteAsset: 'USDT', isSpotTradingAllowed: true, tags })
  for (const s of ['BNBUSDT', 'ARBUSDT', 'SHIBUSDT', 'TRBUSDT', 'CKBUSDT', 'DGBUSDT', 'BBUSDT']) {
    expect(eligibleSymbol(row(s))).toBe(true)
  }
  // Tokenized stocks trade on an equity calendar and gap outside crypto hours: the `bStocks` tag drops them.
  for (const s of ['NVDABUSDT', 'SOXLBUSDT', 'MSTRBUSDT', 'MUBUSDT']) {
    expect(eligibleSymbol(row(s, ['bStocks']))).toBe(false)
  }
  // The tag layer is best-effort: without metadata the symbol is not guessed from its name.
  expect(eligibleSymbol(row('NVDABUSDT'))).toBe(true)
})

test('history: 450 bars and no gap in the window', () => {
  expect(historyCheck(candles(449)).historyOk).toBe(false)
  expect(historyCheck(candles(450)).historyOk).toBe(true)
  const gap = candles(451)
  gap[100] = { ...gap[100]!, t: gap[100]!.t + BAR_MS }
  expect(historyCheck(gap).historyOk).toBe(false)
})

test('selection: history failures drop out, survivors rank by 24h volume, cap applies', () => {
  const { rows, selected } = selectUniverse(
    [candidate('AAAUSDT', 5_000_000), candidate('BBBUSDT', 10_000_000), candidate('CCCUSDT', 7_000_000, false), candidate('DDDUSDT', 8_000_000)],
    { maxAssets: 2 },
  )
  expect(selected).toEqual(['BBBUSDT', 'DDDUSDT'])
  const by = new Map(rows.map((r) => [r.symbol, r]))
  expect(by.get('BBBUSDT')!.rank).toBe(1)
  expect(by.get('DDDUSDT')!.rank).toBe(2)
  expect(by.get('AAAUSDT')!.selected).toBe(false)
  expect(by.get('AAAUSDT')!.reason).toContain('rank')
  expect(by.get('CCCUSDT')!.reason).toBe('history')
  expect(by.get('CCCUSDT')!.rank).toBeNull()
})

test('eligibility: real assets ending in UP / RUP / SETUP are not mistaken for leveraged tokens', () => {
  const row = (symbol: string) => ({ symbol, status: 'TRADING', quoteAsset: 'USDT', isSpotTradingAllowed: true })
  // These were wrongly excluded by the old `(UP|DOWN|BULL|BEAR|3L|3S|5L|5S)$` suffix rule.
  for (const s of ['JUPUSDT', 'SYRUPUSDT', 'SETUPUSDT']) expect(eligibleSymbol(row(s))).toBe(true)
  // The explicit list and the distinctive 3x/5x suffixes still catch the real products.
  for (const s of ['BTCUPUSDT', 'ETHDOWNUSDT', 'XRPBULLUSDT', 'BNB3LUSDT', 'BTC5SUSDT']) {
    expect(eligibleSymbol(row(s))).toBe(false)
  }
})

test('eligibility: Monitoring is live-only, bStocks is always rejected, Seed listings are allowed', () => {
  const row = (tags?: string[]) => ({ symbol: 'BTCUSDT', status: 'TRADING', quoteAsset: 'USDT', isSpotTradingAllowed: true, tags })
  expect(eligibleSymbol(row(undefined))).toBe(true)
  expect(eligibleSymbol(row([]))).toBe(true)
  expect(eligibleSymbol(row(['spot']))).toBe(true)
  expect(eligibleSymbol(row(['Seed']))).toBe(true)
  expect(eligibleSymbol(row(['seed']))).toBe(true)
  // Live: an asset under review is a delisting risk.
  expect(eligibleSymbol(row(['Monitoring']))).toBe(false)
  expect(eligibleSymbol(row(['monitoring']))).toBe(false)
  expect(eligibleSymbol(row(['Monitoring', 'Seed']))).toBe(false)
  // Paper mode (MODE=test): simulated funds, so Monitoring-tagged assets are allowed.
  expect(eligibleSymbol(row(['Monitoring']), { allowMonitoring: true })).toBe(true)
  expect(eligibleSymbol(row(['monitoring']), { allowMonitoring: true })).toBe(true)
  expect(eligibleSymbol(row(['Monitoring', 'Seed']), { allowMonitoring: true })).toBe(true)
  // Tokenized equities stay out in every mode.
  expect(eligibleSymbol(row(['bStocks']))).toBe(false)
  expect(eligibleSymbol(row(['bStocks']), { allowMonitoring: true })).toBe(false)
  expect(eligibleSymbol(row(['Monitoring', 'bStocks']), { allowMonitoring: true })).toBe(false)
})

test('liquidity: the 24h floor AND the 30-day median floor must both hold', () => {
  const { rows, selected } = selectUniverse(
    [
      candidate('SPIKEUSDT', 40_000_000, true, 400_000), // one huge day, thin month
      candidate('STEADYUSDT', 2_500_000, true, 2_000_000), // just above both floors
      candidate('THINUSDT', 1_900_000, true, 9_000_000), // below the 24h floor
      candidate('NOMEDIANUSDT', 9_000_000, true, Number.NaN), // not enough history for a 30-day median
    ],
    { maxAssets: 10 },
  )
  expect(selected).toEqual(['STEADYUSDT'])
  const by = new Map(rows.map((r) => [r.symbol, r]))
  expect(by.get('SPIKEUSDT')!.reason).toBe('median')
  expect(by.get('THINUSDT')!.reason).toBe('volume')
  expect(by.get('NOMEDIANUSDT')!.reason).toBe('median')
  expect(by.get('STEADYUSDT')!.reason).toBe('')
})

test('24h volume: exactly 24 closed 1h bars ending at the requested hour', () => {
  const h1 = Array.from({ length: 48 }, (_, i) => ({ t: i * 3_600_000, o: 1, h: 1, l: 1, c: 2, v: 1 }))
  expect(quoteVolume24h(h1, 47 * 3_600_000)).toBe(48) // 24 bars x (1 volume x 2 close)
  // The exact hour must exist: a shorter tail is NaN, never a silently shorter window.
  expect(Number.isNaN(quoteVolume24h(h1, 48 * 3_600_000))).toBe(true)
  expect(Number.isNaN(quoteVolume24h(h1.slice(0, 20), 19 * 3_600_000))).toBe(true)
})

test('median daily volume: 30 complete 24h windows anchored at the newest bar, NaN when short', () => {
  const need = 30 * BARS_PER_DAY // 720 bars at 1h
  const bars = Array.from({ length: need }, (_, i) => ({ t: i * BAR_MS, o: 1, h: 1, l: 1, c: 1, v: 6 }))
  expect(medianDailyVolume(bars)).toBe(6 * BARS_PER_DAY) // BARS_PER_DAY bars x (6 volume x 1 close)
  bars[need - 1] = { ...bars[need - 1]!, v: 600 } // newest day is ~100x on one bar: a spike must not move the median
  expect(medianDailyVolume(bars)).toBe(6 * BARS_PER_DAY)
  expect(Number.isNaN(medianDailyVolume(bars.slice(0, need - 1)))).toBe(true)
})

test('median daily volume: the anchor can be pinned to the scan bar (a scan may span a boundary)', () => {
  const need = 30 * BARS_PER_DAY
  const bars = Array.from({ length: need + BARS_PER_DAY / 4 }, (_, i) => ({ t: i * BAR_MS, o: 1, h: 1, l: 1, c: 1, v: 6 }))
  bars[bars.length - 1] = { ...bars[bars.length - 1]!, v: 6000 } // a newer bar that must not enter the windows
  expect(medianDailyVolume(bars, 30, (need - 1) * BAR_MS)).toBe(6 * BARS_PER_DAY)
  expect(Number.isNaN(medianDailyVolume(bars, 30, 999 * BAR_MS))).toBe(true) // anchor not present
})

test('schedule: two refresh slots a day at 00:00 and 11:45 UTC', () => {
  const at = (iso: string) => Date.parse(iso)
  expect(universeSlotAt(at('2026-11-28T00:00:00Z'))).toBe(at('2026-11-28T00:00:00Z'))
  expect(universeSlotAt(at('2026-11-28T04:00:00Z'))).toBe(at('2026-11-28T00:00:00Z'))
  expect(universeSlotAt(at('2026-11-28T11:44:59Z'))).toBe(at('2026-11-28T00:00:00Z'))
  expect(universeSlotAt(at('2026-11-28T11:45:00Z'))).toBe(at('2026-11-28T11:45:00Z'))
  expect(universeSlotAt(at('2026-11-28T23:59:59Z'))).toBe(at('2026-11-28T11:45:00Z'))
  expect(nextUniverseSlot(at('2026-11-28T04:00:00Z'))).toBe(at('2026-11-28T11:45:00Z'))
  expect(nextUniverseSlot(at('2026-11-28T11:45:00Z'))).toBe(at('2026-11-29T00:00:00Z'))
  expect(nextUniverseSlot(at('2026-11-28T23:59:59Z'))).toBe(at('2026-11-29T00:00:00Z'))
})

test('scan sanity: an empty or collapsed universe is rejected, a healthy one is kept', () => {
  expect(universeLooksBroken(0, 0)).toBe(true)
  expect(universeLooksBroken(20, 0)).toBe(true)
  expect(universeLooksBroken(20, 9)).toBe(true) // lost more than half of a healthy selection
  expect(universeLooksBroken(20, 10)).toBe(false)
  expect(universeLooksBroken(20, 15)).toBe(false)
  expect(universeLooksBroken(3, 1)).toBe(false) // too small to judge: allow a legitimate shrink
})

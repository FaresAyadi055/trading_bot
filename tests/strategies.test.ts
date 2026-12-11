import { test, expect } from 'bun:test'
import { donchianStrategy } from '../src/strategies/donchian'
import { bollingerSqueezeStrategy } from '../src/strategies/bollinger-squeeze'
import { bollingerReclaimStrategy } from '../src/strategies/bollinger-reclaim'
import type { Row, Series } from '../src/features'

const N = 140
const LAST = N - 1

/** A neutral feature series; tests overwrite only the values the strategy under test reads. */
function series(): Series {
  const a = (x: number) => Array.from({ length: N }, () => x)
  const t = Array.from({ length: N }, (_, i) => i * 3_600_000)
  return {
    t, o: a(100), h: a(101), l: a(99), c: a(100), v: a(1_000),
    ema50: a(90), ema200: a(90), atr14: a(1),
    donchianHigh40: a(100), donchianLow40: a(90),
    bbMid: buffered(100), bbUpper: buffered(102), bbLower: buffered(98),
    bbBw: a(0.04), bbBwPct: a(50), pctB: a(0.5),
    volSma20: a(1_000), volRatio: a(1), volMed24: a(1_000), volRel24: a(1),
    persistenceEr: a(0.5), relReturn: a(0), atrPctPctl: a(0.5), volumeUsdMedian: a(1e9),
    dataOk: new Uint8Array(N).fill(1), idx: new Map(t.map((x, i) => [x, i])),
  }
}
const buffered = (x: number) => Array.from({ length: N }, () => x)

function row(S: Series, i = LAST, over: Partial<Row> = {}): Row {
  return {
    symbol: 'BTCUSDT', t: S.t[i]!, open: S.o[i]!, high: S.h[i]!, low: S.l[i]!, close: S.c[i]!, volume: S.v[i]!,
    ema200: S.ema200[i]!, atr14: S.atr14[i]!, volRatio: S.volRatio[i]!, persistenceEr: S.persistenceEr[i]!,
    relReturn: S.relReturn[i]!, atrPctPctl: S.atrPctPctl[i]!, volumeUsdMedian: S.volumeUsdMedian[i]!,
    dataOk: S.dataOk[i] === 1, ...over,
  }
}

/** BTC context: above EMA50 by default. */
function market(over: { close?: number; ema50?: number; high?: number } = {}) {
  const S = series()
  S.c.fill(over.high ?? 105)
  S.c[LAST] = over.close ?? 100
  S.ema50.fill(over.ema50 ?? 90)
  return { series: S, index: LAST }
}

// ---------------------------------------------------------------- Donchian
test('donchian: restores the 40-bar breakout rules without a regime filter', () => {
  const S = series()
  S.donchianHigh40[LAST] = 100
  const r = row(S, LAST, { close: 101, open: 100, high: 102, low: 99, volRatio: 2, persistenceEr: 0.8, relReturn: 0.1 })
  const sig = donchianStrategy.evaluate({ row: r, universe: [r], series: S, index: LAST })
  expect(sig).not.toBeNull()
  expect(sig!.entry).toBeUndefined()
  expect(sig!.stopAtr).toBe(1)
  expect(sig!.score).toBeGreaterThan(0)
  expect(sig!.score).toBeLessThanOrEqual(1)
})

test('donchian: volume ceiling, extension cap and channel rejection', () => {
  const S = series()
  S.donchianHigh40[LAST] = 100
  const base = { close: 101, open: 100, high: 102, low: 99, volRatio: 2, persistenceEr: 0.8, relReturn: 0.1 }
  expect(donchianStrategy.evaluate({ row: row(S, LAST, { ...base, volRatio: 6 }), universe: [], series: S, index: LAST })).toBeNull()
  expect(donchianStrategy.evaluate({ row: row(S, LAST, { ...base, volRatio: 1.2 }), universe: [], series: S, index: LAST })).toBeNull()
  // more than 2 ATR beyond the channel: too extended
  expect(donchianStrategy.evaluate({ row: row(S, LAST, { ...base, close: 103, high: 104 }), universe: [], series: S, index: LAST })).toBeNull()
  // still below the prior high
  expect(donchianStrategy.evaluate({ row: row(S, LAST, { ...base, close: 99.5 }), universe: [], series: S, index: LAST })).toBeNull()
  // no series -> no history-dependent strategy
  expect(donchianStrategy.evaluate({ row: row(S, LAST, base), universe: [] })).toBeNull()
})

// ---------------------------------------------------------------- squeeze
function squeezeSeries() {
  const S = series()
  S.bbBwPct.fill(15) // a squeeze is present in the last 12 bars
  S.bbMid[LAST] = 99
  S.bbUpper[LAST] = 100.5
  S.bbLower[LAST] = 97.5
  S.volRel24[LAST] = 2
  return S
}

test('bollinger squeeze: compressed band + upper-band breakout queues a 2-bar buy-stop', () => {
  const S = squeezeSeries()
  const r = row(S, LAST, { open: 100, high: 101, low: 99.2, close: 101, atr14: 1 })
  const sig = bollingerSqueezeStrategy.evaluate({ row: r, universe: [r], series: S, index: LAST, market: market() })
  expect(sig).not.toBeNull()
  expect(sig!.entry).toEqual({ trigger: 101 * 1.0001, validBars: 2 })
  expect(sig!.score).toBeGreaterThan(0)
})

test('bollinger squeeze: requires the BTC gate, a squeeze, volume and a non-extended bar', () => {
  const S = squeezeSeries()
  const base = { open: 100, high: 101, low: 99.2, close: 101, atr14: 1 }
  const r = row(S, LAST, base)
  // bearish BTC: below EMA50 and >3 ATR below the 6-bar high
  expect(bollingerSqueezeStrategy.evaluate({ row: r, universe: [r], series: S, index: LAST, market: market({ close: 100, ema50: 110, high: 105 }) })).toBeNull()
  expect(bollingerSqueezeStrategy.evaluate({ row: r, universe: [r], series: S, index: LAST, market: null })).toBeNull()
  // no recent squeeze
  const wide = squeezeSeries(); wide.bbBwPct.fill(40)
  expect(bollingerSqueezeStrategy.evaluate({ row: r, universe: [r], series: wide, index: LAST, market: market() })).toBeNull()
  // participation too low
  const quiet = squeezeSeries(); quiet.volRel24[LAST] = 1.2
  expect(bollingerSqueezeStrategy.evaluate({ row: r, universe: [r], series: quiet, index: LAST, market: market() })).toBeNull()
  // far above the mid band (extended)
  const ext = row(S, LAST, { ...base, close: 104, high: 105, low: 103 })
  expect(bollingerSqueezeStrategy.evaluate({ row: ext, universe: [ext], series: S, index: LAST, market: market() })).toBeNull()
  // closes in the lower half of the bar
  const weak = row(S, LAST, { open: 100, high: 101, low: 99.9, close: 100.6 })
  expect(bollingerSqueezeStrategy.evaluate({ row: weak, universe: [weak], series: S, index: LAST, market: market() })).toBeNull()
  // oversized bar
  const huge = row(S, LAST, { open: 99, high: 103, low: 97, close: 101 })
  expect(bollingerSqueezeStrategy.evaluate({ row: huge, universe: [huge], series: S, index: LAST, market: market() })).toBeNull()
})

// ---------------------------------------------------------------- reclaim
function reclaimSeries() {
  const S = series()
  S.bbMid[LAST] = 102
  S.bbLower[LAST] = 98
  S.bbUpper[LAST] = 106
  S.pctB[LAST] = 0.3
  S.pctB[LAST - 1] = 0.2
  S.bbMid[LAST - 24] = 101 // mid band not steeply falling
  // flush bar the bar before the reclaim
  S.l[LAST - 1] = 97
  S.c[LAST - 1] = 97.5
  S.volRel24[LAST - 1] = 3
  S.bbBwPct[LAST - 1] = 60
  return S
}

test('bollinger reclaim: flush below the lower band then a green reclaim with room to the mid band', () => {
  const S = reclaimSeries()
  const r = row(S, LAST, { open: 99, high: 101, low: 98.5, close: 100, atr14: 1 })
  const sig = bollingerReclaimStrategy.evaluate({ row: r, universe: [r], series: S, index: LAST, market: market() })
  expect(sig).not.toBeNull()
  expect(sig!.entry).toBeUndefined()
  expect(sig!.score).toBeGreaterThan(0)
})

test('bollinger reclaim: rejects a squeeze flush, weak volume, no reclaim and insufficient room', () => {
  const base = { open: 99, high: 101, low: 98.5, close: 100, atr14: 1 }
  const r = row(reclaimSeries(), LAST, base)
  // flush from a compressed band = breakdown
  const squeezed = reclaimSeries(); squeezed.bbBwPct[LAST - 1] = 10
  expect(bollingerReclaimStrategy.evaluate({ row: r, universe: [r], series: squeezed, index: LAST, market: market() })).toBeNull()
  // flush without capitulation volume
  const quiet = reclaimSeries(); quiet.volRel24[LAST - 1] = 1.2
  expect(bollingerReclaimStrategy.evaluate({ row: r, universe: [r], series: quiet, index: LAST, market: market() })).toBeNull()
  // not green
  const red = row(reclaimSeries(), LAST, { ...base, open: 100.5, close: 100 })
  expect(bollingerReclaimStrategy.evaluate({ row: red, universe: [red], series: reclaimSeries(), index: LAST, market: market() })).toBeNull()
  // %B falls
  const falling = reclaimSeries(); falling.pctB[LAST] = 0.1
  expect(bollingerReclaimStrategy.evaluate({ row: r, universe: [r], series: falling, index: LAST, market: market() })).toBeNull()
  // no flush in the last three bars
  const noFlush = reclaimSeries(); noFlush.l[LAST - 1] = 98.5; noFlush.c[LAST - 1] = 98.4
  expect(bollingerReclaimStrategy.evaluate({ row: r, universe: [r], series: noFlush, index: LAST, market: market() })).toBeNull()
  // less than 1R of room to the mid band (1R = 1 ATR with the new stop)
  const tight = reclaimSeries(); tight.bbMid[LAST] = 100.9
  expect(bollingerReclaimStrategy.evaluate({ row: r, universe: [r], series: tight, index: LAST, market: market() })).toBeNull()
  // bearish context: below EMA200 and a steeply falling mid band
  const bear = reclaimSeries(); bear.bbMid[LAST - 24] = 110
  const bearRow = row(bear, LAST, { ...base, ema200: 120 })
  expect(bollingerReclaimStrategy.evaluate({ row: bearRow, universe: [bearRow], series: bear, index: LAST, market: market() })).toBeNull()
})

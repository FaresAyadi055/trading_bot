import { test, expect } from 'bun:test'
import { costMetrics, effectiveMinScore, evaluateSymbol } from '../src/strategy'
import { P, slipFor } from '../src/params'
import type { Row } from '../src/features'

const row = (over: Partial<Row> = {}): Row => ({
  symbol: 'BTCUSDT', t: 0, open: 100, high: 101, low: 99, close: 100, volume: 1,
  ema200: 90, atr14: 1, donchian40: 95, donchianLow40: 80, volRatio: 2, persistenceEr: 0.8, relReturn: 0.1,
  atrPctPctl: 0.9, volumeUsdMedian: 500_000_000, dataOk: true, signalA: true, ...over,
})

test('cost gate: cost is measured against the worst-case stop distance, not the ATR multiplier', () => {
  // BTC: 1% ATR -> 3.5% hard stop + 5 x 0.05% stop slippage = 3.75% of price.
  // Round trip = 0.2% fees + 6 x 0.05% slippage = 0.5% of notional -> 13.3% of R.
  const m = costMetrics(row())
  expect(m.stopDistFrac).toBeCloseTo(0.0375, 10)
  expect(m.roundTrip).toBeCloseTo(0.005, 10)
  expect(m.costInR).toBeCloseTo(0.005 / 0.0375, 10)
  expect(m.costInR).toBeGreaterThan(0.1)
  expect(m.targetCostMultiple).toBeCloseTo(1 / m.costInR, 10)
})

test('cost gate: low-volatility breakouts are blocked instead of silently passing', () => {
  // 0.3% ATR -> 1.3% worst-case stop; a 0.5% round trip is 38% of R, above the 30% 1h cap.
  const low = row({ atr14: 0.3 })
  const { pick, blocked } = evaluateSymbol(low, 0.9, 0.4, { A: false })
  expect(pick).toBeNull()
  expect(blocked.map((b) => b.reason)).toContain('cost_gate')
  expect(blocked[0]!.detail).toContain('cost')
})

test('cost gate: recalibrated for 1h (a typical 0.5% ATR breakout passes; the old 4h cap blocked it)', () => {
  // 0.5% ATR -> 2.0% stop distance including the 5x stop-slip stress; cost 0.5% / 2.0% = 25%.
  const m = costMetrics(row({ atr14: 0.5 }))
  expect(m.costInR).toBeCloseTo(0.25, 10)
  expect(m.costInR).toBeLessThan(P.maxCostInR)
  expect(evaluateSymbol(row({ atr14: 0.5 }), 0.9, 0.4, { A: false }).pick).not.toBeNull()
  // The gate is still a real filter: 0.3% is above the cap.
  expect(costMetrics(row({ atr14: 0.3 })).costInR).toBeGreaterThan(P.maxCostInR)
})

test('slippage tiers are per 1h bar (the 4h dollar thresholds are divided by four)', () => {
  expect(P.slip.midVolumeUsd).toBe(25_000_000)
  expect(P.slip.altVolumeUsd).toBe(6_250_000)
  expect(slipFor('SOLUSDT', 30_000_000)).toBe(P.slip.mid)
  expect(slipFor('SOLUSDT', 10_000_000)).toBe(P.slip.alt)
  expect(slipFor('SOLUSDT', 1_000_000)).toBe(P.slip.illiquid)
  expect(slipFor('BTCUSDT', 1)).toBe(P.slip.major)
})

test('cost gate: the 1h thresholds are ~0.40% / 0.62% / 0.83% / 1.05% ATR by slippage tier', () => {
  // These are the user-visible minimum ATR/price values after rescaling (the 4h values were
  // 0.88% / 1.38% / 1.88% / 2.38% with maxCostInR = 0.15). Assert just either side of each boundary
  // so a future constant change is caught immediately.
  const at = (symbol: string, volumeUsdMedian: number, atrPct: number) =>
    costMetrics(row({ symbol, volumeUsdMedian, atr14: atrPct })).costInR
  expect(at('BTCUSDT', 1, 0.41)).toBeLessThanOrEqual(P.maxCostInR)
  expect(at('BTCUSDT', 1, 0.40)).toBeGreaterThan(P.maxCostInR)
  expect(at('SOLUSDT', 30_000_000, 0.62)).toBeLessThanOrEqual(P.maxCostInR) // mid: $25M/1h
  expect(at('SOLUSDT', 30_000_000, 0.61)).toBeGreaterThan(P.maxCostInR)
  expect(at('SOLUSDT', 10_000_000, 0.84)).toBeLessThanOrEqual(P.maxCostInR) // alt: $6.25M/1h
  expect(at('SOLUSDT', 10_000_000, 0.82)).toBeGreaterThan(P.maxCostInR)
  expect(at('SOLUSDT', 1_000_000, 1.05)).toBeLessThanOrEqual(P.maxCostInR) // illiquid
  expect(at('SOLUSDT', 1_000_000, 1.04)).toBeGreaterThan(P.maxCostInR)
})

test('cost gate: normal-volatility breakouts still pass', () => {
  const ok = row({ atr14: 2 })
  const { pick, blocked } = evaluateSymbol(ok, 0.9, 0.4, { A: false })
  expect(blocked).toEqual([])
  expect(pick).not.toBeNull()
  expect(pick!.costInR).toBeLessThan(0.1)
})

test('cost gate: the Donchian band does not change the stop distance (whole-cash entries use the ATR stop)', () => {
  // Position size does not change the risk denominator: it is the same 3.5 ATR hard stop.
  const m = costMetrics(row({ donchianLow40: 80 }))
  expect(m.stopDistFrac).toBeCloseTo(0.0375, 10)
  expect(m.costInR).toBeCloseTo(0.005 / 0.0375, 10)
  // A low-volatility breakout is rejected for every bot.
  const low = row({ atr14: 0.3, donchianLow40: 80 })
  expect(evaluateSymbol(low, 0.9, 0.4, { A: false }).pick).toBeNull()
})

test('cost gate: independent of any take-profit (it always measures the 3.5 ATR stop)', () => {
  // BTC, 4% ATR: the standard 3.5 ATR hard stop is 14% of price (+ 0.25% slip stress), so the gate passes.
  const r = row({ atr14: 4 })
  expect(costMetrics(r).stopDistFrac).toBeCloseTo(0.1425, 10)
  expect(costMetrics(r).costInR).toBeCloseTo(0.005 / 0.1425, 10)
  expect(costMetrics(r).costInR).toBeLessThan(0.15)
  // The gate has no TP input: a bot's take-profit can cap the stop at entry, but it cannot tighten or
  // loosen the gate — a tight TP therefore still enters (the realized R multiple shrinks instead).
  expect(evaluateSymbol(r, 0.9, 0.4, { A: false }).pick).not.toBeNull()
})

test('cost gate: a zero/negative price fails closed', () => {
  const m = costMetrics({ symbol: 'BTCUSDT', close: 0, atr14: 1, volumeUsdMedian: 1e9 })
  expect(m.costInR).toBe(Infinity)
  expect(m.targetCostMultiple).toBe(0)
})

test('minimum score: the regime table applies', () => {
  const BEAR = 0, NEUTRAL = 1, BULL = 2
  expect(effectiveMinScore(BEAR, 5)).toBeCloseTo(0.8, 10)
  expect(effectiveMinScore(NEUTRAL, 5)).toBeCloseTo(0.6, 10)
  expect(effectiveMinScore(BULL, 5)).toBeCloseTo(0.45, 10)
})

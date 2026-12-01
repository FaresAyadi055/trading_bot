import { test, expect } from 'bun:test'
import { costMetrics, effectiveMinScore, evaluateSymbol } from '../src/strategy'
import { getGlobalMinScore, setGlobalMinScore } from '../src/settings'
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
  // 0.3% ATR -> 1.3% worst-case stop; a 0.5% round trip is 38% of R, above the 15% cap.
  const low = row({ atr14: 0.3 })
  const { pick, blocked } = evaluateSymbol(low, 0.9, 0.4, { A: false })
  expect(pick).toBeNull()
  expect(blocked.map((b) => b.reason)).toContain('cost_gate')
  expect(blocked[0]!.detail).toContain('cost')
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

test('minimum score: the regime table applies unless a global override is set', () => {
  const NEUTRAL = 1
  expect(effectiveMinScore(NEUTRAL, 5)).toBeCloseTo(0.6, 10)
  // the MODE=test global threshold replaces the regime value (it may lower or raise it)
  expect(effectiveMinScore(NEUTRAL, 5, 0.2)).toBeCloseTo(0.2, 10)
  expect(effectiveMinScore(NEUTRAL, 5, 0.95)).toBeCloseTo(0.95, 10)
  // null/undefined keep the regime table; out-of-range values are clamped
  expect(effectiveMinScore(NEUTRAL, 5, null)).toBeCloseTo(0.6, 10)
  expect(effectiveMinScore(NEUTRAL, 5, -1)).toBe(0)
  expect(effectiveMinScore(NEUTRAL, 5, 2)).toBe(1)
})

test('global score setting: stored in meta, clamped to 0..1, clear restores the regime table', () => {
  try {
    setGlobalMinScore(null)
    expect(getGlobalMinScore()).toBeNull()
    expect(setGlobalMinScore(1.7)).toBe(1)
    expect(getGlobalMinScore()).toBe(1)
    setGlobalMinScore(0.42)
    expect(getGlobalMinScore()).toBeCloseTo(0.42, 10)
    expect(setGlobalMinScore(null)).toBeNull()
    expect(getGlobalMinScore()).toBeNull()
  } finally {
    setGlobalMinScore(null) // never leak the knob into another test file
  }
})

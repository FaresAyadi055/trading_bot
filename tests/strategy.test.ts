import { test, expect } from 'bun:test'
import { costMetrics, effectiveMinScore, evaluateSymbol, scoreFloor } from '../src/strategy'
import { P, slipFor } from '../src/params'
import type { Row } from '../src/features'

const row = (over: Partial<Row> = {}): Row => ({
  symbol: 'BTCUSDT', t: 0, open: 100, high: 101, low: 99, close: 100, volume: 1,
  ema200: 90, atr14: 1, donchian40: 95, donchianLow40: 80, volRatio: 2, persistenceEr: 0.8, relReturn: 0.1,
  atrPctPctl: 0.9, volumeUsdMedian: 500_000_000, dataOk: true, signalA: true, ...over,
})

test('cost gate: cost is measured against the worst-case stop distance, not the ATR multiplier', () => {
  // BTC: 1% ATR -> 2.0% hard stop + 5 x 0.05% stop slippage = 2.25% of price.
  // Round trip = 0.2% fees + 6 x 0.05% slippage = 0.5% of notional -> 22.2% of R.
  const m = costMetrics(row())
  expect(m.stopDistFrac).toBeCloseTo(0.0225, 10)
  expect(m.roundTrip).toBeCloseTo(0.005, 10)
  expect(m.costInR).toBeCloseTo(0.005 / 0.0225, 10)
  expect(m.costInR).toBeGreaterThan(0.1)
  expect(m.targetCostMultiple).toBeCloseTo(1 / m.costInR, 10)
})

test('cost gate: low-volatility breakouts are blocked instead of silently passing', () => {
  // 0.3% ATR -> 0.85% worst-case stop; a 0.5% round trip is 59% of R, above the 52.5% cap.
  const low = row({ atr14: 0.3 })
  const { pick, blocked } = evaluateSymbol(low, 0.9, 0.4, { A: false })
  expect(pick).toBeNull()
  expect(blocked.map((b) => b.reason)).toContain('cost_gate')
  expect(blocked[0]!.detail).toContain('cost')
})

test('cost gate: a typical 0.5% ATR breakout passes; the gate is still a real filter', () => {
  // 0.5% ATR -> 1.25% stop distance including the 5x stop-slip stress; cost 0.5% / 1.25% = 40%.
  const m = costMetrics(row({ atr14: 0.5 }))
  expect(m.costInR).toBeCloseTo(0.4, 10)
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

test('cost gate: the 2 ATR thresholds are ~0.35% / 0.51% / 0.67% / 0.83% ATR by slippage tier', () => {
  // With maxCostInR = 0.525 and a 2 ATR hard stop, these are the user-visible minimum ATR/price values.
  // Assert just either side of each boundary so a future constant change is caught immediately.
  const at = (symbol: string, volumeUsdMedian: number, atrPct: number) =>
    costMetrics(row({ symbol, volumeUsdMedian, atr14: atrPct })).costInR
  expect(at('BTCUSDT', 1, 0.36)).toBeLessThanOrEqual(P.maxCostInR)
  expect(at('BTCUSDT', 1, 0.35)).toBeGreaterThan(P.maxCostInR)
  expect(at('SOLUSDT', 30_000_000, 0.52)).toBeLessThanOrEqual(P.maxCostInR) // mid: $25M/1h
  expect(at('SOLUSDT', 30_000_000, 0.51)).toBeGreaterThan(P.maxCostInR)
  expect(at('SOLUSDT', 10_000_000, 0.68)).toBeLessThanOrEqual(P.maxCostInR) // alt: $6.25M/1h
  expect(at('SOLUSDT', 10_000_000, 0.67)).toBeGreaterThan(P.maxCostInR)
  expect(at('SOLUSDT', 1_000_000, 0.84)).toBeLessThanOrEqual(P.maxCostInR) // illiquid
  expect(at('SOLUSDT', 1_000_000, 0.83)).toBeGreaterThan(P.maxCostInR)
})

test('cost gate: normal-volatility breakouts still pass', () => {
  const ok = row({ atr14: 2 })
  const { pick, blocked } = evaluateSymbol(ok, 0.9, 0.4, { A: false })
  expect(blocked).toEqual([])
  expect(pick).not.toBeNull()
  expect(pick!.costInR).toBeCloseTo(0.005 / 0.0425, 10)
  expect(pick!.costInR).toBeLessThan(P.maxCostInR)
})

test('cost gate: the Donchian band does not change the stop distance (whole-cash entries use the ATR stop)', () => {
  // Position size does not change the risk denominator: it is the same 2 ATR hard stop.
  const m = costMetrics(row({ donchianLow40: 80 }))
  expect(m.stopDistFrac).toBeCloseTo(0.0225, 10)
  expect(m.costInR).toBeCloseTo(0.005 / 0.0225, 10)
  // A low-volatility breakout is rejected for every bot.
  const low = row({ atr14: 0.3, donchianLow40: 80 })
  expect(evaluateSymbol(low, 0.9, 0.4, { A: false }).pick).toBeNull()
})

test('cost gate: independent of any take-profit (it always measures the 2 ATR stop)', () => {
  // BTC, 4% ATR: the standard 2 ATR hard stop is 8% of price (+ 0.25% slip stress), so the gate passes.
  const r = row({ atr14: 4 })
  expect(costMetrics(r).stopDistFrac).toBeCloseTo(0.0825, 10)
  expect(costMetrics(r).costInR).toBeCloseTo(0.005 / 0.0825, 10)
  expect(costMetrics(r).costInR).toBeLessThan(P.maxCostInR)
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

test('score tolerance: percentage points below the regime minimum, clamped at 0', () => {
  expect(scoreFloor(0.6, null)).toBe(0.6)
  expect(scoreFloor(0.6, undefined)).toBe(0.6)
  expect(scoreFloor(0.6, 0)).toBe(0.6)
  expect(scoreFloor(0.6, 5)).toBeCloseTo(0.55, 10)
  expect(scoreFloor(0.8, 10)).toBeCloseTo(0.7, 10)
  expect(scoreFloor(0.45, 50)).toBe(0) // never below 0
})

test('score tolerance: a near-miss enters only inside the tolerance, and is flagged', () => {
  // Default row scores 0.525: breakout term 0 (5 ATR over the channel), volume 0.5, ER 0.8, rel 0.9.
  const near = row()
  const strict = evaluateSymbol(near, 0.9, 0.6, { A: false })
  expect(strict.pick).toBeNull()
  expect(strict.blocked.map((b) => b.reason)).toContain('score_below_min')
  expect(strict.blocked[0]!.detail).toContain('min 0.60')

  // 0.525 is 7.5 points below NEUTRAL 0.60: a 10-point tolerance enters, a 5-point one does not.
  const tolerated = evaluateSymbol(near, 0.9, 0.6, { A: false }, 10).pick
  expect(tolerated).not.toBeNull()
  expect(tolerated!.tolerated).toBe(true)
  expect(tolerated!.minScore).toBe(0.6)
  expect(tolerated!.score).toBeCloseTo(0.525, 10)

  const tooStrict = evaluateSymbol(near, 0.9, 0.6, { A: false }, 5)
  expect(tooStrict.pick).toBeNull()
  expect(tooStrict.blocked[0]!.detail).toContain('tolerance 5.00%')

  // A score that clears the base minimum is never marked as tolerated.
  const strong = evaluateSymbol(row({ volRatio: 3, persistenceEr: 1 }), 1, 0.6, { A: false }, 10).pick
  expect(strong).not.toBeNull()
  expect(strong!.tolerated).toBe(false)
})

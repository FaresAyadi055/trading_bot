import { test, expect } from 'bun:test'
import { costMetrics, evaluateSymbol } from '../src/strategy'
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

test('cost gate: the Donchian band does not change the stop distance (all-in uses the ATR stop)', () => {
  // All-in only changes position size: the risk denominator is the same 3.5 ATR hard stop.
  const m = costMetrics(row({ donchianLow40: 80 }))
  expect(m.stopDistFrac).toBeCloseTo(0.0375, 10)
  expect(m.costInR).toBeCloseTo(0.005 / 0.0375, 10)
  // A low-volatility breakout is rejected for every bot, all-in included.
  const low = row({ atr14: 0.3, donchianLow40: 80 })
  expect(evaluateSymbol(low, 0.9, 0.4, { A: false }).pick).toBeNull()
})

test('cost gate: a zero/negative price fails closed', () => {
  const m = costMetrics({ symbol: 'BTCUSDT', close: 0, atr14: 1, volumeUsdMedian: 1e9 })
  expect(m.costInR).toBe(Infinity)
  expect(m.targetCostMultiple).toBe(0)
})

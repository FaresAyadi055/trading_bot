import { test, expect } from 'bun:test'
import { getStrategy, registerStrategy, registerStrategies, strategies, strategyCatalog, strategyName, unregisterStrategy } from '../src/strategies'
import type { Strategy } from '../src/strategies/types'
import type { Row } from '../src/features'

const row = (over: Partial<Row> = {}): Row => ({
  symbol: 'BTCUSDT', t: 0, open: 100, high: 101, low: 99, close: 100, volume: 1,
  ema200: 90, atr14: 1, volRatio: 2, persistenceEr: 0.8, relReturn: 0.1,
  atrPctPctl: 0.9, volumeUsdMedian: 500_000_000, dataOk: true, ...over,
})

const demo: Strategy = {
  id: 'demo', name: 'Demo strategy',
  evaluate: ({ row }) => (row.close > row.ema200 ? { score: 0.7, stopAtr: 2 } : null),
}

const shipped = ['donchian', 'bollinger-squeeze', 'bollinger-reclaim']

test('the system ships with the three built-in strategies', () => {
  expect(strategies().map((s) => s.id)).toEqual(shipped)
  expect(strategyCatalog()).toEqual({
    donchian: 'Donchian 40',
    'bollinger-squeeze': 'Bollinger squeeze',
    'bollinger-reclaim': 'Bollinger reclaim',
  })
  expect(strategyName(null)).toBeUndefined()
  expect(getStrategy('bollinger-squeeze')?.requiresMarket).toBe(true)
  expect(getStrategy('bollinger-reclaim')?.requiresMarket).toBe(true)
  expect(getStrategy('donchian')?.requiresMarket).toBeUndefined()
})

test('register / unregister makes a strategy available by id', () => {
  const before = strategies().length
  const off = registerStrategy(demo)
  expect(getStrategy('demo')).toBe(demo)
  expect(strategies().length).toBe(before + 1)
  expect(strategyCatalog().demo).toBe('Demo strategy')
  expect(strategyName('demo')).toBe('Demo strategy')
  // unknown ids fall back to the persisted id (old trades remain readable after a strategy is removed)
  expect(strategyName('retired')).toBe('retired')
  off()
  expect(getStrategy('demo')).toBeUndefined()
  expect(strategies().length).toBe(before)
})

test('registerStrategies adds a list and unregisterStrategy removes one', () => {
  const other: Strategy = { id: 'other', name: 'Other', evaluate: () => null }
  registerStrategies([demo, other])
  expect(strategies().map((s) => s.id)).toContain('demo')
  expect(strategies().map((s) => s.id)).toContain('other')
  expect(unregisterStrategy('demo')).toBe(true)
  expect(unregisterStrategy('demo')).toBe(false)
  expect(getStrategy('other')).toBe(other)
  unregisterStrategy('other')
})

test('a strategy evaluates against the row and can see the universe', () => {
  registerStrategy(demo)
  const r = row()
  expect(demo.evaluate({ row: r, universe: [r] })).toEqual({ score: 0.7, stopAtr: 2 })
  expect(demo.evaluate({ row: row({ close: 80 }), universe: [r] })).toBeNull()
  unregisterStrategy('demo')
})

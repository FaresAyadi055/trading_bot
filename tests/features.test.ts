import { test, expect } from 'bun:test'
import { buildSeries } from '../src/features'
import { P } from '../src/params'
import { BAR_MS } from '../src/time'
import type { Candle } from '../src/types'

/** A smooth series; `gapAt` inserts one missing bar before that index (all later bars shift by one bar slot). */
const candles = (n: number, gapAt?: number): Candle[] =>
  Array.from({ length: n }, (_, i) => {
    const px = 100 + i * 0.1
    return { t: i * BAR_MS + (gapAt != null && i >= gapAt ? BAR_MS : 0), o: px, h: px + 1, l: px - 1, c: px + 0.5, v: 1000 + (i % 7) }
  })

test('dataOk: a gap-free warmup window is usable', () => {
  const s = buildSeries(candles(500))
  expect(s.dataOk[P.warmupBars - 2]).toBe(0) // one bar short of the warmup
  expect(s.dataOk[P.warmupBars - 1]).toBe(1)
  expect(s.dataOk[499]).toBe(1)
})

test('dataOk: a gap 100+ bars back invalidates the whole window, not just the last two bars', () => {
  // This is the reported bug: the old check only looked at t[i]-t[i-1] and t[i]-t[i-2], so a gap
  // 100 bars earlier still returned dataOk = 1.
  const s = buildSeries(candles(500, 350))
  expect(s.dataOk[499]).toBe(0)
  expect(s.dataOk[450]).toBe(0)
})

test('dataOk: it recovers only after a full gap-free warmup window', () => {
  const s = buildSeries(candles(500, 50))
  // The contiguous run starts at the gap (index 50); the first usable bar needs 400 bars of it.
  expect(s.dataOk[50 + P.warmupBars - 2]).toBe(0)
  expect(s.dataOk[50 + P.warmupBars - 1]).toBe(1)
  expect(s.dataOk[499]).toBe(1)
})

test('volumeUsdMedian uses 30 complete 1h days (720 bars), not the old 180-bar 4h window', () => {
  const s = buildSeries(candles(800))
  expect(Number.isNaN(s.volumeUsdMedian[718])).toBe(true)
  expect(Number.isFinite(s.volumeUsdMedian[719])).toBe(true)
  expect(Number.isFinite(s.volumeUsdMedian[799])).toBe(true)
})

test('Bollinger, EMA50, volume-ratio and Donchian features are index-aligned', () => {
  const s = buildSeries(candles(500))
  const i = 499
  const mid = s.c.slice(i - 19, i + 1).reduce((a, x) => a + x, 0) / 20
  expect(s.bbMid[i]).toBeCloseTo(mid, 10)
  expect(s.bbUpper[i]).toBeGreaterThan(s.bbMid[i]!)
  expect(s.bbLower[i]).toBeLessThan(s.bbMid[i]!)
  expect(s.pctB[i]).toBeCloseTo((s.c[i]! - s.bbLower[i]!) / (s.bbUpper[i]! - s.bbLower[i]!), 12)
  expect(s.bbBw[i]).toBeCloseTo((s.bbUpper[i]! - s.bbLower[i]!) / s.bbMid[i]!, 12)
  expect(Number.isFinite(s.bbBwPct[i])).toBe(true)
  expect(s.ema50[i]).toBeGreaterThan(0)
  expect(s.volRel24[i]).toBeCloseTo(s.v[i]! / s.volMed24[i]!, 12)
  expect(s.donchianHigh40[i]).toBeCloseTo(Math.max(...s.h.slice(i - 40, i)), 12)
})

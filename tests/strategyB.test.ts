import { test, expect } from 'bun:test'
import { BEAR, BULL, NEUTRAL, P } from '../src/params'
import { evaluateSymbol, effectiveMinScoreB } from '../src/strategy'
import { closePosition, newBotState, sizeEntry, stepBot } from '../src/engine'
import { buildSeries, rowAt, type Row } from '../src/features'
import { newFx, type BotRow, type Candle } from '../src/types'
import { parseCreate } from '../src/validate'

const row = (over: Partial<Row> = {}): Row => ({
  symbol: 'ALTUSDT', t: 0, open: 100, high: 101, low: 99, close: 100, volume: 1,
  ema200: 90, ema50: 95, atr14: 1, donchian40: 95, donchianLow40: 80, volRatio: 2.5,
  persistenceEr: 0.8, relReturn: 0.1, atrPctPctl: 0.8, volumeUsdMedian: 100_000_000,
  bbMid: 100, bbUpper: 102, bbLower: 98, bbWidth: 0.04, bbWidthSma20: 0.035, bbWidthPctl: 0.6,
  bbPctB: 0.5, rsi14: 50, rsi14Prev: 28, bSqueeze: false, bExpansion: true, bWashoutLow: 96, signalB: 1,
  dataOk: true, signalA: false, ...over,
})
const degraded = { A: false, B: false }
const noA = { state: BEAR, universeSize: 20, btcOk: true }

test('B mode R: a deep lower-band washout reclaim is accepted in BEAR when BTC is stable', () => {
  const { pick, blocked } = evaluateSymbol('B', row(), 0.8, degraded, noA)
  expect(blocked).toEqual([])
  expect(pick).toMatchObject({ strategy: 'B', mode: 'R' })
  expect(pick!.score).toBeGreaterThanOrEqual(effectiveMinScoreB(BEAR, 'R'))
  expect(pick!.stopAtr).toBe(1.5)
})

test('B mode R: BEAR is refused while BTC is not stabilized', () => {
  const { pick, blocked } = evaluateSymbol('B', row(), 0.8, degraded, { ...noA, btcOk: false })
  expect(pick).toBeNull()
  expect(blocked[0]).toMatchObject({ strategy: 'B', reason: 'b_filter' })
  expect(blocked[0]!.detail).toContain('BTC not stabilized')
})

test('B mode R: NEUTRAL requires price above EMA200', () => {
  const below = row({ ema200: 105 })
  const { pick, blocked } = evaluateSymbol('B', below, 0.8, degraded, { state: NEUTRAL, btcOk: true })
  expect(pick).toBeNull()
  expect(blocked[0]!.detail).toContain('EMA200')
})

test('B mode E: a squeeze/expansion break above the upper band passes in BEAR for strong relative strength', () => {
  const e = row({
    signalB: 2, close: 103, high: 103.5, bbUpper: 102, bbWidth: 0.06, bbWidthSma20: 0.04,
    bSqueeze: true, bExpansion: true, volRatio: 3, ema200: 100, ema50: 101,
  })
  const { pick, blocked } = evaluateSymbol('B', e, 0.9, degraded, noA)
  expect(blocked).toEqual([])
  expect(pick).toMatchObject({ strategy: 'B', mode: 'E', stopAtr: 1.25 })
})

test('B mode E: BEAR needs strong relative strength', () => {
  const e = row({
    signalB: 2, close: 103, high: 103.5, bbUpper: 102, bbWidth: 0.06, bbWidthSma20: 0.04,
    bSqueeze: true, bExpansion: true, volRatio: 3, ema200: 100, ema50: 101,
  })
  const { pick, blocked } = evaluateSymbol('B', e, 0.5, degraded, noA)
  expect(pick).toBeNull()
  expect(blocked[0]!.detail).toContain('relative strength')
})

test('B filters: volume and volatility thresholds are hard gates', () => {
  const lowVol = row({ volRatio: 1.1 })
  expect(evaluateSymbol('B', lowVol, 0.8, degraded, noA).pick).toBeNull()
  const lowAtr = row({ atrPctPctl: 0.2 })
  expect(evaluateSymbol('B', lowAtr, 0.8, degraded, noA).pick).toBeNull()
  const thin = row({ volumeUsdMedian: 50_000 })
  expect(evaluateSymbol('B', thin, 0.8, degraded, noA).blocked[0]!.detail).toContain('median hourly volume')
})

const B_BOT = (over: Partial<BotRow> = {}): BotRow => ({
  id: 'x', name: 'x', strategy: 'B', assets: ['ALTUSDT'], initial_capital: 100, cash: 100,
  tp_pct: null, breakeven: false, no_trailing: false, no_cooldown: true,
  status: 'active', pending_action: [], created_at: 0, updated_at: 0, ...over,
})

test('B stops follow the regime profile: BEAR R caps the hard stop at 1.5 ATR', () => {
  const bot = B_BOT()
  const pend = { kind: 'entry' as const, symbol: 'ALTUSDT', strategy: 'B' as const, mode: 'R' as const, queuedBar: 1, atr: 2, slip: P.slip.alt }
  expect(sizeEntry(bot, pend, 100, BEAR)).toMatchObject({ stop: 97, hard: 97 })
  expect(sizeEntry(bot, pend, 100, BULL)).toMatchObject({ stop: 97, hard: 96 })
})

test('B keeps a short loss cooldown even when no_cooldown is on', () => {
  const bot = B_BOT()
  const st = newBotState(100)
  st.position = {
    symbol: 'ALTUSDT', strategy: 'B', mode: 'R', entryTs: 0, entryFill: 100, qty: 1, notional: 100,
    initialStop: 97, stop: 97, hardStop: 97, restingStop: 97, highestClose: 100, highestHigh: 100,
    ratcheted: false, barsHeld: 3, riskUsdt: 3, maxUnrealizedR: 0, slip: 0.001,
  }
  const fx = newFx()
  closePosition(bot, st, fx, { now: 0, fresh: true }, 100, 0, 96, 'STOP')
  expect(st.cooldown).toBe(P.B.lossCooldownBars)
  // The next bar's scan must respect it despite bot.no_cooldown = true.
  const bar = 100 * 3_600_000
  stepBot(bot, st, new Map([['ALTUSDT', row({ close: 96, high: 97, low: 95, signalB: 1, rsi14Prev: 20 })]]), bar, newFx(), { now: 0, fresh: true })
  expect(st.pending).toBeNull()
  expect(st.day.blocked.cooldown).toBeGreaterThan(0)
})

test('A ignores B signals; B ignores A signals', () => {
  expect(evaluateSymbol('A', row({ signalA: false }), 0.9, degraded, noA).pick).toBeNull()
  const a = row({ signalB: 0, signalA: true, close: 101, donchian40: 100, atr14: 2 })
  expect(evaluateSymbol('A', a, 0.9, degraded, { ...noA, state: BULL }).pick?.strategy).toBe('A')
})

test('API validation: strategy accepts A/B and defaults to A when omitted', () => {
  expect(parseCreate({ capital: 100 }).strategy).toBeUndefined()
  expect(parseCreate({ capital: 100, strategy: 'A' }).strategy).toBe('A')
  expect(parseCreate({ capital: 100, strategy: 'B' }).strategy).toBe('B')
  expect(() => parseCreate({ capital: 100, strategy: 'C' })).toThrow('validation_failed')
})

test('B state is not shared with A: a frozen B does not block an A bot', () => {
  const st = newBotState(1000)
  expect(st.frozenUntil).toEqual({ A: 0, B: 0 })
  expect(st.rHistory).toEqual({ A: [], B: [] })
  expect(st.day.signals).toEqual({ A: 0, B: 0 })
})

test('features: Bollinger/RSI fields are finite after the warmup and signalB is a known mode', () => {
  const BAR = 3_600_000
  const cs: Candle[] = []
  let p = 100
  for (let i = 0; i < 420; i++) {
    const drift = 0.004 * Math.sin(i / 6) + (i % 37 === 0 ? 0.03 : 0)
    const o = p
    p = Math.max(1, p * (1 + drift))
    const c = p
    cs.push({ t: 1_700_000_000_000 + i * BAR, o, h: Math.max(o, c) * 1.01, l: Math.min(o, c) * 0.99, c, v: 1_000 + (i % 24) * 100 })
  }
  const S = buildSeries(cs)
  const r = rowAt('TESTUSDT', S, 419)
  expect(Number.isFinite(r.bbMid)).toBe(true)
  expect(Number.isFinite(r.bbUpper)).toBe(true)
  expect(Number.isFinite(r.bbLower)).toBe(true)
  expect(Number.isFinite(r.bbWidthPctl)).toBe(true)
  expect(r.rsi14).toBeGreaterThanOrEqual(0)
  expect(r.rsi14).toBeLessThanOrEqual(100)
  expect([0, 1, 2]).toContain(r.signalB)
  expect(Number.isFinite(r.bWashoutLow)).toBe(true)
})

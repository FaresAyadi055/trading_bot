import { test, expect, beforeAll, beforeEach } from 'bun:test'
process.env.DB_PATH = ':memory:'
process.env.MODE = 'test'
process.env.NO_WORKER = '1'
process.env.ACCESS_TOKEN = 'test-token'
process.env.TELEGRAM_BOT_TOKEN = 'x'
process.env.TELEGRAM_CHAT_ID = '1'

import { BAR_MS, barIndex } from '../src/time'
const BAR = BAR_MS
// closed candles ending ~now so "fresh" notifications fire
const END = Math.floor(Date.now() / BAR) * BAR - BAR
function candles(n: number, crashAt: number, seed = 0) {
  const out = []
  let p = 100
  const T0 = END - (n - 1) * BAR
  for (let i = 0; i < n; i++) {
    const noise = Math.sin(i * 1.7 + seed) * 0.3
    // 1.5% drift gives a ~1.7% ATR (synthetic data) while keeping the trend clean enough to score.
    const drift = i < crashAt ? 0.015 : -0.03
    const o = p
    p = Math.max(1, p * (1 + drift + noise * 0.01))
    const c = p
    out.push({ t: T0 + i * BAR, o, h: Math.max(o, c) * 1.003, l: Math.min(o, c) * 0.997, c, v: i % 5 === 0 ? 3_000_000 : 1_000_000 })
  }
  return out
}

let m: any
beforeAll(async () => {
  m = {
    bots: await import('../src/bots'), runner: await import('../src/runner'), db: (await import('../src/db')).db,
    ind: await import('../src/indicators'), v: await import('../src/validate'),
    sym: await import('../src/symbols'), feat: await import('../src/features'), engine: await import('../src/engine'),
    types: await import('../src/types'), strategies: await import('../src/strategies'), params: await import('../src/params'),
  }
})

/** Seed the dynamic universe (the only source of a bot's asset list now). */
function select(symbols: string[]) {
  m.db.query('DELETE FROM universe').run()
  const ins = m.db.query('INSERT INTO universe(symbol,selected,rank,metrics,reason,updated_at,added_at) VALUES(?,?,?,?,?,?,?)')
  const data = (i: number) => JSON.stringify({ quoteVolume24h: 1e9 - i, medianDailyUsd: 1e9, bars: 500, contiguous: true, historyOk: true, lastBar: 0 })
  symbols.forEach((s, i) => ins.run(s, 1, i + 1, data(i), '', Date.now(), Date.now()))
}
beforeEach(() => { for (const b of m.bots.listBots()) m.bots.deleteBot(b.id, 'now') })
const position = (symbol: string) => ({
  symbol, strategy: 'A', entryTs: 1, entryFill: 100, qty: 1, notional: 100, initialStop: 97, stop: 97, hardStop: 96,
  restingStop: 96, highestClose: 100, highestHigh: 100, ratcheted: false, barsHeld: 1, riskUsdt: 3, maxUnrealizedR: 0, slip: 0.001,
})
/** A trivial plugin used only by engine tests; it is removed again so the shipped registry stays empty. */
const demoStrategy = {
  id: 'demo', name: 'Demo',
  evaluate: ({ row }: any) => (row.dataOk ? { score: 1 } : null),
}

test('indicators: ema/er/quantile/population std/prior rank', () => {
  const c = Array.from({ length: 50 }, (_, i) => 100 + i)
  expect(m.ind.efficiencyRatio(c, 20)[30]).toBeCloseTo(1)
  expect(Number.isNaN(m.ind.efficiencyRatio(new Array(30).fill(5), 20)[25])).toBe(true) // zero denominator -> NaN
  expect(Number.isNaN(m.ind.ema(c, 20)[18])).toBe(true)
  expect(Number.isFinite(m.ind.ema(c, 20)[19])).toBe(true)
  expect(m.ind.quantile([1, 2, 3, 4, 5], 0.2)).toBeCloseTo(1.8)
  expect(m.ind.rollingStd0([1, 2, 3, 4], 4)[3]).toBeCloseTo(Math.sqrt(1.25)) // ddof=0
  const r = m.ind.priorRank(Array.from({ length: 310 }, (_, i) => i), 300)
  expect(Number.isNaN(r[300])).toBe(true) // reference starts at n+1
  expect(r[301]).toBe(1)
})

test('validation: hand-written parsing, capital and universe config', () => {
  const c = m.v.parseCreate({ name: '  my bot  ', capital: 100 })
  expect(c.name).toBe('my bot')
  expect(c.capital).toBe(100)
  expect(m.v.parseCreate({ capital: 100, takeProfitPct: 20 }).takeProfitPct).toBe(20)
  expect(m.v.parseCreate({ capital: 100, breakeven: true }).breakeven).toBe(true)
  expect(m.v.parseCreate({ capital: 100, noTrailing: true }).noTrailing).toBe(true)
  expect(m.v.parseCreate({ capital: 100, noCooldown: true }).noCooldown).toBe(true)
  expect(m.v.parseUpdate({ noTrailing: false }).noTrailing).toBe(false)
  expect(m.v.parseUpdate({ noCooldown: false }).noCooldown).toBe(false)
  expect(m.v.parseCreate({ capital: 100, strategy: '  donchian  ' }).strategy).toBe('donchian')
  expect(m.v.parseUpdate({ strategy: 'bollinger-squeeze' }).strategy).toBe('bollinger-squeeze')
  expect(() => m.v.parseCreate({ capital: 100, strategy: '' })).toThrow()
  expect(() => m.v.parseCreate({ capital: 100, breakeven: 'yes' })).toThrow()
  expect(() => m.v.parseCreate({ capital: 100, noTrailing: 'yes' })).toThrow()
  expect(() => m.v.parseCreate({ capital: 100, noCooldown: 'yes' })).toThrow()
  expect(() => m.v.parseCreate({ capital: 100, takeProfitPct: 201 })).toThrow()
  expect(m.v.parseUpdate({ takeProfitPct: null }).takeProfitPct).toBeNull()
  expect(m.v.parseUpdate({ takeProfitPct: 0 }).takeProfitPct).toBe(0)
  const e = (() => { try { m.v.parseCreate({ capital: -1 }) } catch (x) { return x } })() as any
  expect(e.status).toBe(400)
  expect(e.issues.length).toBeGreaterThanOrEqual(1)
  expect(m.v.parseUniverseConfig({ maxAssets: 25 })).toEqual({ maxAssets: 25 })
  expect(() => m.v.parseUniverseConfig({ maxAssets: 0 })).toThrow()
  expect(m.v.parseWhen(undefined)).toBe('after_exit')
  expect(() => m.v.parseWhen('later')).toThrow()
})

test('sizing: every entry commits the whole cash allocation, with the 1 ATR stop', () => {
  select(['BTCUSDT'])
  const bot = m.bots.createBot({ name: 'ai', capital: 100 })
  const pend: any = { kind: 'entry', symbol: 'BTCUSDT', strategy: 'A', queuedBar: 1, atr: 1, stopAtr: 1, slip: 0.0005 }
  const z = m.engine.sizeEntry(bot, pend, 100)
  expect(z.ok).toBe(true)
  if (!z.ok) return
  expect(z.notional).toBe(100) // entire cash, not a risk budget or a position cap
  expect(z.stop).toBeCloseTo(99, 10) // 1 ATR initial stop
  expect(z.hard).toBeCloseTo(99, 10) // 1 ATR hard stop
  expect(z.stopDist).toBeCloseTo(1 + 100 * 0.0005 * 5, 10)
})

test('trail: the exchange resting stop is the 2 ATR close trail', () => {
  const makeState = () => {
    const st = m.engine.newBotState(0)
    st.position = {
      symbol: 'BTCUSDT', strategy: 'A', entryTs: END, entryFill: 100, qty: 1, notional: 100,
      initialStop: 98, stop: 98, hardStop: 98, restingStop: 98, highestClose: 100, highestHigh: 100,
      ratcheted: false, barsHeld: 1, riskUsdt: 2, maxUnrealizedR: 0, slip: 0.001,
    }
    return st
  }
  const bar = (close: number, high: number, low: number) => ({
    symbol: 'BTCUSDT', t: END, open: close, high, low, close, volume: 1, ema200: 90, atr14: 1,
    volRatio: 2, persistenceEr: 0.8, relReturn: 0.1, atrPctPctl: 0.5,
    volumeUsdMedian: 1e9, dataOk: true,
  })
  const run = () => {
    const bot: any = { id: 'ai2', name: 'x', assets: ['BTCUSDT'], initial_capital: 100, cash: 0, status: 'active', pending_action: [] }
    const st = makeState()
    for (const r of [bar(100.5, 100.6, 99.5), bar(101, 101.2, 100.4), bar(110, 110.5, 105)])
      m.engine.stepBot(bot, st, new Map([['BTCUSDT', r]]), END, m.types.newFx(), { now: Date.now(), fresh: true })
    return st
  }
  const ai = run()
  // the trail starts from entry (no breakeven floor) and never loosens
  expect(ai.position!.stop).toBeCloseTo(108, 10) // highestClose - 2 ATR
  expect(ai.position!.restingStop).toBeCloseTo(108, 10) // the order on the exchange is the same level
})

test('disable trailing: the stop stays at the initial level, the breakeven floor still applies', () => {
  const bar = (close: number, high: number, low: number) => ({
    symbol: 'BTCUSDT', t: END, open: close, high, low, close, volume: 1, ema200: 90, atr14: 1,
    volRatio: 2, persistenceEr: 0.8, relReturn: 0.1, atrPctPctl: 0.5,
    volumeUsdMedian: 1e9, dataOk: true,
  })
  const make = (noTrailing: boolean, breakeven: boolean) => {
    const bot: any = {
      id: 'nt', name: 'nt', assets: ['BTCUSDT'], initial_capital: 100, cash: 0, tp_pct: null,
      breakeven, no_trailing: noTrailing, status: 'active', pending_action: [],
    }
    const st = m.engine.newBotState(0)
    st.position = {
      symbol: 'BTCUSDT', strategy: 'A', entryTs: END, entryFill: 100, qty: 1, notional: 100,
      initialStop: 97, stop: 97, hardStop: 96.5, restingStop: 96.5, highestClose: 100, highestHigh: 100,
      ratcheted: false, barsHeld: 1, riskUsdt: 3.5, maxUnrealizedR: 0, slip: 0.001,
    }
    return { bot, st }
  }
  const be = m.engine.breakevenPrice(make(false, false).st.position)
  const upBar = bar(108, 110, 100)

  // trailing disabled and no breakeven: the stop never moves (a trail would be 108 - 2 ATR = 106)
  const off = make(true, false)
  m.engine.stepBot(off.bot, off.st, new Map([['BTCUSDT', upBar]]), END, m.types.newFx(), { now: Date.now(), fresh: true })
  expect(off.st.position!.stop).toBeCloseTo(97, 6)
  expect(off.st.position!.restingStop).toBeCloseTo(97, 6)

  // trailing disabled but breakeven on: the stop may still move to the net-breakeven floor, not to the trail
  const on = make(true, true)
  m.engine.stepBot(on.bot, on.st, new Map([['BTCUSDT', upBar]]), END, m.types.newFx(), { now: Date.now(), fresh: true })
  expect(on.st.position!.stop).toBeCloseTo(be, 6)
  expect(on.st.position!.stop).toBeLessThan(106)
  expect(on.st.position!.restingStop).toBeCloseTo(be, 6)

  // the default (flag off) keeps trailing normally
  const trailOn = make(false, false)
  m.engine.stepBot(trailOn.bot, trailOn.st, new Map([['BTCUSDT', upBar]]), END, m.types.newFx(), { now: Date.now(), fresh: true })
  expect(trailOn.st.position!.stop).toBeCloseTo(106, 6)
})

test('take-profit: intrabar exit at the net target', () => {
  const bar = (close: number, high: number, low: number) => ({
    symbol: 'BTCUSDT', t: END, open: close, high, low, close, volume: 1, ema200: 90, atr14: 1,
    volRatio: 2, persistenceEr: 0.8, relReturn: 0.1, atrPctPctl: 0.5,
    volumeUsdMedian: 1e9, dataOk: true,
  })
  const make = (tp: number | null) => {
    const bot: any = { id: 'tp', name: 'tp', assets: ['BTCUSDT'], initial_capital: 100, cash: 0, tp_pct: tp, status: 'active', pending_action: [] }
    const st = m.engine.newBotState(0)
    st.position = {
      symbol: 'BTCUSDT', strategy: 'A', entryTs: END, entryFill: 100, qty: 1, notional: 100,
      initialStop: 97, stop: 97, hardStop: 96.5, restingStop: 96.5, highestClose: 100, highestHigh: 100,
      ratcheted: false, barsHeld: 1, riskUsdt: 3.5, maxUnrealizedR: 0, slip: 0.001,
    }
    return { bot, st }
  }
  // 20% of the 100 USDT entry capital, grossed up for the 0.1% exit fee and 0.1% slip
  const { bot, st } = make(20)
  const tp = m.engine.takeProfitPrice(bot, st.position)
  expect(tp).toBeCloseTo(120.24, 1)

  const fx = m.types.newFx()
  m.engine.stepBot(bot, st, new Map([['BTCUSDT', bar(119, 120.1, 118)]]), END, fx, { now: Date.now(), fresh: true })
  expect(st.position).not.toBeNull() // high stayed below the target
  m.engine.stepBot(bot, st, new Map([['BTCUSDT', bar(120, 121, 119)]]), END + BAR, fx, { now: Date.now(), fresh: true })
  expect(st.position).toBeNull()
  const sell = fx.tx.find((t: any) => t.action === 'SELL')!
  expect(sell.exit_reason).toBe('TAKE_PROFIT')
  expect(sell.pnl).toBeCloseTo(20, 1) // the dashboard's "new equity" minus the entry capital

  // disabled threshold
  const off = make(0)
  expect(m.engine.takeProfitPrice(off.bot, off.st.position)).toBeNull()
})

test('take-profit: sizing reserves the 5x stop-slippage stress inside the 3 ATR target', () => {
  select(['BTCUSDT'])
  // BTC, 6% ATR: the 1 ATR hard stop (6%) plus the 5x stop-slippage stress (0.25%) fits inside the 3 ATR TP.
  const bot = m.bots.createBot({ name: 'tpcap', capital: 100 })
  const pend: any = { kind: 'entry', symbol: 'BTCUSDT', strategy: 'A', queuedBar: 1, atr: 6, stopAtr: 1, slip: 0.0005 }
  const z = m.engine.sizeEntry(bot, pend, 100)
  expect(z.ok).toBe(true)
  if (!z.ok) return
  const stress = 100 * 0.0005 * 5
  expect(z.stop).toBeCloseTo(94, 10) // 1 ATR initial stop
  expect(z.hard).toBeCloseTo(94, 10) // 1 ATR hard stop
  expect(z.stopDist).toBeCloseTo(6 + stress, 10) // stop + 5x stop slippage

  // A TP whose 3 ATR profit is smaller than the stop-slippage stress itself is unusable.
  const bad = m.engine.sizeEntry(bot, { ...pend, atr: 0.01 }, 100)
  expect(bad.ok).toBe(false)
  if (bad.ok) return
  expect(bad.why).toContain('too close')
})

test('entry take-profit: the stored percentage is the exact price equivalent of 3 ATR', () => {
  const notional = 1000, qty = 10, fill = 100, atr = 2, slip = 0.0005
  const pct = m.engine.entryTakeProfitPct(fill, atr, notional, qty, slip)
  const pos: any = { notional, qty, entryFill: fill, slip }
  const bot: any = { tp_pct: pct }
  expect(m.engine.takeProfitPrice(bot, pos)).toBeCloseTo(fill + 3 * atr, 10)
})

test('stop-to-breakeven: with a take-profit the arm is a fraction of the TP distance', () => {
  const bar = (close: number, high: number, low: number, open = close) => ({
    symbol: 'BTCUSDT', t: END, open, high, low, close, volume: 1, ema200: 90, atr14: 4,
    volRatio: 2, persistenceEr: 0.8, relReturn: 0.1, atrPctPctl: 0.5,
    volumeUsdMedian: 1e9, dataOk: true,
  })
  const bot: any = { id: 'tpbe', name: 'tpbe', assets: ['BTCUSDT'], initial_capital: 100, cash: 0, tp_pct: 10, breakeven: true, status: 'active', pending_action: [] }
  const st = m.engine.newBotState(0)
  const initialStop = 100 - 1 * 4 // 1 ATR stop on a 4% ATR
  st.position = {
    symbol: 'BTCUSDT', strategy: 'A', entryTs: END, entryFill: 100, qty: 1, notional: 100,
    initialStop, stop: initialStop, hardStop: initialStop, restingStop: initialStop,
    highestClose: 100, highestHigh: 100, ratcheted: false, barsHeld: 1, riskUsdt: 4.5, maxUnrealizedR: 0, slip: 0.001,
  }
  const tp = m.engine.takeProfitPrice(bot, st.position)!
  const arm = 100 + 0.5 * (tp - 100)
  const be = m.engine.breakevenPrice(st.position)

  // just below the arm: the BE floor is not applied
  m.engine.stepBot(bot, st, new Map([['BTCUSDT', bar(100 + 0.5 * (tp - 100) - 1, arm - 1, 99)]]), END, m.types.newFx(), { now: Date.now(), fresh: true })
  expect(st.position!.stop).toBeLessThan(be)

  // past the arm (but below the TP): both stops floor at net breakeven
  m.engine.stepBot(bot, st, new Map([['BTCUSDT', bar(arm, arm, 99)]]), END + BAR, m.types.newFx(), { now: Date.now(), fresh: true })
  expect(st.position!.stop).toBeCloseTo(be, 6)
  expect(st.position!.restingStop).toBeCloseTo(be, 6)

  // a pullback to the floor exits there; with no buffer the 5x stop-slip stress makes it a small loss
  const fx = m.types.newFx()
  m.engine.stepBot(bot, st, new Map([['BTCUSDT', bar(be + 0.1, be + 0.3, be - 1, be + 0.2)]]), END + 2 * BAR, fx, { now: Date.now(), fresh: true })
  expect(st.position).toBeNull()
  const sell = fx.tx.find((t: any) => t.action === 'SELL')!
  expect(sell.exit_reason).toBe('STOP')
  expect(sell.pnl).toBeGreaterThan(-1)
})

test('time and stagnation exits: stagnation at 24 bars, time stop at 48', () => {
  const bar = {
    symbol: 'BTCUSDT', t: END, open: 100, high: 100.2, low: 99.8, close: 100, volume: 1, ema200: 90, atr14: 1,
    volRatio: 2, persistenceEr: 0.8, relReturn: 0.1, atrPctPctl: 0.5,
    volumeUsdMedian: 1e9, dataOk: true,
  }
  const make = (barsHeld: number, maxR: number) => {
    const bot: any = { id: 'exits', name: 'exits', assets: ['BTCUSDT'], initial_capital: 100, cash: 0, tp_pct: null, breakeven: false, status: 'active', pending_action: [] }
    const st = m.engine.newBotState(0)
    st.position = {
      symbol: 'BTCUSDT', strategy: 'A', entryTs: END, entryFill: 100, qty: 1, notional: 100,
      initialStop: 97, stop: 97, hardStop: 96.5, restingStop: 96.5, highestClose: 100, highestHigh: 100,
      ratcheted: false, barsHeld, riskUsdt: 3.5, maxUnrealizedR: maxR, slip: 0.001,
    }
    return { bot, st }
  }
  const step = (bot: any, st: any) => m.engine.stepBot(bot, st, new Map([['BTCUSDT', bar]]), END, m.types.newFx(), { now: Date.now(), fresh: true })

  // 23 bars held with <1R: survives the bar that takes it to 24, exits on the next one
  const slow = make(23, 0.2)
  step(slow.bot, slow.st)
  expect(slow.st.position).not.toBeNull()
  expect(slow.st.position!.barsHeld).toBe(24)
  const fx = m.types.newFx()
  m.engine.stepBot(slow.bot, slow.st, new Map([['BTCUSDT', bar]]), END + BAR, fx, { now: Date.now(), fresh: true })
  expect(slow.st.position).toBeNull()
  expect(fx.tx.find((t: any) => t.action === 'SELL')!.exit_reason).toBe('STAGNATION')

  // a trade that reached +1R is not stagnant; the 48-bar time cap still closes it
  const winner = make(24, 1.2)
  step(winner.bot, winner.st)
  expect(winner.st.position).not.toBeNull()
  winner.st.position!.barsHeld = 47
  step(winner.bot, winner.st)
  expect(winner.st.position).not.toBeNull()
  expect(winner.st.position!.barsHeld).toBe(48)
  const fxt = m.types.newFx()
  m.engine.stepBot(winner.bot, winner.st, new Map([['BTCUSDT', bar]]), END + BAR, fxt, { now: Date.now(), fresh: true })
  expect(winner.st.position).toBeNull()
  expect(fxt.tx.find((t: any) => t.action === 'SELL')!.exit_reason).toBe('TIME')
})

test('cooldown override: no_cooldown skips the post-exit pause and releases an active one', () => {
  const makeBar = (low: number) => ({
    symbol: 'BTCUSDT', t: END, open: 100, high: 100.2, low, close: 100, volume: 1, ema200: 90, atr14: 1,
    volRatio: 2, persistenceEr: 0.8, relReturn: 0.1, atrPctPctl: 0.5,
    volumeUsdMedian: 1e9, dataOk: true,
  })
  const make = (noCooldown: boolean) => {
    const bot: any = { id: 'nc', name: 'nc', assets: ['BTCUSDT'], initial_capital: 100, cash: 0, tp_pct: null, breakeven: false, no_cooldown: noCooldown, status: 'active', pending_action: [] }
    const st = m.engine.newBotState(0)
    st.position = {
      symbol: 'BTCUSDT', strategy: 'A', entryTs: END, entryFill: 100, qty: 1, notional: 100,
      initialStop: 97, stop: 97, hardStop: 96.5, restingStop: 96.5, highestClose: 100, highestHigh: 100,
      ratcheted: false, barsHeld: 1, riskUsdt: 3.5, maxUnrealizedR: 0, slip: 0.001,
    }
    return { bot, st }
  }
  // a stop-out sets the normal 12-bar cooldown; the override leaves it at 0
  for (const noCooldown of [false, true]) {
    const { bot, st } = make(noCooldown)
    m.engine.stepBot(bot, st, new Map([['BTCUSDT', makeBar(96)]]), END, m.types.newFx(), { now: Date.now(), fresh: true })
    expect(st.position).toBeNull()
    expect(st.cooldown).toBe(noCooldown ? 0 : 12)
  }
  // an already-running cooldown is ignored by the scan, so the next signal can enter immediately
  const bot: any = { id: 'nc2', name: 'nc2', assets: ['XUSDT'], initial_capital: 1000, cash: 1000, no_cooldown: true, strategy: 'demo', status: 'active', pending_action: [] }
  const st = m.engine.newBotState(1000)
  st.cooldown = 5
  const row = {
    symbol: 'XUSDT', t: END, open: 100, high: 106, low: 99, close: 106, volume: 500, ema200: 90, atr14: 2,
    volRatio: 3, persistenceEr: 1, relReturn: 0.1, atrPctPctl: 0.5, volumeUsdMedian: 1e9, dataOk: true,
  }
  const off = m.strategies.registerStrategy(demoStrategy)
  try {
    m.engine.stepBot(bot, st, new Map([['XUSDT', row]]), END, m.types.newFx(), { now: Date.now(), fresh: true })
    expect(st.pending?.strategy).toBe('demo')
  } finally {
    off()
  }
})

test('optional stop-to-breakeven: +0.5R floors both stops at net breakeven, then trails up', () => {
  const bar = (close: number, high: number, low: number, open = close) => ({
    symbol: 'BTCUSDT', t: END, open, high, low, close, volume: 1, ema200: 90, atr14: 1,
    volRatio: 2, persistenceEr: 0.8, relReturn: 0.1, atrPctPctl: 0.5,
    volumeUsdMedian: 1e9, dataOk: true,
  })
  const make = (breakeven: boolean) => {
    const bot: any = { id: 'be', name: 'be', assets: ['BTCUSDT'], initial_capital: 100, cash: 0, tp_pct: null, breakeven, status: 'active', pending_action: [] }
    const st = m.engine.newBotState(0)
    st.position = {
      symbol: 'BTCUSDT', strategy: 'A', entryTs: END, entryFill: 100, qty: 1, notional: 100,
      initialStop: 97, stop: 97, hardStop: 96.5, restingStop: 96.5, highestClose: 100, highestHigh: 100,
      ratcheted: false, barsHeld: 1, riskUsdt: 3.5, maxUnrealizedR: 0, slip: 0.001,
    }
    return { bot, st }
  }

  const be = m.engine.breakevenPrice(make(true).st.position)
  expect(be).toBeCloseTo(100.2002, 3) // 100 / (0.999 * 0.999)

  // disabled: the old trail-only behaviour is untouched
  const off = make(false)
  m.engine.stepBot(off.bot, off.st, new Map([['BTCUSDT', bar(103, 104, 99)]]), END, m.types.newFx(), { now: Date.now(), fresh: true })
  expect(off.st.position!.stop).toBeCloseTo(101, 6) // 103 - 2 ATR
  expect(off.st.position!.restingStop).toBeCloseTo(101, 6) // exchange stop == software trail

  // enabled: +0.67R arms the floor; both stops sit at net breakeven
  const on = make(true)
  m.engine.stepBot(on.bot, on.st, new Map([['BTCUSDT', bar(101, 102, 99)]]), END, m.types.newFx(), { now: Date.now(), fresh: true })
  expect(on.st.position!.maxUnrealizedR).toBeCloseTo(2 / 3, 6)
  expect(on.st.position!.stop).toBeCloseTo(be, 6)
  expect(on.st.position!.restingStop).toBeCloseTo(be, 6)

  // the trail climbs above breakeven; the resting stop follows the same trail
  m.engine.stepBot(on.bot, on.st, new Map([['BTCUSDT', bar(108, 110, 105)]]), END + BAR, m.types.newFx(), { now: Date.now(), fresh: true })
  expect(on.st.position!.stop).toBeCloseTo(106, 6) // 108 - 2 ATR
  expect(on.st.position!.restingStop).toBeCloseTo(106, 6)

  // a pullback to the resting stop exits there (not at the old hard stop)
  const fx = m.types.newFx()
  m.engine.stepBot(on.bot, on.st, new Map([['BTCUSDT', bar(106.1, 106.3, 105.8, 106.2)]]), END + 2 * BAR, fx, { now: Date.now(), fresh: true })
  expect(on.st.position).toBeNull()
  const sell = fx.tx.find((t: any) => t.action === 'SELL')!
  expect(sell.exit_reason).toBe('STOP')
  expect(sell.price).toBeCloseTo(106 * (1 - 0.001 * 5), 6)
  expect(sell.pnl).toBeGreaterThan(0)
})

test('symbols: unknown pairs are rejected, valid ones accepted', async () => {
  for (const b of m.bots.listBots()) m.bots.deleteBot(b.id, 'now') // other test files may share the process
  const calls: string[][] = []
  m.sym.setSymbolValidator(async (s: string[]) => { calls.push(s); return s.map((x) => ({ symbol: x, ok: x !== 'FAKEUSDT', reason: 'unknown Binance symbol' })) })
  await expect(m.sym.assertTradable(['FAKEUSDT'])).rejects.toMatchObject({ status: 400 })
  await m.sym.assertTradable(['PEPEUSDT'])
  expect(calls.length).toBe(2)
})

test('any asset: a registered strategy buys, logs strategy + notifications, idempotent, rolling window constant', () => {
  select(['PEPEUSDT'])
  const off = m.strategies.registerStrategy(demoStrategy)
  try {
    const bot = m.bots.createBot({ name: 't', capital: 1000, strategy: 'demo' })
    expect(bot.assets).toEqual(['PEPEUSDT'])
    const cs = candles(520, 470)
    m.runner.upsertCandles('PEPEUSDT', cs.slice(0, 251))
    // pretend the bot was live since bar 250 and let time pass bar by bar (live mode never replays history)
    const { st } = m.bots.loadState(bot.id)
    m.bots.saveState(bot.id, st, cs[250].t)
    for (let i = 251; i < cs.length; i++) {
      m.runner.upsertCandles('PEPEUSDT', [cs[i]])
      m.runner.processAll(cs[i].t + BAR + 5000)
    }
    const txs = m.db.query('SELECT * FROM transactions WHERE bot_id=? ORDER BY id').all(bot.id) as any[]
    const buys = txs.filter((t) => t.action === 'BUY'), sells = txs.filter((t) => t.action === 'SELL')
    expect(buys.length).toBeGreaterThan(0)
    expect(sells.length).toBeGreaterThan(0)
    expect(buys[0].strategy).toBe('demo')
    expect(sells[0].exit_reason).toBeTruthy()
    const v = m.bots.botView(m.bots.getBot(bot.id))
    if (!v.position) expect(v.cash).toBeCloseTo(txs[txs.length - 1].cash_after, 6)
    const notes = m.db.query('SELECT kind, strategy, text FROM notifications WHERE bot_id=? ORDER BY id').all(bot.id) as any[]
    const buyNote = notes.find((n) => n.kind === 'buy')
    expect(buyNote.text).toContain('Demo (demo)')
    expect(notes.some((n) => n.kind === 'sell')).toBe(true)
    const n = txs.length
    m.runner.processAll(cs[cs.length - 1].t + BAR + 5000)
    expect((m.db.query('SELECT COUNT(*) n FROM transactions WHERE bot_id=?').get(bot.id) as any).n).toBe(n)
    m.runner.upsertCandles('PEPEUSDT', cs)
    expect((m.db.query("SELECT COUNT(*) n FROM candles WHERE symbol='PEPEUSDT'").get() as any).n).toBeLessThanOrEqual(1000)
    m.bots.deleteBot(bot.id, 'now')
  } finally {
    off()
  }
})

test('data pulling: only assets an active bot listens to; a bot in a trade needs only its asset', () => {
  for (const b of m.bots.listBots()) m.bots.deleteBot(b.id, 'now')
  select(['AAAUSDT', 'BBBUSDT'])
  expect(m.bots.neededSymbols()).toEqual([])
  const a = m.bots.createBot({ name: 'a', capital: 500 })
  expect(m.bots.neededSymbols()).toEqual(['AAAUSDT', 'BBBUSDT'])
  const b = m.bots.createBot({ name: 'b', capital: 500, active: false })
  b.assets = ['BBBUSDT', 'CCCUSDT']; m.bots.saveBot(b) // an inactive bot never contributes
  expect(m.bots.neededSymbols()).toEqual(['AAAUSDT', 'BBBUSDT'])
  // bot a enters AAA: BBB is no longer pulled for it (nobody else listens to BBB)
  const { st, last } = m.bots.loadState(a.id)
  st.position = position('AAAUSDT')
  m.bots.saveState(a.id, st, last)
  expect(m.bots.neededSymbols()).toEqual(['AAAUSDT'])
  // another active bot that also listens to BBB brings it back
  const c = m.bots.createBot({ name: 'c', capital: 500 })
  c.assets = ['BBBUSDT']; m.bots.saveBot(c)
  expect(m.bots.neededSymbols()).toEqual(['AAAUSDT', 'BBBUSDT'])
  m.bots.deleteBot(c.id, 'now')
  // exit -> BBB pulled again
  st.position = null; m.bots.saveState(a.id, st, last)
  expect(m.bots.neededSymbols()).toEqual(['AAAUSDT', 'BBBUSDT'])
  // storage: candles of symbols no active bot references are purged, paused-but-referenced ones are kept
  for (const s of ['AAAUSDT', 'BBBUSDT', 'CCCUSDT']) m.runner.upsertCandles(s, candles(5, 99))
  m.bots.gcMarketData()
  const have = (m.db.query('SELECT DISTINCT symbol s FROM candles').all() as any[]).map((r) => r.s).sort()
  expect(have).toEqual(['AAAUSDT', 'BBBUSDT'])
  m.bots.deleteBot(a.id, 'now'); m.bots.deleteBot(b.id, 'now')
})

test('lifecycle: after_exit waits for the trade, delete removes every footprint', () => {
  select(['ETHUSDT', 'SOLUSDT'])
  const bot = m.bots.createBot({ name: 'w', capital: 500 })
  const { st, last } = m.bots.loadState(bot.id)
  st.position = position('ETHUSDT')
  m.bots.saveState(bot.id, st, last)
  expect(m.bots.deleteBot(bot.id, 'after_exit')).toBe('scheduled')
  expect(m.bots.getBot(bot.id)).not.toBeNull()
  m.bots.deactivate(bot.id, 'after_exit')
  expect(m.bots.getBot(bot.id).pending_action.length).toBe(2)
  st.position = null
  m.bots.saveState(bot.id, st, last)
  expect(m.bots.applyPending(bot.id)).toBe(true)
  for (const t of ['bots', 'bot_state', 'transactions', 'events'])
    expect((m.db.query(`SELECT COUNT(*) n FROM ${t} WHERE ${t === 'bots' ? 'id' : 'bot_id'}=?`).get(bot.id) as any).n).toBe(0)
})

test('daily summary: built after the last bar of the UTC day, resets the day accumulator', async () => {
  const { buildDailySummary } = await import('../src/summary')
  const { newBotState } = await import('../src/engine')
  select(['DDDUSDT'])
  const bot = m.bots.createBot({ name: 'd', capital: 100 })
  const cs = candles(30, 99)
  m.runner.upsertCandles('DDDUSDT', cs)
  const S = m.runner.loadSeries('DDDUSDT')
  const t = cs[29].t
  const st = newBotState(100)
  st.day.lines.push('08:00 BUY X'); st.day.blocked.cooldown = 2; st.day.signals.A = 3
  const rows = new Map([['DDDUSDT', m.feat.rowAt('DDDUSDT', S, 29)]])
  const { P } = await import('../src/params')
  const text = buildDailySummary(bot, st, rows, () => S, t, () => 1)
  expect(text).toContain('DAILY SUMMARY')
  expect(text).toContain('08:00 BUY X')
  expect(text).toContain('cooldown 2')
  expect(text).toContain('Universe filter')
  expect(text).toContain(`selected 1/${P.universe.maxDefault}`)
  expect(text).toContain('full asset list on the dashboard')
  expect(text).toContain('Market (24h)')
  expect(st.day.lines.length).toBe(0)
  m.bots.deleteBot(bot.id, 'now')
})

test('an unknown bot strategy: a flat bot scans but queues nothing', async () => {
  const { stepBot, newBotState } = await import('../src/engine')
  const { newFx } = await import('../src/types')
  const row = {
    symbol: 'XUSDT', t: END, open: 100, high: 105, low: 99, close: 104, volume: 500, ema200: 90, atr14: 2,
    volRatio: 1.3, persistenceEr: 0.2, relReturn: 0.1, atrPctPctl: 0.5, volumeUsdMedian: 1e9, dataOk: true,
  }
  const bot: any = { id: 'ns', name: 'none', assets: ['XUSDT'], initial_capital: 1000, cash: 1000, strategy: 'retired', status: 'active', pending_action: [] }
  const st = newBotState(1000)
  const fx = newFx()
  stepBot(bot, st, new Map([['XUSDT', row]]), END, fx, { now: Date.now(), fresh: true })
  expect(st.pending).toBeNull()
  expect(st.day.signals).toEqual({})
  expect(fx.notes.length).toBe(0)
})

test('blocked trades: cooldown is reported once with the registered strategy name', async () => {
  const { stepBot, newBotState } = await import('../src/engine')
  const { newFx } = await import('../src/types')
  const row = (o: any = {}) => ({
    symbol: 'XUSDT', t: END, open: 100, high: 105, low: 99, close: 104, volume: 500, ema200: 90, atr14: 2,
    volRatio: 1.3, persistenceEr: 0.2, relReturn: 0.1, atrPctPctl: 0.5, volumeUsdMedian: 1e9,
    dataOk: true, ...o,
  })
  const bot: any = { id: 'bb', name: 'blk', assets: ['XUSDT'], initial_capital: 1000, cash: 1000, strategy: 'demo', status: 'active', pending_action: [] }
  const off = m.strategies.registerStrategy(demoStrategy)
  try {
    const st = newBotState(1000); st.cooldown = 5
    let fx = newFx()
    stepBot(bot, st, new Map([['XUSDT', row()]]), END, fx, { now: Date.now(), fresh: true })
    expect(st.pending).toBeNull()
    expect(fx.notes.length).toBe(1)
    expect(fx.notes[0].text).toContain('TRADE BLOCKED')
    expect(fx.notes[0].text).toContain('Demo (demo)')
    expect(fx.notes[0].text).toContain('cooldown')
    // same alert is not repeated on the next bar (de-duplicated per 24h), but is still counted for the daily summary
    fx = newFx()
    stepBot(bot, st, new Map([['XUSDT', row({ t: END + BAR })]]), END + BAR, fx, { now: Date.now(), fresh: true })
    expect(fx.notes.length).toBe(0)
    expect(st.day.blocked.cooldown).toBe(2)
    // without the cooldown the signal queues an entry and names the strategy
    st.cooldown = 0; fx = newFx()
    stepBot(bot, st, new Map([['XUSDT', row()]]), END, fx, { now: Date.now(), fresh: true })
    expect(st.pending?.strategy).toBe('demo')
    expect(fx.notes.find((n: any) => n.kind === 'entry_queued')!.text).toContain('Demo (demo)')
  } finally {
    off()
  }
})

test('buy-stop entries: fill when the trigger is crossed and expire after the valid bars', async () => {
  const { stepBot, newBotState } = await import('../src/engine')
  const { newFx } = await import('../src/types')
  const bar = (offset: number, over: any = {}) => ({
    symbol: 'XUSDT', t: END + offset * BAR, open: 100, high: 101, low: 99, close: 100, volume: 1, ema200: 90,
    atr14: 1, volRatio: 2, persistenceEr: 0.8, relReturn: 0.1, atrPctPctl: 0.5, volumeUsdMedian: 1e9,
    dataOk: true, ...over,
  })
  const make = () => {
    let armed = true
    return {
      id: 'trigger', name: 'Trigger',
      evaluate: ({ row }: any) => {
        if (!row.dataOk || !armed) return null
        armed = false
        return { score: 1, entry: { trigger: row.high + 1, validBars: 2 } }
      },
    }
  }
  const bot: any = { id: 'bs', name: 'bs', assets: ['XUSDT'], initial_capital: 1000, cash: 1000, strategy: 'trigger', status: 'active', pending_action: [] }

  // The trigger (high + 1) is crossed on the second valid bar: fill at max(open, trigger).
  const offFill = m.strategies.registerStrategy(make())
  try {
    const st = newBotState(1000)
    stepBot(bot, st, new Map([['XUSDT', bar(0, { high: 105, close: 104 })]]), END, newFx(), { now: Date.now(), fresh: true })
    expect(st.pending).toMatchObject({ kind: 'entry', trigger: 106, expiresBar: barIndex(END) + 2 })
    stepBot(bot, st, new Map([['XUSDT', bar(1, { open: 104, high: 105.5, close: 105 })]]), END + BAR, newFx(), { now: Date.now(), fresh: true })
    expect(st.pending).not.toBeNull() // not reached yet
    stepBot(bot, st, new Map([['XUSDT', bar(2, { open: 104, high: 106.5, low: 105.5, close: 106 })]]), END + 2 * BAR, newFx(), { now: Date.now(), fresh: true })
    expect(st.pending).toBeNull()
    expect(st.position).not.toBeNull()
    expect(st.position!.entryFill).toBeGreaterThan(106)
    expect(st.position!.entryFill).toBeLessThan(106.5)
  } finally { offFill() }

  // A trigger never reached expires after the second valid bar (no entry).
  const offExpire = m.strategies.registerStrategy(make())
  try {
    const st = newBotState(1000)
    stepBot(bot, st, new Map([['XUSDT', bar(0, { high: 105, close: 104 })]]), END, newFx(), { now: Date.now(), fresh: true })
    stepBot(bot, st, new Map([['XUSDT', bar(1, { open: 104, high: 105.5, close: 105 })]]), END + BAR, newFx(), { now: Date.now(), fresh: true })
    stepBot(bot, st, new Map([['XUSDT', bar(2, { open: 104, high: 105.9, close: 105 })]]), END + 2 * BAR, newFx(), { now: Date.now(), fresh: true })
    expect(st.pending).not.toBeNull() // still the last valid bar
    const fx = newFx()
    stepBot(bot, st, new Map([['XUSDT', bar(3, { open: 104, high: 105.9, close: 105 })]]), END + 3 * BAR, fx, { now: Date.now(), fresh: true })
    expect(st.pending).toBeNull()
    expect(st.position).toBeNull()
    expect(fx.events.some((e: any) => e.kind === 'entry_rejected' && /expiry/.test(e.detail))).toBe(true)
  } finally { offExpire() }
})

test('market strategies pull BTCUSDT even when it is not in the selected universe', () => {
  for (const b of m.bots.listBots()) m.bots.deleteBot(b.id, 'now')
  select(['AAAUSDT'])
  const b = m.bots.createBot({ name: 'bb', capital: 500, strategy: 'bollinger-squeeze' })
  expect(b.assets).toEqual(['AAAUSDT'])
  expect(m.bots.neededSymbols()).toEqual(['AAAUSDT', 'BTCUSDT'])
  expect([...m.bots.referencedSymbols()].sort()).toEqual(['AAAUSDT', 'BTCUSDT'])
  // the Donchian default does not need the market context
  m.bots.updateBot(b.id, { strategy: 'donchian' }, 1000)
  expect(m.bots.neededSymbols()).toEqual(['AAAUSDT'])
  m.bots.deleteBot(b.id, 'now')
})

test('strategy selection: unknown ids are rejected on create and update', () => {
  select(['AAAUSDT'])
  expect(() => m.bots.createBot({ name: 'bad', capital: 100, strategy: 'nope' })).toThrow(/validation_failed/)
  const b = m.bots.createBot({ name: 'ok', capital: 100, strategy: 'bollinger-reclaim' })
  expect(b.strategy).toBe('bollinger-reclaim')
  expect(() => m.bots.updateBot(b.id, { strategy: 'nope' }, 1000)).toThrow(/validation_failed/)
  m.bots.deleteBot(b.id, 'now')
})

test('entry overwrites the take-profit with the exact 3 ATR percentage', async () => {
  const { stepBot, newBotState } = await import('../src/engine')
  const { newFx } = await import('../src/types')
  select(['BTCUSDT'])
  const off = m.strategies.registerStrategy({ id: 'tpentry', name: 'TP entry', evaluate: () => ({ score: 1 }) })
  try {
    const bot: any = { id: 'tpentry', name: 'tp-entry', assets: ['BTCUSDT'], initial_capital: 1000, cash: 1000, strategy: 'tpentry', tp_pct: 99, status: 'active', pending_action: [] }
    const st = newBotState(1000)
    st.pending = { kind: 'entry', symbol: 'BTCUSDT', strategy: 'tpentry', queuedBar: barIndex(END), atr: 2, stopAtr: 1, slip: 0.0005 }
    const r = {
      symbol: 'BTCUSDT', t: END, open: 100, high: 100.1, low: 99.9, close: 100, volume: 1, ema200: 90,
      atr14: 2, volRatio: 2, persistenceEr: 0.8, relReturn: 0.1, atrPctPctl: 0.5, volumeUsdMedian: 1e9, dataOk: true,
    }
    stepBot(bot, st, new Map([['BTCUSDT', r]]), END, newFx(), { now: Date.now(), fresh: true })
    expect(st.position).not.toBeNull()
    expect(bot.tp_pct).not.toBe(99)
    expect(m.engine.takeProfitPrice(bot, st.position!)).toBeCloseTo(st.position!.entryFill + 3 * 2, 8)
  } finally { off() }
})

test('risk settings: configurable stop and take-profit ATR multiples drive new entries', () => {
  select(['BTCUSDT'])
  const { P } = m.params
  const saved = { stop: P.risk.stopAtr, hard: P.risk.hardStopAtr, tp: P.risk.tpAtr }
  try {
    P.risk.stopAtr = 2
    P.risk.hardStopAtr = 2
    P.risk.tpAtr = 4
    const bot = m.bots.createBot({ name: 'cfg', capital: 100 })
    const pend: any = { kind: 'entry', symbol: 'BTCUSDT', strategy: 'A', queuedBar: 1, atr: 1, stopAtr: 2, slip: 0.0005 }
    const z = m.engine.sizeEntry(bot, pend, 100)
    expect(z.ok).toBe(true)
    if (!z.ok) return
    expect(z.stop).toBeCloseTo(98, 10)
    expect(z.hard).toBeCloseTo(98, 10)
    const pct = m.engine.entryTakeProfitPct(100, 1, 100, 1, 0.0005)
    const pos: any = { notional: 100, qty: 1, entryFill: 100, slip: 0.0005 }
    expect(m.engine.takeProfitPrice({ tp_pct: pct } as any, pos)).toBeCloseTo(104, 10)
  } finally {
    P.risk.stopAtr = saved.stop
    P.risk.hardStopAtr = saved.hard
    P.risk.tpAtr = saved.tp
  }
})

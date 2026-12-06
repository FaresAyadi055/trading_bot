// Weekly realized-PnL guard: UTC week boundary, PnL query, loss -> deactivate-all, idempotency.
import { test, expect, beforeAll, beforeEach } from 'bun:test'
process.env.DB_PATH = ':memory:'
process.env.MODE = 'test'
process.env.NO_WORKER = '1'
process.env.ACCESS_TOKEN = 'test-token'

// Monday 2026-12-07 00:00 UTC. The most recently completed week is 2026-11-30 -> 2026-12-07.
const MON = Date.UTC(2026, 11, 7, 0, 0)
const NOW = MON + 2 * 3600_000
const WEEK = 7 * 86_400_000

let m: any
beforeAll(async () => {
  m = {
    db: (await import('../src/db')).db,
    bots: await import('../src/bots'),
    weekly: await import('../src/weekly'),
    time: await import('../src/time'),
    M: await import('../src/messages'),
  }
})
beforeEach(() => {
  m.db.query('DELETE FROM notifications').run()
  m.db.query('DELETE FROM bots').run() // cascades bot_state / transactions / events
  for (const k of ['weekly_checked_week', 'last_processed_at']) m.db.query('DELETE FROM meta WHERE key=?').run(k)
})

const newBot = (name: string) => m.bots.createBot({ name, capital: 100 })
const position = (symbol: string) => ({
  symbol, strategy: 'A', entryTs: 1, entryFill: 100, qty: 1, notional: 100, initialStop: 97, stop: 97, hardStop: 96,
  restingStop: 96, highestClose: 100, highestHigh: 100, ratcheted: false, barsHeld: 1, riskUsdt: 3, maxUnrealizedR: 0, slip: 0.001,
})
const addTx = (botId: string, barTime: number, action: string, pnl: number | null) =>
  m.db.query(`INSERT INTO transactions(bot_id,ts,bar_time,symbol,action,strategy,price,qty,notional,fee,pnl,pnl_pct,r_multiple,exit_reason,cash_after)
              VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(botId, barTime, barTime, 'BTCUSDT', action, action === 'SELL' ? 'A' : null, 100, 1, 100, 0.1, pnl, 0, 0, action === 'SELL' ? 'STOP' : null, 100)
const weeklyNotes = () => (m.db.query("SELECT COUNT(*) n FROM notifications WHERE kind='weekly'").get() as { n: number }).n

test('weekStart: UTC Monday 00:00 boundaries', () => {
  expect(new Date(MON).getUTCDay()).toBe(1) // Monday
  expect(m.time.weekStart(MON)).toBe(MON)
  expect(m.time.weekStart(MON + WEEK - 1)).toBe(MON) // Sunday 23:59:59.999
  expect(m.time.weekStart(MON - 1)).toBe(MON - WEEK) // Sunday 23:59:59.999 of the prior week
  expect(m.time.weekStart(MON + WEEK)).toBe(MON + WEEK)
  expect(m.time.weekStart(MON - 3600_000)).toBe(MON - WEEK) // Sunday 23:00 bar
})

test('realizedWeekPnL: only SELL rows inside the window, net and summed', () => {
  const b = newBot('pnl')
  const start = MON - WEEK
  addTx(b.id, start + 3600_000, 'SELL', -10)
  addTx(b.id, start + 5 * 86_400_000, 'SELL', -5)
  addTx(b.id, MON - 1, 'SELL', 2)
  addTx(b.id, start - 1, 'SELL', 100) // before the week
  addTx(b.id, MON, 'SELL', 100) // exactly at the boundary -> new week
  addTx(b.id, start + 3600_000, 'BUY', null)
  addTx(b.id, start + 3600_000, 'CAPITAL', null)
  expect(m.weekly.realizedWeekPnL(start, MON)).toEqual({ pnl: -13, trades: 3 })
})

test('losing week: flat bots stop now, in-trade bots stop after exit, one summary', () => {
  const flat = newBot('flat')
  const open = newBot('open')
  const queued = newBot('queued')
  const { st, last } = m.bots.loadState(open.id)
  st.position = position('BTCUSDT')
  m.bots.saveState(open.id, st, last)
  const q = m.bots.loadState(queued.id)
  q.st.pending = { kind: 'entry', symbol: 'BTCUSDT', strategy: 'A', queuedBar: 1 }
  m.bots.saveState(queued.id, q.st, q.last)
  addTx(flat.id, MON - 3600_000, 'SELL', -5)
  m.db.query("INSERT INTO meta(key,value) VALUES('last_processed_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(MON))

  const r = m.weekly.runWeeklyLossCheck(NOW)
  expect(r).toMatchObject({ start: MON - WEEK, end: MON, pnl: -5, trades: 1, triggered: true, deactivated: 2, afterExit: 1 })
  expect(m.bots.getBot(flat.id)!.status).toBe('inactive')
  expect(m.bots.getBot(queued.id)!.status).toBe('inactive')
  expect(m.bots.getBot(queued.id)!.pending_action).toEqual([]) // queued entry dropped
  expect(m.bots.loadState(queued.id).st.pending).toBeNull()
  const o = m.bots.getBot(open.id)!
  expect(o.status).toBe('active') // keeps managing its resting stop
  expect(o.pending_action.some((a: any) => a.type === 'deactivate')).toBe(true)
  expect(weeklyNotes()).toBe(1)
  expect(m.db.query("SELECT text FROM notifications WHERE kind='weekly'").get() as any).toMatchObject({ text: expect.stringContaining('WEEKLY LOSS') })
  expect(m.db.query("SELECT value FROM meta WHERE key='weekly_checked_week'").get() as any).toEqual({ value: String(MON) })
})

test('winning / break-even week: nobody is touched', () => {
  const b = newBot('win')
  addTx(b.id, MON - 3600_000, 'SELL', 3)
  m.db.query("INSERT INTO meta(key,value) VALUES('last_processed_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(MON))
  const r = m.weekly.runWeeklyLossCheck(NOW)
  expect(r.triggered).toBe(false)
  expect(m.bots.getBot(b.id)!.status).toBe('active')
  expect(weeklyNotes()).toBe(0)
  expect(m.db.query("SELECT value FROM meta WHERE key='weekly_checked_week'").get() as any).toEqual({ value: String(MON) })
})

test('idempotent: the same week is checked once', () => {
  const b = newBot('once')
  addTx(b.id, MON - 3600_000, 'SELL', -5)
  m.db.query("INSERT INTO meta(key,value) VALUES('last_processed_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(MON))
  expect(m.weekly.runWeeklyLossCheck(NOW).triggered).toBe(true)
  const again = m.weekly.runWeeklyLossCheck(NOW + 60_000)
  expect(again.skipped).toBe('already_checked')
  expect(weeklyNotes()).toBe(1)
})

test('waits until the week-end bar has been processed', () => {
  const b = newBot('wait')
  addTx(b.id, MON - 3600_000, 'SELL', -5)
  m.db.query("INSERT INTO meta(key,value) VALUES('last_processed_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(MON - 1))
  const r = m.weekly.runWeeklyLossCheck(NOW)
  expect(r.skipped).toBe('week_not_processed')
  expect(m.bots.getBot(b.id)!.status).toBe('active')
  expect(weeklyNotes()).toBe(0)
})

test('weekly summary message', () => {
  const text = m.M.msgWeeklyLoss(MON - WEEK, MON, -12.5, 2, 1, 3)
  expect(text).toContain('2026-11-30 → 2026-12-07')
  expect(text).toContain('-12.50 USDT')
  expect(text).toContain('1 now · 3 after the open position exits')
})

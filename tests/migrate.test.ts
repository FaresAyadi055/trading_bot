import { test, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { readFileSync } from 'node:fs'
import { ensureSchema } from '../src/schema'

// schema v1 exactly as shipped before the strategy rewrite
const V1 = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE candles (symbol TEXT NOT NULL, open_time INTEGER NOT NULL, open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL, volume REAL NOT NULL, PRIMARY KEY (symbol, open_time)) WITHOUT ROWID;
CREATE TABLE symbol_features (symbol TEXT PRIMARY KEY, bar_time INTEGER NOT NULL, features TEXT NOT NULL, updated_at INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE bots (id TEXT PRIMARY KEY, name TEXT NOT NULL, assets TEXT NOT NULL, initial_capital REAL NOT NULL, cash REAL NOT NULL, status TEXT NOT NULL CHECK (status IN ('active','inactive')), pending_action TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE bot_asset_state (bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, symbol TEXT NOT NULL, last_processed_bar INTEGER, state TEXT NOT NULL, PRIMARY KEY (bot_id, symbol)) WITHOUT ROWID;
CREATE TABLE transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, ts INTEGER NOT NULL, bar_time INTEGER, symbol TEXT, action TEXT NOT NULL CHECK (action IN ('BUY','SELL','CAPITAL')), strategy TEXT, price REAL, qty REAL, notional REAL, fee REAL, pnl REAL, pnl_pct REAL, r_multiple REAL, exit_reason TEXT, cash_after REAL NOT NULL, notified INTEGER NOT NULL DEFAULT 0);
CREATE INDEX idx_tx_bot ON transactions (bot_id, id);
CREATE INDEX idx_tx_unnotified ON transactions (id) WHERE notified = 0;
CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, ts INTEGER NOT NULL, kind TEXT NOT NULL, symbol TEXT, detail TEXT);
INSERT INTO meta VALUES ('schema_version','1');
`

test('v1 database is upgraded in place: open position kept, tables reshaped', () => {
  const db = new Database(':memory:')
  db.exec('PRAGMA foreign_keys = ON;'); db.exec(V1)
  db.query("INSERT INTO bots VALUES ('b1','old','[\"BTCUSDT\",\"ETHUSDT\"]',1000,700,'active',NULL,1,1)").run()
  const pos = { strategy: 'C', entryTime: 5, entryFill: 100, qty: 3, entryFee: 0.3, signalAtr: 2, initialStop: 96, stop: 99, restStop: 99, hardStop: 92, highestClose: 101, highestHigh: 103, lowestLow: 99, barsHeld: 4, initialRisk: 4, initialRiskCash: 12 }
  const base = { position: null, pendingOrder: null, peakEquity: 1000, drawdownPct: 0, paused: false, pauseUntilBar: 0, cooldownLeft: 0, consecutiveLosses: 0, rollingWindowR: [], recentTradeR: { A: [], C: [] }, degradation: { A: null, C: null }, tradeCounters: { trades: 2 }, rejectionCounters: {} }
  db.query("INSERT INTO bot_asset_state VALUES ('b1','BTCUSDT',900,?)").run(JSON.stringify({ ...base, position: pos, cooldownLeft: 3 }))
  db.query("INSERT INTO bot_asset_state VALUES ('b1','ETHUSDT',900,?)").run(JSON.stringify({ ...base, pendingOrder: { type: 'ENTRY', strategy: 'A', signalAtr: 1, queuedBar: 1 } }))
  db.query("INSERT INTO transactions(bot_id,ts,action,cash_after) VALUES ('b1',1,'BUY',700)").run()
  ensureSchema(db)
  expect((db.query("SELECT value FROM meta WHERE key='schema_version'").get() as any).value).toBe('18')
  expect((db.query("SELECT tp_pct, breakeven, strategy FROM bots WHERE id='b1'").get() as any)).toMatchObject({ tp_pct: null, breakeven: 0, strategy: 'donchian' })
  expect(db.query("SELECT 1 FROM pragma_table_info('bots') WHERE name='score_tolerance_pct'").get()).toBeNull()
  expect(db.query("SELECT 1 FROM pragma_table_info('bots') WHERE name='trail_mode'").get()).toBeNull()
  expect((db.query("SELECT value FROM meta WHERE key='universe_max_assets'").get() as any).value).toBe('60')
  const row = db.query("SELECT last_processed_bar l, state s FROM bot_state WHERE bot_id='b1'").get() as any
  const st = JSON.parse(row.s)
  expect(row.l).toBe(900)
  expect(st.position).toMatchObject({ symbol: 'BTCUSDT', strategy: 'A', qty: 3, riskUsdt: 12, ratcheted: true })
  expect(st.position.restingStop).toBe(92)
  expect(st.position.slip).toBe(0.001)
  expect(st.pending).toBeNull() // unfilled entries are dropped
  expect(st.cooldown).toBe(3)
  expect(st).not.toHaveProperty('regime')
  expect(st).not.toHaveProperty('frozenUntil')
  expect(st).not.toHaveProperty('rHistory')
  expect(db.query("SELECT 1 FROM sqlite_master WHERE name='bot_asset_state'").get()).toBeNull()
  expect(db.query("SELECT 1 FROM pragma_table_info('transactions') WHERE name='notified'").get()).toBeNull()
  expect((db.query('SELECT COUNT(*) n FROM transactions').get() as any).n).toBe(1)
  ensureSchema(db) // idempotent
  expect((db.query('SELECT COUNT(*) n FROM bot_state').get() as any).n).toBe(1)
})

test('v12 -> v18: trail_mode is added by the frozen v13 step and removed again by v14', () => {
  const db = new Database(':memory:')
  ensureSchema(db)
  db.query("INSERT INTO bots(id,name,assets,initial_capital,cash,status,created_at,updated_at) VALUES ('b1','n','[\"BTCUSDT\"]',1000,1000,'active',1,1)").run()
  db.query("UPDATE meta SET value='12' WHERE key='schema_version'").run()
  db.query("INSERT OR REPLACE INTO meta VALUES ('score_min_test','7')").run()
  ensureSchema(db)
  expect((db.query("SELECT value FROM meta WHERE key='schema_version'").get() as any).value).toBe('18')
  expect(db.query("SELECT 1 FROM pragma_table_info('bots') WHERE name='trail_mode'").get()).toBeNull()
  expect(db.query("SELECT 1 FROM meta WHERE key='score_min_test'").get()).toBeNull()
})

test('v13 -> v18: trail_mode and persisted dynamic trail state are dropped, stops are kept', () => {
  const db = new Database(':memory:')
  ensureSchema(db)
  db.exec("ALTER TABLE bots ADD COLUMN trail_mode TEXT NOT NULL DEFAULT 'classic'")
  db.query("INSERT INTO bots(id,name,assets,initial_capital,cash,trail_mode,status,created_at,updated_at) VALUES ('b1','n','[\"BTCUSDT\"]',1000,1000,'dynamic','active',1,1)").run()
  const st = {
    position: {
      symbol: 'BTCUSDT', strategy: 'A', entryFill: 100, qty: 1, initialStop: 98, stop: 99, hardStop: 98,
      restingStop: 99, trail: { entry: 100, atr: 1, b0: 2, s: 99 }, atrAtEntry: 1,
    },
  }
  db.query('INSERT INTO bot_state(bot_id,last_processed_bar,state) VALUES (?,?,?)').run('b1', 1, JSON.stringify(st))
  db.query("UPDATE meta SET value='13' WHERE key='schema_version'").run()
  ensureSchema(db)
  expect((db.query("SELECT value FROM meta WHERE key='schema_version'").get() as any).value).toBe('18')
  expect(db.query("SELECT 1 FROM pragma_table_info('bots') WHERE name='trail_mode'").get()).toBeNull()
  const out = JSON.parse((db.query("SELECT state s FROM bot_state WHERE bot_id='b1'").get() as any).s)
  expect(out.position).not.toHaveProperty('trail')
  expect(out.position).not.toHaveProperty('atrAtEntry')
  expect(out.position).toMatchObject({ initialStop: 98, stop: 99, hardStop: 98, restingStop: 99 })
  ensureSchema(db) // idempotent
})

test('fresh database starts at v18 and matches schema.sql', () => {
  const db = new Database(':memory:')
  ensureSchema(db)
  expect((db.query("SELECT value FROM meta WHERE key='schema_version'").get() as any).value).toBe('18')
  for (const t of ['bot_state', 'notifications', 'candles', 'symbol_features', 'bots', 'transactions', 'events', 'universe', 'paper_account', 'paper_orders', 'meta'])
    expect(db.query("SELECT 1 FROM sqlite_master WHERE name=?").get(t)).not.toBeNull()
  expect(db.query("SELECT 1 FROM pragma_table_info('bots') WHERE name='all_in'").get()).toBeNull()
  expect(db.query("SELECT 1 FROM pragma_table_info('bots') WHERE name='tp_pct'").get()).not.toBeNull()
  expect(db.query("SELECT 1 FROM pragma_table_info('bots') WHERE name='breakeven'").get()).not.toBeNull()
  expect(db.query("SELECT 1 FROM pragma_table_info('bots') WHERE name='no_cooldown'").get()).not.toBeNull()
  expect(db.query("SELECT 1 FROM pragma_table_info('bots') WHERE name='no_trailing'").get()).not.toBeNull()
  expect(db.query("SELECT 1 FROM pragma_table_info('bots') WHERE name='strategy'").get()).not.toBeNull()
  expect(db.query("SELECT 1 FROM pragma_table_info('bots') WHERE name='score_tolerance_pct'").get()).toBeNull()
  expect(db.query("SELECT 1 FROM pragma_table_info('bots') WHERE name='trail_mode'").get()).toBeNull()
  expect(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')).toContain('version 18')
})

test('v14 -> v18: an existing database gains no_trailing (default 0) and keeps bots/state', () => {
  const db = new Database(':memory:')
  ensureSchema(db)
  db.exec('ALTER TABLE bots DROP COLUMN no_trailing') // simulate the exact v14 shape
  db.query("INSERT INTO bots(id,name,assets,initial_capital,cash,status,created_at,updated_at) VALUES ('b1','n','[\"BTCUSDT\"]',1000,1000,'active',1,1)").run()
  const st = { position: { symbol: 'BTCUSDT', strategy: 'A', entryFill: 100, qty: 1, initialStop: 98, stop: 99, hardStop: 98, restingStop: 99 } }
  db.query('INSERT INTO bot_state(bot_id,last_processed_bar,state) VALUES (?,?,?)').run('b1', 1, JSON.stringify(st))
  db.query("UPDATE meta SET value='14' WHERE key='schema_version'").run()
  ensureSchema(db)
  expect((db.query("SELECT value FROM meta WHERE key='schema_version'").get() as any).value).toBe('18')
  expect((db.query('SELECT no_trailing FROM bots WHERE id=?').get('b1') as any).no_trailing).toBe(0)
  expect(JSON.parse((db.query('SELECT state s FROM bot_state WHERE bot_id=?').get('b1') as any).s)).toEqual(st)
  ensureSchema(db) // idempotent
})

test('v15 -> v18: score_tolerance_pct is added then removed; bots/state are kept', () => {
  const db = new Database(':memory:')
  ensureSchema(db)
  db.query("INSERT INTO bots(id,name,assets,initial_capital,cash,tp_pct,status,created_at,updated_at) VALUES ('b1','n','[\"BTCUSDT\"]',1000,1000,20,'active',1,1)").run()
  const st = { position: { symbol: 'BTCUSDT', strategy: 'A', entryFill: 100, qty: 1, initialStop: 98, stop: 99, hardStop: 98, restingStop: 99 } }
  db.query('INSERT INTO bot_state(bot_id,last_processed_bar,state) VALUES (?,?,?)').run('b1', 1, JSON.stringify(st))
  db.query("UPDATE meta SET value='15' WHERE key='schema_version'").run()
  ensureSchema(db)
  expect((db.query("SELECT value FROM meta WHERE key='schema_version'").get() as any).value).toBe('18')
  expect((db.query('SELECT tp_pct FROM bots WHERE id=?').get('b1') as any)).toMatchObject({ tp_pct: 20 })
  expect(db.query("SELECT 1 FROM pragma_table_info('bots') WHERE name='score_tolerance_pct'").get()).toBeNull()
  expect(JSON.parse((db.query('SELECT state s FROM bot_state WHERE bot_id=?').get('b1') as any).s)).toEqual(st)
  ensureSchema(db) // idempotent
})

test('v10 -> v11 (4h -> 1h): 4h market data dropped, bar indices x4, wall-clock timers preserved', () => {
  const db = new Database(':memory:')
  ensureSchema(db) // fresh v11 tables
  // rewind to a v10 database holding 4h data and 4h-indexed state
  db.query("UPDATE meta SET value='10' WHERE key='schema_version'").run()
  db.query("INSERT OR REPLACE INTO meta VALUES ('universe_slot','123')").run()
  db.query("INSERT OR REPLACE INTO meta VALUES ('universe_updated_bar','99')").run()
  db.query("INSERT INTO candles VALUES ('BTCUSDT',14400000,1,1,1,1,1)").run()
  db.query("INSERT INTO symbol_features VALUES ('BTCUSDT',14400000,'{}',1)").run()
  db.query("INSERT INTO bots(id,name,assets,initial_capital,cash,status,created_at,updated_at) VALUES ('b1','n','[\"BTCUSDT\"]',1000,900,'active',1,1)").run()
  const st = {
    position: { symbol: 'BTCUSDT', barsHeld: 7 }, pending: { kind: 'exit', symbol: 'BTCUSDT', strategy: 'A', queuedBar: 120_000 },
    peak: 1000, pauseUntil: 120_042, cooldown: 3, consecutiveLosses: 1, frozenUntil: { A: 120_100 }, rHistory: { A: [] },
    closedR: [{ bar: 119_990, r: -1 }, { bar: 120_000, r: 0.5 }], regime: { state: 1, pending: null, count: 0 }, counters: {},
    day: { startBar: 119_994, lines: [], signals: { A: 0 }, blocked: {}, trades: 0, pnl: 0 },
    blockNotified: { 'XUSDT:A:cooldown': 119_999 }, exitNow: { reason: 'STOP', bar: 120_001, t: 5 },
  }
  db.query('INSERT INTO bot_state(bot_id,last_processed_bar,state) VALUES (?,?,?)').run('b1', 1_700_000_000_000, JSON.stringify(st))
  ensureSchema(db)
  expect((db.query("SELECT value FROM meta WHERE key='schema_version'").get() as any).value).toBe('18')
  expect((db.query('SELECT COUNT(*) n FROM candles').get() as any).n).toBe(0)
  expect((db.query('SELECT COUNT(*) n FROM symbol_features').get() as any).n).toBe(0)
  expect(db.query("SELECT 1 FROM meta WHERE key='universe_slot'").get()).toBeNull() // forces a rescan from 1h bars
  expect((db.query("SELECT value FROM meta WHERE key='universe_updated_bar'").get() as any).value).toBe('399')
  const row = db.query("SELECT last_processed_bar l, state s FROM bot_state WHERE bot_id='b1'").get() as any
  const out = JSON.parse(row.s)
  expect(row.l).toBe(1_700_000_000_000) // open_time in ms is unchanged
  expect(out.pauseUntil).toBe(480_168)
  expect(out).not.toHaveProperty('frozenUntil')
  expect(out).not.toHaveProperty('rHistory')
  expect(out).not.toHaveProperty('regime')
  expect(out.pending.queuedBar).toBe(480_000)
  expect(out.closedR.map((x: any) => x.bar)).toEqual([479_960, 480_000])
  expect(out.day.startBar).toBe(479_976)
  expect(out.blockNotified['XUSDT:A:cooldown']).toBe(479_996)
  expect(out.exitNow.bar).toBe(480_004)
  // relative counters are counts of bars and are left alone
  expect(out.cooldown).toBe(3)
  expect(out.position.barsHeld).toBe(7)
  ensureSchema(db) // idempotent: a second boot must not multiply again
  expect(JSON.parse((db.query("SELECT state s FROM bot_state WHERE bot_id='b1'").get() as any).s).pauseUntil).toBe(480_168)
})

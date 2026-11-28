// Schema migrations. v1 -> v2 converts the per-asset decision-tree state into the single per-bot state of the
// Donchian + VCEB strategy. Open positions survive; unfilled entry orders are dropped (no money at risk).
import type { Database } from 'bun:sqlite'
import { newBotState, newDay } from './engine'
import { barIndex } from './time'
import type { BotState, Position } from './types'

export const SCHEMA_VERSION = 10

export function migrate(db: Database, from: number): void {
  if (from < 2) v1ToV2(db)
  if (from < 3) v2ToV3(db)
  if (from < 4) v3ToV4(db)
  if (from < 5) v4ToV5(db)
  if (from < 6) v5ToV6(db)
  if (from < 7) v6ToV7(db)
  if (from < 8) v7ToV8(db)
  if (from < 9) v8ToV9(db)
  if (from < 10) v9ToV10(db)
  db.query("INSERT INTO meta(key,value) VALUES('schema_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(SCHEMA_VERSION))
}

function v1ToV2(db: Database) {
  db.transaction(() => {
    const hasOld = !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bot_asset_state'").get()
    if (hasOld) {
      const bots = db.query('SELECT id, cash FROM bots').all() as { id: string; cash: number }[]
      const ins = db.query('INSERT OR IGNORE INTO bot_state(bot_id,last_processed_bar,state) VALUES(?,?,?)')
      for (const b of bots) {
        const rows = db.query('SELECT symbol,last_processed_bar,state FROM bot_asset_state WHERE bot_id=?').all(b.id) as { symbol: string; last_processed_bar: number | null; state: string }[]
        let last: number | null = null
        const st: BotState = newBotState(b.cash)
        for (const r of rows) {
          const o = JSON.parse(r.state)
          if (r.last_processed_bar != null) last = Math.max(last ?? 0, r.last_processed_bar)
          st.cooldown = Math.max(st.cooldown, o.cooldownLeft ?? 0)
          st.consecutiveLosses = Math.max(st.consecutiveLosses, o.consecutiveLosses ?? 0)
          // Only Donchian (A) survives the rewrite; VCEB (C) history is discarded.
          const k = 'A' as const
          if (o.degradation?.[k] != null) st.frozenUntil[k] = Math.max(st.frozenUntil[k], o.degradation[k])
          st.rHistory[k].push(...(o.recentTradeR?.[k] ?? []))
          st.rHistory[k] = st.rHistory[k].slice(-12)
          st.closedR.push(...(o.rollingWindowR ?? []))
          for (const [k, v] of Object.entries(o.tradeCounters ?? {})) st.counters[k] = (st.counters[k] ?? 0) + (v as number)
          const p = o.position
          if (p) {
            const pos: Position = {
              symbol: r.symbol, strategy: 'A', entryTs: p.entryTime, entryFill: p.entryFill, qty: p.qty,
              notional: p.qty * p.entryFill + (p.entryFee ?? 0), initialStop: p.initialStop, stop: p.stop, hardStop: p.hardStop,
              restingStop: p.hardStop ?? p.stop, stopOrderId: null, highestClose: p.highestClose, highestHigh: p.highestHigh,
              ratcheted: p.stop > p.initialStop, barsHeld: p.barsHeld, riskUsdt: p.initialRiskCash,
              maxUnrealizedR: 0, slip: 0.001,
            }
            st.position = pos
            st.peak = Math.max(st.peak, b.cash + pos.notional)
          }
          if (o.pendingOrder?.type === 'EXIT' && p) st.pending = { kind: 'exit', symbol: r.symbol, strategy: 'A', queuedBar: o.pendingOrder.queuedBar ?? 0 }
          // a pending ENTRY was never filled: dropped on purpose
        }
        st.day = newDay(last != null ? barIndex(last) : 0)
        ins.run(b.id, last, JSON.stringify(st))
      }
      db.exec('DROP TABLE bot_asset_state')
    }
    db.exec('DROP INDEX IF EXISTS idx_tx_unnotified')
    const col = (db.query("SELECT 1 FROM pragma_table_info('transactions') WHERE name='notified'").get())
    if (col) db.exec('ALTER TABLE transactions DROP COLUMN notified')
    // candles/features computed under the old definitions (sample std, old ER) must not be reused
    db.exec('DELETE FROM symbol_features')
  })()
}

/** v3 (live version): real fills carry the exchange order reference. */
function v2ToV3(db: Database) {
  const has = db.query("SELECT 1 FROM pragma_table_info('transactions') WHERE name='order_ref'").get()
  if (!has) db.exec('ALTER TABLE transactions ADD COLUMN order_ref TEXT')
}

/**
 * v4 (Donchian-only + dynamic universe): manual asset editing is gone. Drop scheduled `edit_assets`
 * actions and make sure every stored position has the new resting-stop fields.
 */
function v3ToV4(db: Database) {
  db.transaction(() => {
    const bots = db.query('SELECT id, pending_action FROM bots WHERE pending_action IS NOT NULL').all() as { id: string; pending_action: string }[]
    for (const b of bots) {
      try {
        const list = (JSON.parse(b.pending_action) as { type: string }[]).filter((a) => a.type !== 'edit_assets')
        db.query('UPDATE bots SET pending_action=? WHERE id=?').run(list.length ? JSON.stringify(list) : null, b.id)
      } catch { /* malformed: leave it to the operator */ }
    }
    const states = db.query('SELECT bot_id, state FROM bot_state').all() as { bot_id: string; state: string }[]
    for (const s of states) {
      try {
        const st = JSON.parse(s.state)
        if (st.position) {
          const p = st.position
          p.slip ??= 0.001
          p.restingStop ??= p.hardStop ?? p.stop
          p.maxUnrealizedR ??= 0
          p.stopOrderId ??= null
        }
        st.frozenUntil = { A: st.frozenUntil?.A ?? 0 }
        st.rHistory = { A: st.rHistory?.A ?? [] }
        if (st.day?.signals) st.day.signals = { A: st.day.signals.A ?? 0 }
        db.query('UPDATE bot_state SET state=? WHERE bot_id=?').run(JSON.stringify(st), s.bot_id)
      } catch { /* malformed: leave it to the operator */ }
    }
    // Historical default: v9ToV10 upgrades this to 60. Kept as-is so the v4 migration stays frozen.
    db.query("INSERT OR IGNORE INTO meta(key,value) VALUES('universe_max_assets','50')").run()
  })()
}

/**
 * v5 (paper trading): the paper tables are created by schema.sql itself. Existing live databases are untouched:
 * the paper account is only ever seeded/read when MODE=test opens its own copy under `data-test/`.
 */
function v4ToV5(_db: Database) {}

/** v6 (all-in override): a create-time flag per bot; existing bots keep the default risk-based sizing. */
function v5ToV6(db: Database) {
  const has = db.query("SELECT 1 FROM pragma_table_info('bots') WHERE name='all_in'").get()
  if (!has) db.exec('ALTER TABLE bots ADD COLUMN all_in INTEGER NOT NULL DEFAULT 0')
}

/** v7 (all-in take-profit): optional PnL target, stored as a percentage of the entry capital. */
function v6ToV7(db: Database) {
  const has = db.query("SELECT 1 FROM pragma_table_info('bots') WHERE name='tp_pct'").get()
  if (!has) db.exec('ALTER TABLE bots ADD COLUMN tp_pct REAL')
}

/** v8 (optional stop-to-breakeven): per-bot flag; existing bots keep the old trail-only behaviour. */
function v7ToV8(db: Database) {
  const has = db.query("SELECT 1 FROM pragma_table_info('bots') WHERE name='breakeven'").get()
  if (!has) db.exec('ALTER TABLE bots ADD COLUMN breakeven INTEGER NOT NULL DEFAULT 0')
}

/** v9 (all-in only): every bot commits its whole cash allocation; the per-bot override flag is gone. */
function v8ToV9(db: Database) {
  const has = db.query("SELECT 1 FROM pragma_table_info('bots') WHERE name='all_in'").get()
  if (has) db.exec('ALTER TABLE bots DROP COLUMN all_in')
}

/**
 * v10 (universe filter v2): the liquidity layer now also requires a 30-day median daily volume, the schedule is
 * two slots a day, and the default cap is 60. A stored 50 is the pre-v10 migration default (never an operator
 * choice), so it is upgraded in place; any other stored value is left alone.
 */
function v9ToV10(db: Database) {
  db.transaction(() => {
    const row = db.query("SELECT value FROM meta WHERE key='universe_max_assets'").get() as { value: string } | null
    if (row && Number(row.value) === 50) db.query("UPDATE meta SET value='60' WHERE key='universe_max_assets'").run()
    db.query("INSERT OR IGNORE INTO meta(key,value) VALUES('universe_max_assets','60')").run()
  })()
}

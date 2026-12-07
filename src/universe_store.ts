// Persistence for the dynamic universe: the selected list + every evaluated candidate's data.
// The max size is configurable through the API and stored in meta (`universe_max_assets`).
import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { config } from './config'
import { db, tx, getMeta, setMeta } from './db'
import { P } from './params'
import { liquidityOk, nextUniverseSlot, type UniverseRow } from './universe'

const clampMax = (n: number) => Math.max(1, Math.min(500, Math.floor(n)))

export function getUniverseMax(): number {
  const v = Number(getMeta('universe_max_assets') ?? P.universe.maxDefault)
  return clampMax(Number.isFinite(v) && v > 0 ? v : P.universe.maxDefault)
}
export function setUniverseMax(n: number): number {
  const v = clampMax(n)
  setMeta('universe_max_assets', String(v))
  return v
}

interface RawRow { symbol: string; selected: number; rank: number | null; metrics: string; reason: string; updated_at: number; added_at: number | null }
const parse = (r: RawRow): UniverseRow => ({ ...JSON.parse(r.metrics), symbol: r.symbol, rank: r.rank, selected: r.selected === 1, reason: r.reason, updatedAt: r.updated_at })

export function universeRows(onlySelected = false): UniverseRow[] {
  const rows = db.query(`SELECT symbol, selected, rank, metrics, reason, updated_at, added_at FROM universe${onlySelected ? ' WHERE selected=1' : ''} ORDER BY COALESCE(rank, 1000000), symbol`).all() as RawRow[]
  return rows.map(parse)
}
export const selectedUniverse = (): string[] => universeRows(true).map((r) => r.symbol)

/** Replace the whole universe snapshot. `added_at` is preserved for members that stay selected. */
export function saveUniverse(rows: UniverseRow[], selected: string[]) {
  const chosen = new Set(selected)
  const now = Date.now()
  const prev = new Map((db.query('SELECT symbol, added_at FROM universe').all() as { symbol: string; added_at: number | null }[]).map((r) => [r.symbol, r.added_at]))
  tx(() => {
    db.query('DELETE FROM universe').run()
    const ins = db.query('INSERT INTO universe(symbol,selected,rank,metrics,reason,updated_at,added_at) VALUES(?,?,?,?,?,?,?)')
    for (const r of rows) {
      const sel = chosen.has(r.symbol)
      const added = sel ? (prev.get(r.symbol) ?? now) : null
      const { symbol, rank, selected: _s, reason, updatedAt, ...metrics } = r
      ins.run(symbol, sel ? 1 : 0, rank, JSON.stringify(metrics), reason, updatedAt ?? now, added)
    }
    setMeta('universe_updated_at', String(now))
  })
}

export const universeUpdatedAt = (): number | null => Number(getMeta('universe_updated_at') ?? 0) || null
export const universeUpdatedBar = (): number | null => (getMeta('universe_updated_bar') == null ? null : Number(getMeta('universe_updated_bar')))
export function markUniverseBar(bar: number) { setMeta('universe_updated_bar', String(bar)) }

/** Funnel counts of the last scan, for the status endpoint / daily Telegram summary. */
export interface UniverseFunnel {
  total: number
  eligible: number
  volumeOk: number
  historyOk: number
  selected: number
  maxAssets: number
  updatedAt: number | null
}
export function universeFunnel(): UniverseFunnel {
  const rows = universeRows()
  const count = (key: string) => Number(getMeta(key) ?? 0) || 0
  // Keep the funnel sequential: layer 3 is measured only on the candidates that survived layer 2.
  const liquid = rows.filter(liquidityOk)
  return {
    total: count('universe_total_symbols'),
    eligible: count('universe_eligible_symbols'),
    volumeOk: liquid.length,
    historyOk: liquid.filter((r) => r.historyOk).length,
    selected: rows.filter((r) => r.selected).length,
    maxAssets: getUniverseMax(),
    updatedAt: universeUpdatedAt() ?? (rows.length ? Math.max(...rows.map((r) => r.updatedAt)) : null),
  }
}

/** Drop one symbol from the selected list (delisting / not trading). Never touches the stored candles. */
export function deselectSymbol(symbol: string, reason: string) {
  db.query('UPDATE universe SET selected=0, reason=?, updated_at=? WHERE symbol=?').run(reason, Date.now(), symbol)
}

export function universeStatus() {
  const all = universeRows()
  const sel = all.filter((r) => r.selected)
  return {
    maxAssets: getUniverseMax(),
    updatedAt: universeUpdatedAt(),
    updatedBar: universeUpdatedBar(),
    nextUpdateAt: nextUniverseSlot(Date.now()),
    selected: sel.map((r) => r.symbol),
    candidates: all.length,
    rows: all,
    shared: universeIsShared() ? { from: 'live', at: Number(getMeta('universe_shared_at') ?? 0) || null } : null,
  }
}

// ---- universe shared from the live database (MODE=dual) ----------------------------------------------------------
// The scan fetches klines for every Binance symbol, so only the live engine runs it. The paper engine copies the
// finished snapshot out of the live database instead of fetching it a second time. The databases stay separate:
// the live file is only ever opened read-only, and only the universe rows plus a few scan meta keys are copied.

/** Meta keys describing the snapshot; they are copied together with the rows so both sides show the same scan. */
const SHARED_META = ['universe_updated_at', 'universe_updated_bar', 'universe_slot', 'universe_total_symbols', 'universe_eligible_symbols', 'universe_max_assets'] as const

/** True when this engine takes its universe from the live database instead of scanning. */
export const universeIsShared = (): boolean => config.universeSource !== ''

export type ShareResult = { synced: true; selected: number; candidates: number } | { synced: false; reason: 'unchanged' | 'no_source' | 'source_empty' | 'error'; message?: string }

/**
 * Copy the live universe snapshot into this (paper) database. No-op while the live snapshot is the one already
 * copied (`force` copies anyway). Never throws: a locked or missing live database simply leaves the current universe.
 */
export function shareUniverseFromLive(force = false, source = config.universeSource): ShareResult {
  if (!source) return { synced: false, reason: 'no_source' }
  if (config.dbPath !== ':memory:' && resolve(source) === resolve(config.dbPath)) throw new Error('UNIVERSE_SHARE_FROM must not point at this instance\'s own database.')
  if (!existsSync(source)) return { synced: false, reason: 'no_source', message: `live database ${source} does not exist yet` }
  let src: Database | null = null
  try {
    src = new Database(source, { readonly: true })
    src.exec('PRAGMA busy_timeout = 3000')
    const meta = new Map((src.query(`SELECT key, value FROM meta WHERE key IN (${SHARED_META.map(() => '?').join(',')})`).all(...SHARED_META) as { key: string; value: string }[]).map((r) => [r.key, r.value]))
    const stamp = meta.get('universe_updated_at') ?? ''
    if (!force && stamp && stamp === getMeta('universe_shared_stamp')) return { synced: false, reason: 'unchanged' }
    const rows = src.query('SELECT symbol, selected, rank, metrics, reason, updated_at, added_at FROM universe').all() as RawRow[]
    if (!rows.length) return { synced: false, reason: 'source_empty' }
    tx(() => {
      db.query('DELETE FROM universe').run()
      const ins = db.query('INSERT INTO universe(symbol,selected,rank,metrics,reason,updated_at,added_at) VALUES(?,?,?,?,?,?,?)')
      for (const r of rows) ins.run(r.symbol, r.selected, r.rank, r.metrics, r.reason, r.updated_at, r.added_at)
      for (const k of SHARED_META) { const v = meta.get(k); if (v != null) setMeta(k, v) }
      setMeta('universe_shared_stamp', stamp)
      setMeta('universe_shared_at', String(Date.now()))
      setMeta('universe_progress', 'done')
      db.query('DELETE FROM meta WHERE key=?').run('universe_error')
    })
    return { synced: true, selected: rows.filter((r) => r.selected === 1).length, candidates: rows.length }
  } catch (e) {
    // A running live app can hold a lock for a moment; the next tick retries.
    return { synced: false, reason: 'error', message: e instanceof Error ? e.message : String(e) }
  } finally { src?.close() }
}

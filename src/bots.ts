import { randomBytes } from 'node:crypto'
import { barIndex, lastClosedBar } from './time'
import { db, tx } from './db'
import { config } from './config'
import { closePosition, newBotState, newDay, takeProfitPrice } from './engine'
import * as M from './messages'
import { STATE_NAME, STRATEGY_NAME, P } from './params'
import { effectiveMinScore } from './strategy'
import { rt } from './runtime'
import { assertAllocatable, assertBacked, recentFree } from './capital'
import { selectedUniverse } from './universe_store'
import type { BotRow, BotState, EvRow, Fx, PendingAction } from './types'
import { newFx } from './types'
import { HttpError, type CreateInput, type UpdateInput, type When } from './validate'

export { HttpError }

// ---------- persistence helpers ----------
/** Fill fields added after v3 so an old bot_state row can be read safely. */
function normalizeState(raw: any): BotState {
  const st = raw as BotState
  st.frozenUntil = { A: st.frozenUntil?.A ?? 0 }
  st.rHistory = { A: st.rHistory?.A ?? [] }
  if (st.day?.signals) st.day.signals = { A: st.day.signals.A ?? 0 }
  if (st.pending && st.pending.strategy !== 'A') st.pending = null
  if (st.position) {
    const p = st.position
    p.slip ??= P.slip.mid
    p.restingStop ??= p.hardStop ?? p.stop
    p.maxUnrealizedR ??= 0
    p.stopOrderId ??= null
    p.ratcheted ??= false
    if (p.trail) {
      p.trail.closes = Array.isArray(p.trail.closes) ? p.trail.closes.filter((x) => Number.isFinite(x) && x > 0) : []
      p.trail.lastBarTs ??= null
      p.atrAtEntry ??= p.trail.atr
    }
  }
  return st
}
const parseBot = (r: any): BotRow => ({
  ...r,
  assets: JSON.parse(r.assets),
  tp_pct: r.tp_pct == null || !(Number(r.tp_pct) > 0) ? null : Number(r.tp_pct),
  breakeven: !!r.breakeven,
  no_cooldown: !!r.no_cooldown,
  trail_mode: r.trail_mode === 'dynamic' ? 'dynamic' : 'classic',
  pending_action: (r.pending_action ? JSON.parse(r.pending_action) : []).filter((a: PendingAction) => a.type !== ('edit_assets' as any)),
})
export const getBot = (id: string): BotRow | null => {
  const r = db.query('SELECT * FROM bots WHERE id=?').get(id)
  return r ? parseBot(r) : null
}
export const listBots = (): BotRow[] => db.query('SELECT * FROM bots ORDER BY created_at').all().map(parseBot)

export function saveBot(b: BotRow) {
  b.updated_at = Date.now()
  db.query('UPDATE bots SET name=?, assets=?, initial_capital=?, cash=?, tp_pct=?, breakeven=?, no_cooldown=?, trail_mode=?, status=?, pending_action=?, updated_at=? WHERE id=?')
    .run(b.name, JSON.stringify(b.assets), b.initial_capital, b.cash, b.tp_pct ?? null, b.breakeven ? 1 : 0, b.no_cooldown ? 1 : 0, b.trail_mode, b.status, b.pending_action.length ? JSON.stringify(b.pending_action) : null, b.updated_at, b.id)
}
export interface Loaded { st: BotState; last: number | null }
export function loadState(botId: string): Loaded {
  const r = db.query('SELECT last_processed_bar, state FROM bot_state WHERE bot_id=?').get(botId) as { last_processed_bar: number | null; state: string } | null
  if (!r) return { st: newBotState(getBot(botId)?.cash ?? 0), last: null }
  return { st: normalizeState(JSON.parse(r.state)), last: r.last_processed_bar }
}
export function saveState(botId: string, st: BotState, last: number | null) {
  db.query(`INSERT INTO bot_state(bot_id,last_processed_bar,state) VALUES(?,?,?)
            ON CONFLICT(bot_id) DO UPDATE SET last_processed_bar=excluded.last_processed_bar, state=excluded.state`)
    .run(botId, last, JSON.stringify(st))
}
export const telegramOn = () => !!(config.telegramToken && config.telegramChatId)

/** Persist a bar's side effects: transactions, capped events and (only when Telegram is configured) outbox messages. */
export function writeFx(botId: string, fx: Fx) {
  const ins = db.query(`INSERT INTO transactions(bot_id,ts,bar_time,symbol,action,strategy,price,qty,notional,fee,pnl,pnl_pct,r_multiple,exit_reason,cash_after,order_ref)
                        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  for (const x of fx.tx) ins.run(botId, x.ts, x.bar_time, x.symbol, x.action, x.strategy, x.price, x.qty, x.notional, x.fee, x.pnl, x.pnl_pct, x.r_multiple, x.exit_reason, x.cash_after, x.order_ref ?? null)
  const ev = db.query('INSERT INTO events(bot_id,ts,kind,symbol,detail) VALUES(?,?,?,?,?)')
  for (const e of fx.events) ev.run(botId, e.ts, e.kind, e.symbol, e.detail)
  if (fx.events.length) db.query('DELETE FROM events WHERE bot_id=? AND id <= (SELECT id FROM events WHERE bot_id=? ORDER BY id DESC LIMIT 1 OFFSET 200)').run(botId, botId)
  if (fx.notes.length && telegramOn()) {
    const n = db.query('INSERT INTO notifications(ts,bot_id,kind,strategy,text) VALUES(?,?,?,?,?)')
    const now = Date.now()
    for (const x of fx.notes) n.run(now, botId, x.kind, x.strategy ?? null, x.text)
  }
}
const lastClose = (symbol: string): number | null =>
  (db.query('SELECT close FROM candles WHERE symbol=? ORDER BY open_time DESC LIMIT 1').get(symbol) as { close: number } | null)?.close ?? null

/** The symbol the bot is locked to (open position or pending order), if any. */
export const lockedSymbol = (st: BotState): string | null => st.position?.symbol ?? st.pending?.symbol ?? null
/** Symbols the bot reads on its next bar: only the held one while it is in a trade, its whole universe when flat. */
export const trackSet = (bot: BotRow, st: BotState): string[] => { const l = lockedSymbol(st); return l ? [l] : bot.assets }

/**
 * Symbols the worker must pull from Binance. An asset is pulled only if at least one ACTIVE bot listens to it,
 * and a bot that is in a trade (or has an order pending) contributes only the asset it is trading.
 */
export function neededSymbols(): string[] {
  const out = new Set<string>()
  for (const b of listBots()) if (b.status === 'active') for (const s of trackSet(b, loadState(b.id).st)) out.add(s)
  return [...out].sort()
}
/** Symbols a dynamic bot needs on the 1s feed: its open position, or its pending entry (to warm the window). */
export function feedWants(): { symbol: string; lastBarTs: number | null }[] {
  const out = new Map<string, number | null>()
  for (const b of listBots()) {
    if (b.trail_mode !== 'dynamic') continue
    const { st } = loadState(b.id)
    if (st.position) {
      const prev = out.get(st.position.symbol)
      const ts = st.position.trail?.lastBarTs ?? null
      // Two bots on the same symbol share one feed: resume from the older trailing bar so neither skips a second.
      out.set(st.position.symbol, prev == null ? ts : ts == null ? prev : Math.min(prev, ts))
    } else if (b.status === 'active' && st.pending?.kind === 'entry') {
      if (!out.has(st.pending.symbol)) out.set(st.pending.symbol, null)
    }
  }
  return [...out.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([symbol, lastBarTs]) => ({ symbol, lastBarTs }))
}

/** Symbol list only, for callers that do not need the resume timestamp. */
export function feedSymbols(): string[] {
  return feedWants().map((w) => w.symbol)
}

/** Symbols whose stored candles/features are kept: the selected universe plus any active bot's assets. */
export const referencedSymbols = (): Set<string> => {
  const out = new Set(selectedUniverse())
  for (const b of listBots()) if (b.status === 'active') for (const s of b.assets) out.add(s)
  return out
}

/** Push the current dynamic universe into every bot's asset snapshot (a held/pending symbol is always kept). */
export function syncUniverseToBots() {
  const universe = selectedUniverse()
  const base = new Set(universe)
  for (const b of listBots()) {
    const { st } = loadState(b.id)
    const lock = lockedSymbol(st)
    const assets = lock && !base.has(lock) ? [...universe, lock].sort() : [...universe]
    if (assets.join() !== b.assets.join()) { b.assets = assets; saveBot(b) }
  }
}

// ---------- lifecycle ----------
/** `free` = real free USDT of the account (fresh). Required in live mode: the new bot's capital must fit into the unallocated capital. */
export function createBot(input: CreateInput, free?: number): BotRow {
  if (rt.live) {
    if (free === undefined) throw new HttpError(503, 'binance_unavailable: account balance is required to allocate capital')
    assertAllocatable(free, input.capital, `bot capital ${input.capital}`)
  }
  const now = Date.now()
  const assets = selectedUniverse()
  const bot: BotRow = {
    id: randomBytes(4).toString('hex'), name: input.name ?? '', assets, initial_capital: input.capital, cash: input.capital,
    tp_pct: input.takeProfitPct && input.takeProfitPct > 0 ? input.takeProfitPct : null,
    breakeven: input.breakeven === true,
    no_cooldown: input.noCooldown === true,
    trail_mode: input.trailMode ?? 'dynamic',
    status: input.active === false ? 'inactive' : 'active', pending_action: [], created_at: now, updated_at: now,
  }
  if (!bot.name) bot.name = `bot-${bot.id}`
  const live = lastClosedBar(now) // live from the next closed bar, no historical backfill
  tx(() => {
    db.query('INSERT INTO bots(id,name,assets,initial_capital,cash,tp_pct,breakeven,no_cooldown,trail_mode,status,pending_action,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,NULL,?,?)')
      .run(bot.id, bot.name, JSON.stringify(bot.assets), bot.initial_capital, bot.cash, bot.tp_pct ?? null, bot.breakeven ? 1 : 0, bot.no_cooldown ? 1 : 0, bot.trail_mode, bot.status, now, now)
    saveState(bot.id, newBotState(bot.cash, barIndex(live)), live)
    const fx = newFx()
    fx.events.push({ ts: now, kind: 'created', symbol: null, detail: `universe ${bot.assets.length} asset(s) capital ${bot.cash}` })
    if (bot.status === 'active') fx.notes.push({ kind: 'lifecycle', text: M.msgLifecycle('🤖', 'BOT STARTED', bot, `Dynamic universe: ${bot.assets.length} asset(s)\nCapital ${M.fmt(bot.cash)} USDT · strategy Donchian (A)\nWhole cash per entry (the capital allocation is the risk budget)${bot.tp_pct ? `\nTake-profit: +${M.fmt(bot.tp_pct, 1)}% of entry capital` : ''}${bot.breakeven ? `\nStop-to-breakeven: on (+${M.fmt(P.A.breakeven.atR, 1)}R -> net breakeven + ${M.fmt(P.A.breakeven.bufferAtr, 2)} ATR)` : ''}${bot.no_cooldown ? '\nCooldown: disabled' : ''}`) })
    writeFx(bot.id, fx)
  })
  return bot
}

function forceClose(bot: BotRow, now = Date.now()) {
  const { st, last } = loadState(bot.id)
  const sym = lockedSymbol(st)
  if (!sym) return
  if (rt.live && st.position) throw new HttpError(409, 'an open live position must be sold on the exchange first (use the API route, which does this)')
  const fx = newFx()
  const bar = last ?? lastClosedBar(now)
  if (st.position) {
    const px = lastClose(sym)
    if (px == null) throw new HttpError(409, `no market price for ${sym} yet; try again after the next candle`)
    closePosition(bot, st, fx, { now, fresh: true }, barIndex(bar), bar, px * (1 - st.position.slip), 'MANUAL')
  }
  st.pending = null
  fx.events.push({ ts: now, kind: 'forced_close', symbol: sym, detail: 'manual immediate action' })
  saveState(bot.id, st, last)
  writeFx(bot.id, fx)
}

function rebase(bot: BotRow, now = Date.now()) {
  const { st } = loadState(bot.id)
  const l = lastClosedBar(now)
  st.day = newDay(barIndex(l) + 1)
  saveState(bot.id, st, l)
}

/** Latest 1h ATR14 stored by the engine, used when a live position switches to the dynamic model. */
function currentAtr(symbol: string): number | null {
  const r = db.query('SELECT features FROM symbol_features WHERE symbol=?').get(symbol) as { features: string } | null
  if (!r) return null
  try {
    const atr = Number(JSON.parse(r.features).atr14)
    return Number.isFinite(atr) && atr > 0 ? atr : null
  } catch { return null }
}

/**
 * Switch a bot's stop model. A live position keeps the tighter stop: dynamic starts at
 * `max(current stop, entry - B0)` and classic resumes from `pos.stop` (bot/TRAIL_PLAN.md §6.2).
 */
function switchTrailMode(bot: BotRow, mode: BotRow['trail_mode']) {
  if (bot.trail_mode === mode) return
  const { st, last } = loadState(bot.id)
  const pos = st.position
  if (!pos) { bot.trail_mode = mode; return }
  if (mode === 'classic') {
    delete pos.trail
    bot.trail_mode = mode
    saveState(bot.id, st, last)
    return
  }
  // classic -> dynamic (or repair a missing trail)
  const atr = currentAtr(pos.symbol) ?? (pos.entryFill - pos.initialStop) / P.A.stopAtr
  if (!(Number.isFinite(atr) && atr > 0)) return // leave the classic model active rather than run blind
  const b0 = P.trail.stopAtr * atr
  const s = Math.max(pos.stop, pos.entryFill - b0)
  pos.trail = {
    entry: pos.entryFill, atr, b0, s, peak: Math.max(pos.highestClose, pos.entryFill),
    prevClose: lastClose(pos.symbol) ?? pos.entryFill, lastBarTs: null, closes: [],
  }
  pos.initialStop = pos.entryFill - b0
  pos.hardStop = pos.initialStop
  pos.stop = s
  pos.restingStop = Math.max(pos.restingStop, s) // never loosen the order already on the exchange
  pos.ratcheted = s > pos.initialStop
  pos.atrAtEntry = atr
  bot.trail_mode = mode
  saveState(bot.id, st, last)
}

function applyOne(bot: BotRow, a: PendingAction, now: number) {
  const ev: EvRow[] = []
  const fx = newFx()
  switch (a.type) {
    case 'deactivate':
      bot.status = 'inactive'; ev.push({ ts: now, kind: 'deactivated', symbol: null, detail: '' })
      fx.notes.push({ kind: 'lifecycle', text: M.msgLifecycle('⏸️', 'BOT DEACTIVATED', bot, `Cash ${M.fmt(bot.cash)} USDT`) })
      break
    case 'set_capital': {
      const delta = a.capital - bot.initial_capital
      if (bot.cash + delta <= 0) {
        ev.push({ ts: now, kind: 'capital_rejected', symbol: null, detail: 'would make cash non-positive' })
        fx.notes.push({ kind: 'lifecycle', text: M.msgLifecycle('🚫', 'CAPITAL DECREASE REJECTED', bot, 'would make cash non-positive') })
        break
      }
      if (rt.live && delta > 0) { // growing a bot claims more of the account: it must fit into the unallocated capital right now
        const free = recentFree(120_000)
        try { if (free === null) throw new HttpError(503, 'account balance unavailable'); assertAllocatable(free, delta, `capital increase of ${bot.name}`) }
        catch (e) {
          const why = e instanceof HttpError ? e.message : String(e)
          ev.push({ ts: now, kind: 'capital_rejected', symbol: null, detail: why })
          fx.notes.push({ kind: 'lifecycle', text: M.msgLifecycle('🚫', 'CAPITAL INCREASE REJECTED', bot, why) })
          break
        }
      }
      const { st, last } = loadState(bot.id)
      const before = bot.cash
      bot.cash += delta; bot.initial_capital = a.capital
      // Keep the drawdown ratio unchanged by a capital move. With no prior cash (or a corrupt peak) the
      // ratio is undefined, so reset the peak to the new cash instead of persisting NaN/Infinity.
      st.peak = before > 0 && Number.isFinite(st.peak) && st.peak > 0 ? st.peak * (bot.cash / before) : bot.cash
      if (!Number.isFinite(st.peak) || st.peak <= 0) st.peak = Math.max(0, bot.cash)
      saveState(bot.id, st, last)
      fx.tx.push({ ts: now, bar_time: null, symbol: null, action: 'CAPITAL', strategy: null, price: null, qty: null, notional: delta, fee: null, pnl: null, pnl_pct: null, r_multiple: null, exit_reason: null, cash_after: bot.cash })
      break
    }
  }
  fx.events.push(...ev)
  writeFx(bot.id, fx)
}

/** Apply actions that were waiting for the trade to exit. Returns true if the bot was deleted. */
export function applyPending(botId: string, now = Date.now()): boolean {
  return tx(() => {
    const bot = getBot(botId)
    if (!bot || !bot.pending_action.length) return !bot
    if (lockedSymbol(loadState(botId).st)) return false // still in a trade
    if (bot.pending_action.some((a) => a.type === 'delete')) { deleteNow(botId); return true }
    for (const a of bot.pending_action) applyOne(bot, a, now)
    bot.pending_action = []
    saveBot(bot)
    return false
  })
}

const addPending = (bot: BotRow, a: PendingAction) => {
  bot.pending_action = bot.pending_action.filter((x) => x.type !== a.type)
  bot.pending_action.push(a)
}

export function activate(id: string, free?: number) {
  return tx(() => {
    const bot = need(id)
    if (rt.live && bot.status === 'inactive') {
      if (free === undefined) throw new HttpError(503, 'binance_unavailable: account balance is required to activate')
      assertBacked(free, `activating ${bot.name}`)
    }
    bot.pending_action = bot.pending_action.filter((a) => a.type !== 'deactivate') // reactivate cancels a scheduled stop
    const fx = newFx()
    if (bot.status === 'inactive') {
      bot.status = 'active'; rebase(bot)
      fx.notes.push({ kind: 'lifecycle', text: M.msgLifecycle('▶️', 'BOT ACTIVATED', bot, `${bot.assets.length} asset(s) · cash ${M.fmt(bot.cash)} USDT`) })
    }
    fx.events.push({ ts: Date.now(), kind: 'activated', symbol: null, detail: '' })
    writeFx(id, fx)
    saveBot(bot)
    return bot
  })
}

export function deactivate(id: string, when: When) {
  tx(() => {
    const bot = need(id)
    if (bot.status === 'inactive') return
    const inTrade = !!lockedSymbol(loadState(id).st)
    if (inTrade && when === 'after_exit') { addPending(bot, { type: 'deactivate', requestedAt: Date.now() }); saveBot(bot); return }
    if (inTrade) forceClose(bot)
    applyOne(bot, { type: 'deactivate', requestedAt: Date.now() }, Date.now())
    saveBot(bot)
  })
  return need(id)
}

export function updateBot(id: string, u: UpdateInput, free?: number) {
  tx(() => {
    const bot = need(id)
    if (rt.live && u.capital != null && u.capital > bot.initial_capital) {
      if (free === undefined) throw new HttpError(503, 'binance_unavailable: account balance is required to change capital')
      assertAllocatable(free, u.capital - bot.initial_capital, `capital increase of ${bot.name}`)
    }
    if (u.name) bot.name = u.name
    if (u.takeProfitPct !== undefined) {
      bot.tp_pct = u.takeProfitPct != null && u.takeProfitPct > 0 ? u.takeProfitPct : null
    }
    if (u.breakeven !== undefined) bot.breakeven = u.breakeven
    if (u.noCooldown !== undefined) bot.no_cooldown = u.noCooldown
    if (u.trailMode !== undefined) switchTrailMode(bot, u.trailMode)
    const locked = lockedSymbol(loadState(id).st)
    if (u.capital != null) {
      if (locked) addPending(bot, { type: 'set_capital', capital: u.capital, requestedAt: Date.now() }) // never mid-trade
      else {
        // Fail the request instead of silently ignoring a decrease that the current cash cannot absorb.
        if (bot.cash + (u.capital - bot.initial_capital) <= 0) throw new HttpError(409, 'capital would make cash non-positive')
        applyOne(bot, { type: 'set_capital', capital: u.capital, requestedAt: Date.now() }, Date.now())
      }
    }
    saveBot(bot)
  })
  return need(id)
}

export function deleteBot(id: string, when: When): 'deleted' | 'scheduled' {
  return tx(() => {
    const bot = need(id)
    if (lockedSymbol(loadState(id).st) && when === 'after_exit') {
      addPending(bot, { type: 'delete', requestedAt: Date.now() }); saveBot(bot); return 'scheduled'
    }
    if (lockedSymbol(loadState(id).st)) forceClose(bot) // when=now: the SELL is logged / notified before the footprint goes
    deleteNow(id); return 'deleted'
  })
}
function deleteNow(id: string) {
  db.query('DELETE FROM bots WHERE id=?').run(id) // cascades: bot_state, transactions, events
}
export function cancelPending(id: string, type: string) {
  const bot = need(id)
  bot.pending_action = bot.pending_action.filter((a) => a.type !== type)
  saveBot(bot)
  return bot
}
export function need(id: string): BotRow {
  const b = getBot(id)
  if (!b) throw new HttpError(404, 'bot not found')
  return b
}

/** Drop candles/features of symbols neither the universe nor an active bot references (keeps storage constant). */
export function gcMarketData() {
  const used = referencedSymbols()
  const stored = db.query('SELECT DISTINCT symbol FROM candles UNION SELECT symbol FROM symbol_features').all() as { symbol: string }[]
  for (const { symbol } of stored) if (!used.has(symbol)) {
    db.query('DELETE FROM candles WHERE symbol=?').run(symbol)
    db.query('DELETE FROM symbol_features WHERE symbol=?').run(symbol)
  }
}

// ---------- views ----------
export function botView(b: BotRow) {
  const { st, last } = loadState(b.id)
  const lock = lockedSymbol(st)
  const pos = st.position
  const px = lock ? lastClose(lock) : null
  const equity = b.cash + (pos ? pos.qty * (px ?? pos.entryFill) : 0)
  const realized = db.query("SELECT COALESCE(SUM(pnl),0) AS p, COUNT(*) AS n FROM transactions WHERE bot_id=? AND action='SELL'").get(b.id) as any
  const bar = barIndex(lastClosedBar())
  const basis = b.cash + (pos?.notional ?? 0) // realised equity (open position at cost)
  const pulled = b.status === 'active' ? trackSet(b, st) : []
  const tpPx = pos ? takeProfitPrice(b, pos) : null
  const beArmed = !!(b.trail_mode === 'classic' && b.breakeven && pos && (tpPx != null
    ? pos.highestHigh >= pos.entryFill + P.A.breakeven.tpArmFraction * (tpPx - pos.entryFill)
    : pos.maxUnrealizedR >= P.A.breakeven.atR))
  return {
    id: b.id, name: b.name, mode: 'universe', assets: b.assets, status: b.status, trailMode: b.trail_mode,
    takeProfitPct: b.tp_pct, takeProfitPrice: tpPx,
    breakeven: b.breakeven, breakevenArmed: beArmed, noCooldown: b.no_cooldown,
    initialCapital: b.initial_capital, cash: b.cash, equity, lastPrice: px, realizedPnl: realized.p, closedTrades: realized.n,
    position: pos ? { ...pos, strategyName: STRATEGY_NAME[pos.strategy] } : null,
    pendingOrder: st.pending ? { ...st.pending, strategyName: STRATEGY_NAME[st.pending.strategy] } : null,
    pendingActions: b.pending_action, createdAt: b.created_at, updatedAt: b.updated_at, lastProcessedBar: last,
    tracking: { pulled, paused: b.status === 'active' ? b.assets.filter((s) => !pulled.includes(s)) : [] },
    account: {
      regime: STATE_NAME[st.regime.state], minScore: effectiveMinScore(st.regime.state, b.assets.length),
      cooldownLeft: b.no_cooldown ? 0 : st.cooldown, paused: st.pauseUntil != null, pauseUntilBar: st.pauseUntil, consecutiveLosses: st.consecutiveLosses,
      peak: st.peak, drawdownPct: st.peak > 0 ? Math.max(0, 1 - basis / st.peak) : 0,
      weekR: st.closedR.filter((x) => x.bar > bar - P.lossWindowBars).reduce((a, x) => a + x.r, 0),
      frozen: { A: st.frozenUntil.A > bar },
    },
    counters: st.counters,
  }
}

export function exportBot(id: string) {
  const b = need(id)
  const { st, last } = loadState(id)
  return {
    exportedAt: new Date().toISOString(), bot: botView(b), state: { lastProcessedBar: last, ...st },
    transactions: db.query('SELECT * FROM transactions WHERE bot_id=? ORDER BY id').all(id),
    events: db.query('SELECT * FROM events WHERE bot_id=? ORDER BY id').all(id),
  }
}

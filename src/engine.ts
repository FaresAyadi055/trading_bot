// Per-bar bot engine: pipeline
//   1 market features (provided by the caller) -> 2 pause expiry / cooldown -> 3 pending order at the bar open
//   -> 4 manage the position -> 5 scan the bot's selected strategy for entries -> 6 bookkeeping.
// Position risk (stop-loss, trail, take-profit, time/stagnation exits) is shared; entry signals are plug-ins.
import { BARS_PER_DAY, barIndex } from './time'
import type { Row, Series } from './features'
import * as M from './messages'
import { P, slipFor } from './params'
import { getStrategy } from './strategies'
import type { Blocked, BlockReason, MarketContext, StrategyPick } from './strategies/types'
import type { BotRow, BotState, DayLog, Fx, Position } from './types'

const DAY_LINES_MAX = 40
const BLOCK_DEDUPE_BARS = BARS_PER_DAY // the same (symbol, strategy, reason) alert is repeated at most once per 24h

export const newDay = (startBar: number): DayLog => ({ startBar, lines: [], signals: {}, blocked: {}, trades: 0, pnl: 0 })
export function newBotState(cash: number, startBar = 0): BotState {
  return {
    position: null, pending: null, peak: cash, pauseUntil: null, cooldown: 0, consecutiveLosses: 0,
    closedR: [], counters: {}, day: newDay(startBar), blockNotified: {},
  }
}
const inc = (o: Record<string, number>, k: string, n = 1) => { o[k] = (o[k] ?? 0) + n }
const hhmm = (t: number) => new Date(t).toISOString().slice(11, 16)

/** `live`: the engine only DECIDES (pending orders / exitNow); src/live.ts places the real order and books the actual fill. */
export interface StepOpts {
  now: number; fresh: boolean; live?: boolean
  /** Feature series lookup, so strategies can read history. Missing in some direct-engine tests. */
  series?: (symbol: string) => Series | null
  /** BTC context for strategies that declare `requiresMarket`. */
  market?: MarketContext | null
}
/** An executed order as reported by the exchange layer. */
export interface RealFill { qty: number; usdt: number; feeUsdt: number; orderRef: string }
const note = (fx: Fx, o: StepOpts, always: boolean, kind: string, text: string, strategy?: string) => { if (always || o.fresh) fx.notes.push({ kind, strategy: strategy ?? null, text }) }
const dayLine = (st: BotState, line: string) => { if (st.day.lines.length < DAY_LINES_MAX) st.day.lines.push(line) }

const cooldownBars = (reason: string, losses: number) => {
  const floor = reason === 'STOP' || reason === 'HARD_STOP' || reason === 'KILL' ? P.cooldownStop : P.cooldownBase
  return Math.min(P.cooldownMax, Math.max(floor, P.cooldownStep * losses))
}

/** Realise a sell. `fill` already includes slippage. Updates cash, R history, cooldown and the drawdown pause. */
export function closePosition(bot: BotRow, st: BotState, fx: Fx, o: StepOpts, bar: number, t: number, fill: number, reason: string, real?: RealFill) {
  const pos = st.position!
  if (o.live && !real) { // live: record the intent only, the real sell is executed (and booked) by src/live.ts
    if (!st.exitNow) {
      st.exitNow = { reason, bar, t }
      fx.events.push({ ts: o.now, kind: 'exit_triggered', symbol: pos.symbol, detail: `${M.strat(pos.strategy)} ${reason}` })
    }
    return
  }
  delete st.exitNow
  const sold = real ? real.qty : pos.qty
  const gross = real ? real.usdt + real.feeUsdt : pos.qty * fill
  const fee = real ? real.feeUsdt : gross * P.fee
  const cashIn = real ? real.usdt : gross - fee
  bot.cash += cashIn
  const pnl = cashIn - pos.notional
  const r = pos.riskUsdt > 0 ? pnl / pos.riskUsdt : 0
  const pct = (pnl / pos.notional) * 100
  fx.tx.push({
    ts: o.now, bar_time: t, symbol: pos.symbol, action: 'SELL', strategy: pos.strategy, price: fill, qty: sold, notional: gross, fee,
    pnl, pnl_pct: pct, r_multiple: r, exit_reason: reason, cash_after: bot.cash, order_ref: real?.orderRef ?? null,
  })
  note(fx, o, true, 'sell', M.msgSell(bot, pos.symbol, pos.strategy, fill, sold, pnl, pct, r, reason, bot.cash, t), pos.strategy)
  dayLine(st, `${hhmm(t)} SELL ${pos.symbol} ${M.strat(pos.strategy)} ${M.sgn(pnl)} USDT (${M.sgn(r)}R) ${reason}`)
  st.day.trades++; st.day.pnl += pnl
  inc(st.counters, 'trades'); inc(st.counters, `exit_${reason}`)

  st.consecutiveLosses = r < 0 ? st.consecutiveLosses + 1 : 0
  st.cooldown = bot.no_cooldown ? 0 : cooldownBars(reason, st.consecutiveLosses)
  st.closedR.push({ bar, r })
  if (bot.cash > st.peak) st.peak = bot.cash
  else if (bot.cash <= st.peak * (1 - P.ddPause)) {
    st.pauseUntil = bar + P.ddPauseBars
    fx.events.push({ ts: o.now, kind: 'drawdown_pause', symbol: null, detail: `cash ${bot.cash.toFixed(2)} <= ${(100 * (1 - P.ddPause)).toFixed(0)}% of peak ${st.peak.toFixed(2)}; no entries for ${P.ddPauseBars} bars` })
    dayLine(st, `${hhmm(t)} drawdown pause for ${P.ddPauseBars} bars`)
  }
  st.position = null
}

const rejectEntry = (bot: BotRow, st: BotState, fx: Fx, o: StepOpts, t: number, pend: NonNullable<BotState['pending']>, why: string, reason: BlockReason = 'min_notional') => {
  inc(st.counters, 'entry_rejected')
  fx.events.push({ ts: o.now, kind: 'entry_rejected', symbol: pend.symbol, detail: why })
  inc(st.day.blocked, reason)
  note(fx, o, false, 'blocked', M.msgBlocked(bot, [{ symbol: pend.symbol, strategy: pend.strategy, reason, detail: why }], t), pend.strategy)
}
export { rejectEntry }

/**
 * Percentage of entry capital that puts the net take-profit exactly `P.risk.tpAtr` ATR above the fill.
 * `takeProfitPrice()` sells for `notional * (1 + pct/100)` net of the exit fee and slippage, so inverting it
 * gives the percentage that corresponds to that price move. The engine overwrites `bot.tp_pct` with this value
 * on every fill.
 */
export function entryTakeProfitPct(fill: number, atr: number, notional: number, qty: number, slip: number): number {
  if (!(fill > 0) || !(notional > 0) || !(qty > 0)) return 0
  const target = fill + P.risk.tpAtr * atr
  const net = (1 - P.fee) * (1 - slip)
  const pct = 100 * ((target * qty * net) / notional - 1)
  return pct > 0 ? pct : 0
}

/**
 * Stop levels for an entry. The take-profit is fixed at `P.risk.tpAtr` ATR above the fill, so the worst-case loss
 * (hard-stop distance + the 5x stop-slippage stress) must fit inside that profit — a minimum 1:1 reward/risk. The
 * standard 1.0 ATR initial / 1.0 ATR hard stops apply unless the TP is tighter.
 */
function entryStops(pend: NonNullable<BotState['pending']>, fill: number):
  { ok: true; stop: number; hard: number; stopDist: number } | { ok: false; why: string } {
  const slip = pend.slip ?? P.slip.mid
  const atr = pend.atr!
  const slipStress = fill * slip * P.stopSlipMult
  // The 5x stop-slippage stress is part of the risk, so reserve it before sizing the stop.
  const room = P.risk.tpAtr * atr - slipStress
  if (!(room > 0)) return { ok: false, why: 'take-profit too close to cover the stop slippage' }
  const atrHard = P.risk.hardStopAtr * atr
  const hardDist = Math.min(atrHard, room)           // the actual risk distance
  const stopDist = hardDist + slipStress
  const initialDist = Math.min(P.risk.stopAtr * atr, hardDist) // R / trail floor
  if (!(stopDist > 0) || !(initialDist > 0)) return { ok: false, why: 'bad stop distance' }
  return { ok: true, stop: fill - initialDist, hard: fill - hardDist, stopDist }
}

/**
 * Position size and stop levels for a pending entry at reference fill price `fill`.
 * Every bot commits its whole cash allocation: the allocation is the risk budget, and the stop distance
 * (hard stop + stop slippage) turns it into the worst-case loss the position can actually take.
 */
export function sizeEntry(bot: BotRow, pend: NonNullable<BotState['pending']>, fill: number):
  { ok: true; notional: number; stop: number; hard: number; stopDist: number } | { ok: false; why: string } {
  if (!(bot.cash > 0)) return { ok: false, why: 'no cash' }
  const z = entryStops(pend, fill)
  if (!z.ok) return z
  const notional = bot.cash
  if (!(notional >= P.minNotional)) return { ok: false, why: `notional ${notional.toFixed(2)} USDT below the ${P.minNotional} USDT minimum` }
  return { ok: true, notional, stop: z.stop, hard: z.hard, stopDist: z.stopDist }
}

/**
 * Take-profit trigger price (null when disabled). The target is a percentage of the entry capital
 * (`position.notional`, the USDT actually committed at entry). The price is grossed up for the exit fee and
 * slippage, so selling at it returns `notional * (1 + pct/100)` in cash — the equity shown on the dashboard.
 */
export function takeProfitPrice(bot: BotRow, pos: Position): number | null {
  if (!(bot.tp_pct && bot.tp_pct > 0) || !(pos.qty > 0)) return null
  const target = pos.notional * (1 + bot.tp_pct / 100)
  const netFactor = (1 - P.fee) * (1 - pos.slip)
  if (!(target > 0) || !(netFactor > 0)) return null
  return target / (pos.qty * netFactor)
}

/**
 * Exit price that returns exactly the position's cost basis: the entry fee is already inside `notional`,
 * the exit fee and the expected slippage are deducted. Used by the optional stop-to-breakeven floor.
 */
export function breakevenPrice(pos: Position): number {
  const net = (1 - pos.slip) * (1 - P.fee)
  return net > 0 && pos.qty > 0 ? pos.notional / (pos.qty * net) : pos.entryFill
}

/** Book an opened position (shared by the simulated fill and the real exchange fill). */
function openPosition(bot: BotRow, st: BotState, fx: Fx, o: StepOpts, t: number, pend: NonNullable<BotState['pending']>,
  p: { fill: number; notional: number; qty: number; fee: number; stop: number; hard: number; stopDist: number; high: number; close: number; slip: number; orderRef?: string }) {
  bot.cash -= p.notional
  // Every entry overwrites the take-profit: 3 ATR from the fill, stored as the equivalent percentage of entry
  // capital so takeProfitPrice() / the dashboard / live exits all read the same value.
  bot.tp_pct = entryTakeProfitPct(p.fill, pend.atr!, p.notional, p.qty, p.slip)
  st.position = {
    symbol: pend.symbol, strategy: pend.strategy, entryTs: t, entryFill: p.fill, qty: p.qty, notional: p.notional,
    initialStop: p.stop, stop: p.stop, hardStop: p.hard,
    restingStop: p.hard, stopOrderId: null,
    highestClose: p.close, highestHigh: p.high, ratcheted: false, barsHeld: 1, riskUsdt: p.qty * p.stopDist,
    maxUnrealizedR: 0, slip: p.slip,
  }
  inc(st.counters, 'executed')
  fx.tx.push({
    ts: o.now, bar_time: t, symbol: pend.symbol, action: 'BUY', strategy: pend.strategy, price: p.fill, qty: p.qty, notional: p.notional, fee: p.fee,
    pnl: null, pnl_pct: null, r_multiple: null, exit_reason: null, cash_after: bot.cash, order_ref: p.orderRef ?? null,
  })
  note(fx, o, true, 'buy', M.msgBuy(bot, pend.symbol, pend.strategy, p.fill, p.qty, p.notional, p.stop, p.hard, bot.cash, t), pend.strategy)
  dayLine(st, `${hhmm(t)} BUY ${pend.symbol} ${M.strat(pend.strategy)} @ ${M.px(p.fill)} (${M.fmt(p.notional)} USDT)`)
}

function fillEntry(bot: BotRow, st: BotState, fx: Fx, o: StepOpts, t: number, row: Row | undefined, refPrice?: number) {
  const pend = st.pending!
  st.pending = null
  if (!row || !Number.isFinite(row.open) || row.open <= 0) return rejectEntry(bot, st, fx, o, t, pend, 'no candle for the fill bar; entry dropped')
  const slip = pend.slip ?? slipFor(pend.symbol, row.volumeUsdMedian)
  const ref = refPrice != null && Number.isFinite(refPrice) ? refPrice : row.open
  const fill = ref * (1 + slip)
  const z = sizeEntry(bot, pend, fill)
  if (!z.ok) return rejectEntry(bot, st, fx, o, t, pend, z.why)
  const qty = (z.notional - z.notional * P.fee) / fill
  openPosition(bot, st, fx, o, t, pend, { fill, notional: z.notional, qty, fee: z.notional * P.fee, stop: z.stop, hard: z.hard, stopDist: z.stopDist, high: row.high, close: row.close, slip })
}

/** Live: book a position from a REAL buy. Stops are derived from the effective fill price. `t` = open of the bar the order was filled in. */
export function applyLiveEntry(bot: BotRow, st: BotState, fx: Fx, o: StepOpts, t: number, real: RealFill) {
  const pend = st.pending!
  st.pending = null
  const fill = real.usdt / real.qty
  const slip = pend.slip ?? P.slip.mid
  // Same capped stops as the simulated path. The pre-buy sizeEntry() check already ran at the reference price.
  const z = entryStops(pend, fill)
  const stop = z.ok ? z.stop : fill - P.risk.stopAtr * pend.atr!
  const hard = z.ok ? z.hard : fill - P.risk.hardStopAtr * pend.atr!
  const stopDist = z.ok ? z.stopDist : (fill - hard) + fill * slip * P.stopSlipMult
  openPosition(bot, st, fx, o, t, pend, { fill, notional: real.usdt, qty: real.qty, fee: real.feeUsdt, stop, hard, stopDist, high: fill, close: fill, slip, orderRef: real.orderRef })
}

function manage(bot: BotRow, st: BotState, fx: Fx, o: StepOpts, i: number, t: number, row: Row | undefined) {
  const pos = st.position!
  if (!row) { pos.barsHeld++; return } // no candle for the held symbol on this bar
  const { open: op, high: h, low: l, close: c } = row
  const atr = row.atr14

  // 1. resting stop (exchange-side in live, intrabar in the simulated path), resolved before anything else.
  const intrabarStop = pos.restingStop
  if (Number.isFinite(intrabarStop) && l <= intrabarStop) {
    const level = op <= intrabarStop ? op : intrabarStop
    closePosition(bot, st, fx, o, i, t, level * (1 - pos.slip * P.stopSlipMult), pos.ratcheted ? 'STOP' : 'HARD_STOP')
    return
  }
  // 1b. take-profit: intrabar exit when the high reaches the net target (stop wins if both are hit).
  // In live mode this only sets exitNow; src/live.ts sells at market. The bar-close check is a backstop for
  // the 15s price monitor, and the actual fill path for backtests / pure-engine runs.
  const tp = takeProfitPrice(bot, pos)
  if (tp != null && h >= tp) {
    const level = op >= tp ? op : tp
    closePosition(bot, st, fx, o, i, t, level * (1 - pos.slip), 'TAKE_PROFIT')
    return
  }
  // safety: features unavailable -> keep the position protected by the resting stop and the time cap, do not ratchet
  if (!row.dataOk) {
    if (pos.barsHeld >= P.maxHoldBars) closePosition(bot, st, fx, o, i, t, c * (1 - pos.slip), 'TIME')
    else pos.barsHeld++
    return
  }

  // 2. track the best price / best unrealized R, then ratchet the close-based trail and the resting stop.
  // This stop/trail logic is independent of position size.
  pos.highestClose = Math.max(pos.highestClose, c)
  pos.highestHigh = Math.max(pos.highestHigh, h)
  const rNow = (c - pos.entryFill) / (pos.entryFill - pos.initialStop)
  const rHigh = (pos.highestHigh - pos.entryFill) / (pos.entryFill - pos.initialStop)
  if (Number.isFinite(rHigh)) pos.maxUnrealizedR = Math.max(pos.maxUnrealizedR, rHigh)

  // Optional stop-to-breakeven: with a take-profit the arm is `tpArmFraction` of the way to it, so the stop is
  // protected before the target; without one it stays `atR` of unrealized R, measured on the initial-stop distance.
  // The breakeven floor is part of `pos.stop`, so the exchange resting stop moves with it.
  const beArmed = bot.breakeven && (tp != null
    ? pos.highestHigh >= pos.entryFill + P.risk.breakeven.tpArmFraction * (tp - pos.entryFill)
    : pos.maxUnrealizedR >= P.risk.breakeven.atR)
  const be = beArmed ? breakevenPrice(pos) : null

  const trail = pos.highestClose - P.risk.trailAtr * atr
  // The per-bot "disable trailing" flag keeps the stop at its initial level: the ATR trail is skipped, while the
  // optional stop-to-breakeven floor below can still lift the stop to net breakeven.
  if (!bot.no_trailing && Number.isFinite(trail)) pos.stop = Math.max(pos.stop, trail)
  if (be != null) pos.stop = Math.max(pos.stop, be)
  // The exchange stop is the software trail, not a looser copy of it: otherwise the resting order is the
  // real strategy and the tighter `stop` is never allowed to exit the trade.
  const resting = Math.max(pos.hardStop, pos.stop)
  if (Number.isFinite(resting) && resting > pos.restingStop) {
    pos.restingStop = resting
    pos.ratcheted = pos.restingStop > pos.hardStop
  }

  // 3. kill switch and time cap
  const pctl = row.atrPctPctl
  if (Number.isFinite(pctl) && pctl > P.kill.pctlMin) {
    if (rNow < P.kill.rNowMin) { closePosition(bot, st, fx, o, i, t, c * (1 - pos.slip), 'KILL'); return }
    const ks = c - P.kill.tightenAtr * atr
    if (!bot.no_trailing && Number.isFinite(ks) && ks > pos.stop) {
      pos.stop = ks
      pos.ratcheted = pos.stop > pos.initialStop
      inc(st.counters, 'killTighten')
      fx.events.push({ ts: o.now, kind: 'stop_tightened', symbol: pos.symbol, detail: `kill switch: stop -> ${ks}` })
      note(fx, o, false, 'tighten', M.msgTighten(bot, pos.symbol, pos.strategy, ks, t), pos.strategy)
      dayLine(st, `${hhmm(t)} stop tightened ${pos.symbol} -> ${M.px(ks)} (volatility kill switch)`)
    }
  }
  if (pos.barsHeld >= P.maxHoldBars) { closePosition(bot, st, fx, o, i, t, c * (1 - pos.slip), 'TIME'); return }
  // 4. stagnation: free the slot if the trade never reached +1R by bar P.risk.stagnationBars
  if (pos.barsHeld >= P.risk.stagnationBars && pos.maxUnrealizedR < P.risk.stagnationMinR) {
    closePosition(bot, st, fx, o, i, t, c * (1 - pos.slip), 'STAGNATION')
    return
  }
  // 5. close-based trail exit: queued for the next open
  if (c < pos.stop) {
    st.pending = { kind: 'exit', symbol: pos.symbol, strategy: pos.strategy, queuedBar: i }
    fx.events.push({ ts: o.now, kind: 'exit_queued', symbol: pos.symbol, detail: `${M.strat(pos.strategy)} close ${c} < stop ${pos.stop}` })
    note(fx, o, false, 'exit_queued', M.msgExitQueued(bot, pos.symbol, pos.strategy, `close ${M.px(c)} below trailing stop ${M.px(pos.stop)}`, t), pos.strategy)
    dayLine(st, `${hhmm(t)} EXIT signal ${pos.symbol} ${M.strat(pos.strategy)} (trail)`)
    return
  }
  pos.barsHeld++
}

/** Process one closed bar `t` for one bot. `rows` holds the symbols the bot may see on this bar (its tracked set). */
export function stepBot(bot: BotRow, st: BotState, rows: Map<string, Row>, t: number, fx: Fx, o: StepOpts): void {
  const i = barIndex(t)
  const live = [...rows.values()].filter((r) => r.dataOk)

  // 2. pause expiry, cooldown, rolling-window pruning
  if (st.pauseUntil != null && i >= st.pauseUntil) { st.pauseUntil = null; st.peak = bot.cash }
  if (st.cooldown > 0) st.cooldown--
  st.closedR = st.closedR.filter((x) => x.bar > i - P.lossWindowBars)
  for (const k of Object.keys(st.blockNotified)) if (i - st.blockNotified[k]! >= BLOCK_DEDUPE_BARS) delete st.blockNotified[k]

  // live: a sell that is still waiting for execution blocks everything else (src/live.ts retries it)
  if (o.live && st.exitNow) return

  // 3. pending order resolved at this bar's open
  if (st.pending) {
    const pend = st.pending
    if (pend.kind === 'entry') {
      const expiry = pend.expiresBar ?? pend.queuedBar + 2
      if (pend.trigger != null) {
        // Stop-entry: fills at max(open, trigger) while it is valid, otherwise it expires after `validBars`.
        if (o.live) {
          // live.ts watches the feed and buys when the trigger is crossed; here we only enforce the expiry
          if (i > expiry) {
            st.pending = null
            rejectEntry(bot, st, fx, o, t, pend, 'trigger not reached before expiry; entry dropped', 'entry_expired')
          }
        } else if (i > expiry) {
          st.pending = null
          rejectEntry(bot, st, fx, o, t, pend, 'trigger not reached before expiry; entry dropped', 'entry_expired')
        } else {
          const row = rows.get(pend.symbol)
          if (row && Number.isFinite(row.open) && (row.open >= pend.trigger || row.high >= pend.trigger)) {
            fillEntry(bot, st, fx, o, t, row, Math.max(row.open, pend.trigger))
          }
        }
      } else if (o.live) { // live entries are executed by src/live.ts at the real open; one that is still pending now has expired
        st.pending = null
        rejectEntry(bot, st, fx, o, t, pend, 'entry not executed in time; dropped', 'entry_expired')
      } else fillEntry(bot, st, fx, o, t, rows.get(pend.symbol))
    } else {
      const row = rows.get(pend.symbol)
      if (st.position && (o.live || (row && Number.isFinite(row.open)))) closePosition(bot, st, fx, o, i, t, row ? row.open * (1 - st.position.slip) : NaN, 'TRAIL')
      st.pending = null
    }
    if (o.live && st.exitNow) return
  }
  // 4. manage the open position on its own symbol
  if (st.position) manage(bot, st, fx, o, i, t, rows.get(st.position.symbol))
  if (st.position || st.pending) return

  // 5. flat and nothing pending: ask the registered strategies for entry signals
  scan(bot, st, live, i, t, fx, o)
}

function scan(bot: BotRow, st: BotState, live: Row[], i: number, t: number, fx: Fx, o: StepOpts) {
  const strategy = getStrategy(bot.strategy)
  if (!strategy) return // removed/unregistered strategy -> the bot only manages existing positions
  const weekR = st.closedR.reduce((a, x) => a + x.r, 0)
  const block: BlockReason | null =
    st.pauseUntil != null ? 'drawdown_pause'
      : st.cooldown > 0 && !bot.no_cooldown ? 'cooldown'
        : weekR <= P.lossFloorR ? 'rolling_loss_cap'
          : null
  const blocked: Blocked[] = []
  const picks: StrategyPick[] = []

  for (const r of live) {
    const series = o.series?.(r.symbol) ?? undefined
    const index = series?.idx.get(r.t)
    const signal = strategy.evaluate({ row: r, universe: live, series, index, market: o.market ?? null })
    if (!signal) continue
    inc(st.day.signals, strategy.id)
    if (signal.blocked) {
      blocked.push({ symbol: r.symbol, strategy: strategy.id, reason: signal.blocked.reason, detail: signal.blocked.detail })
      continue
    }
    if (block) { blocked.push({ symbol: r.symbol, strategy: strategy.id, reason: block, detail: '' }); continue }
    picks.push({
      symbol: r.symbol, strategy: strategy.id, score: signal.score ?? 0,
      stopAtr: signal.stopAtr ?? P.risk.stopAtr, atr: r.atr14,
      slip: slipFor(r.symbol, Number.isFinite(r.volumeUsdMedian) ? r.volumeUsdMedian : 0),
      volumeUsdMedian: Number.isFinite(r.volumeUsdMedian) ? r.volumeUsdMedian : 0,
      trigger: signal.entry?.trigger,
      validBars: signal.entry?.validBars,
    })
  }

  picks.sort((a, b) => b.score - a.score || b.volumeUsdMedian - a.volumeUsdMedian
    || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0)
    || (a.strategy < b.strategy ? -1 : a.strategy > b.strategy ? 1 : 0))
  const best = picks[0]
  for (const p of picks.slice(1)) blocked.push({ symbol: p.symbol, strategy: p.strategy, reason: 'slot_taken', detail: `${best!.symbol} ${M.strat(best!.strategy)} scored ${best!.score.toFixed(2)} vs ${p.score.toFixed(2)}` })
  if (best) {
    const validBars = Math.max(1, best.validBars ?? 2)
    st.pending = {
      kind: 'entry', symbol: best.symbol, strategy: best.strategy, queuedBar: i, score: best.score,
      atr: best.atr, stopAtr: best.stopAtr, slip: best.slip,
      ...(best.trigger != null ? { trigger: best.trigger, expiresBar: i + validBars } : {}),
    }
    inc(st.counters, 'queued')
    fx.events.push({ ts: o.now, kind: 'entry_queued', symbol: best.symbol, detail: `${M.strat(best.strategy)} score ${best.score.toFixed(3)}` })
    const rank = picks.length > 1 ? `Best of ${picks.length} candidates` : 'Only candidate'
    note(fx, o, false, 'entry_queued', M.msgEntryQueued(bot, best.symbol, best.strategy, best.score, rank, t, best.trigger, validBars), best.strategy)
    dayLine(st, `${hhmm(t)} ENTRY signal ${best.symbol} ${M.strat(best.strategy)} score ${best.score.toFixed(2)}`)
  }
  report(bot, st, blocked, i, t, fx, o)
}

/** Count every blocked signal for the daily summary; alert (once per 24h per symbol/strategy/reason) via one message per bar. */
function report(bot: BotRow, st: BotState, blocked: Blocked[], i: number, t: number, fx: Fx, o: StepOpts) {
  if (!blocked.length) return
  const fresh: Blocked[] = []
  for (const b of blocked) {
    inc(st.day.blocked, b.reason)
    inc(st.counters, `blocked_${b.reason}`)
    const key = `${b.symbol}:${b.strategy}:${b.reason}`
    if (st.blockNotified[key] === undefined) { st.blockNotified[key] = i; fresh.push(b) }
  }
  if (!fresh.length) return
  fx.events.push({ ts: o.now, kind: 'blocked', symbol: null, detail: fresh.slice(0, 10).map((b) => `${b.symbol} ${b.strategy} ${b.reason}`).join('; ') })
  note(fx, o, false, 'blocked', M.msgBlocked(bot, fresh, t))
}

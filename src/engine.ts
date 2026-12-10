// Per-bar bot engine: BOT_SPEC §9.1 pipeline, implemented as a pure function over (bot, state, rows).
//   1 features -> 2 regime -> 3 pause expiry / cooldown -> 4 pending order at the bar open
//   -> 5 manage the position -> 6 scan for entries -> 7 bookkeeping
import { BARS_PER_DAY, barIndex } from './time'
import type { Row } from './features'
import * as M from './messages'
import { BEAR, NEUTRAL, P, bRegime, bStopParams, slipFor, type Strat } from './params'
import { crossSection, evaluateSymbol, rankCmp, regimeName, regimeUpdate, type Blocked, type BlockReason, type Pick } from './strategy'
import type { BotRow, BotState, DayLog, Fx, Position } from './types'

const DAY_LINES_MAX = 40
const BLOCK_DEDUPE_BARS = BARS_PER_DAY // the same (symbol, strategy, reason) alert is repeated at most once per 24h

export const newDay = (startBar: number): DayLog => ({ startBar, lines: [], signals: { A: 0, B: 0 }, blocked: {}, trades: 0, pnl: 0 })
export function newBotState(cash: number, startBar = 0): BotState {
  return {
    position: null, pending: null, peak: cash, pauseUntil: null, cooldown: 0, consecutiveLosses: 0,
    frozenUntil: { A: 0, B: 0 }, rHistory: { A: [], B: [] }, closedR: [], regime: { state: 1, pending: null, count: 0 },
    counters: {}, day: newDay(startBar), blockNotified: {},
  }
}
const inc = (o: Record<string, number>, k: string, n = 1) => { o[k] = (o[k] ?? 0) + n }
const hhmm = (t: number) => new Date(t).toISOString().slice(11, 16)

/** `live`: the engine only DECIDES (pending orders / exitNow); src/live.ts places the real order and books the actual fill. */
export interface StepOpts {
  now: number; fresh: boolean; live?: boolean
  /** Paper/test mode: A's regime minimum score is shown in the signal but does not block the entry. */
  allowLowScore?: boolean
}
/** An executed order as reported by the exchange layer. */
export interface RealFill { qty: number; usdt: number; feeUsdt: number; orderRef: string }
const note = (fx: Fx, o: StepOpts, always: boolean, kind: string, text: string, strategy?: string) => { if (always || o.fresh) fx.notes.push({ kind, strategy: strategy ?? null, text }) }
const dayLine = (st: BotState, line: string) => { if (st.day.lines.length < DAY_LINES_MAX) st.day.lines.push(line) }

const cooldownBars = (reason: string, losses: number) => {
  const floor = reason === 'STOP' || reason === 'HARD_STOP' || reason === 'KILL' ? P.cooldownStop : P.cooldownBase
  return Math.min(P.cooldownMax, Math.max(floor, P.cooldownStep * losses))
}

/** Realise a sell. `fill` already includes slippage. Updates cash, R history, cooldown, degradation and the drawdown pause. */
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
  // B is designed to re-enter repeatedly during a sustained breakout, so `no_cooldown` really means no wait —
  // except after a losing trade, where a short pause avoids re-buying the same failed washout.
  st.cooldown = bot.no_cooldown
    ? pos.strategy === 'B' && r < 0 ? P.B.lossCooldownBars : 0
    : cooldownBars(reason, st.consecutiveLosses)
  const hist = st.rHistory[pos.strategy]
  hist.push(r)
  while (hist.length > P.degradeWindow) hist.shift()
  if (hist.length >= P.degradeWindow && hist.reduce((a, b) => a + b, 0) <= P.degradeMinSumR) {
    st.frozenUntil[pos.strategy] = Math.max(st.frozenUntil[pos.strategy], bar + P.degradeBars)
    fx.events.push({ ts: o.now, kind: 'strategy_degraded', symbol: pos.symbol, detail: `${M.strat(pos.strategy)} frozen for ${P.degradeBars} bars` })
    dayLine(st, `${hhmm(t)} ${M.strat(pos.strategy)} frozen for ${P.degradeBars} bars (last ${P.degradeWindow} trades <= ${P.degradeMinSumR}R)`)
  }
  st.closedR.push({ bar, r })
  if (bot.cash > st.peak) st.peak = bot.cash
  else if (bot.cash <= st.peak * (1 - P.ddPause)) {
    st.pauseUntil = bar + P.ddPauseBars
    fx.events.push({ ts: o.now, kind: 'drawdown_pause', symbol: null, detail: `cash ${bot.cash.toFixed(2)} <= ${(100 * (1 - P.ddPause)).toFixed(0)}% of peak ${st.peak.toFixed(2)}; no entries for ${P.ddPauseBars} bars` })
    dayLine(st, `${hhmm(t)} drawdown pause for ${P.ddPauseBars} bars`)
  }
  st.position = null
}

const rejectEntry = (bot: BotRow, st: BotState, fx: Fx, o: StepOpts, t: number, pend: NonNullable<BotState['pending']>, why: string, reason = 'min_notional') => {
  inc(st.counters, 'entry_rejected')
  fx.events.push({ ts: o.now, kind: 'entry_rejected', symbol: pend.symbol, detail: why })
  inc(st.day.blocked, reason)
  note(fx, o, false, 'blocked', M.msgBlocked(bot, [{ symbol: pend.symbol, strategy: pend.strategy, reason: reason as BlockReason, detail: why }], regimeName(st.regime.state), t), pend.strategy)
}
export { rejectEntry }

/**
 * Unit profit at the take-profit, as a fraction of the fill price, and the stop-slippage stress that has to fit
 * inside it. `profitFrac` matches `takeProfitPrice()`: the target is `notional * (1 + pct/100)` net of the exit
 * fee/slippage, and the entry fee leaves fewer units, so the net profit is `pct% / (1 - fee)` per unit. Without a
 * take-profit `profitFrac` is Infinity, so the standard ATR stops apply untouched.
 */
function tpRiskBudget(bot: BotRow, slip: number): { profitFrac: number; stressFrac: number } {
  const stressFrac = slip * P.stopSlipMult
  if (!(bot.tp_pct && bot.tp_pct > 0)) return { profitFrac: Infinity, stressFrac }
  return { profitFrac: (bot.tp_pct / 100) / (1 - P.fee), stressFrac }
}

/**
 * Stop levels for an entry. Without a take-profit: the standard 2.0 ATR initial / 2.0 ATR hard stops.
 * With one: both are tightened so the worst-case loss (hard-stop distance + the 5x stop-slippage stress)
 * never exceeds the TP's net unit profit — a minimum 1:1 reward/risk. The cost gate is NOT re-applied here:
 * it always measures the standard 2.0 ATR stop, so the TP choice cannot loosen the gate (it can only shrink
 * the real risk, and with it the realized R multiple).
 */
function entryStops(bot: BotRow, pend: NonNullable<BotState['pending']>, fill: number, state = NEUTRAL):
  { ok: true; stop: number; hard: number; stopDist: number } | { ok: false; why: string } {
  const slip = pend.slip ?? P.slip.mid
  const atr = pend.atr!
  const { profitFrac, stressFrac } = tpRiskBudget(bot, slip)
  const slipStress = fill * stressFrac
  // The 5x stop-slippage stress is part of the risk, so reserve it before sizing the stop.
  const room = (profitFrac - stressFrac) * fill
  if (profitFrac !== Infinity && !(room > 0)) return { ok: false, why: 'take-profit too close to cover the stop slippage' }
  const sp = pend.strategy === 'B'
    ? bStopParams(state, pend.mode ?? 'R')
    : { stopAtr: P.A.stopAtr, hardStopAtr: P.A.hardStopAtr, trailAtr: P.A.trailAtr, maxHoldBars: P.maxHoldBars }
  const atrHard = sp.hardStopAtr * atr
  const hardDist = Math.min(atrHard, room)           // the actual risk distance
  const stopDist = hardDist + slipStress
  const initialDist = Math.min(sp.stopAtr * atr, hardDist) // R / trail floor
  if (!(stopDist > 0) || !(initialDist > 0)) return { ok: false, why: 'bad stop distance' }
  return { ok: true, stop: fill - initialDist, hard: fill - hardDist, stopDist }
}

/**
 * Position size and stop levels for a pending entry at reference fill price `fill` (spec §9.2).
 * Every bot commits its whole cash allocation: the allocation is the risk budget, and the stop distance
 * (hard stop + stop slippage) turns it into the worst-case loss the position can actually take.
 */
export function sizeEntry(bot: BotRow, pend: NonNullable<BotState['pending']>, fill: number, state = NEUTRAL):
  { ok: true; notional: number; stop: number; hard: number; stopDist: number } | { ok: false; why: string } {
  if (!(bot.cash > 0)) return { ok: false, why: 'no cash' }
  const z = entryStops(bot, pend, fill, state)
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
  st.position = {
    symbol: pend.symbol, strategy: pend.strategy, mode: pend.mode, entryTs: t, entryFill: p.fill, qty: p.qty, notional: p.notional,
    initialStop: p.stop, stop: p.stop, hardStop: p.hard,
    restingStop: p.hard, stopOrderId: null,
    highestClose: p.close, highestHigh: p.high, ratcheted: false, barsHeld: 1, riskUsdt: p.qty * p.stopDist,
    maxUnrealizedR: 0, slip: p.slip,
  }
  inc(st.counters, `executed${pend.strategy}`)
  fx.tx.push({
    ts: o.now, bar_time: t, symbol: pend.symbol, action: 'BUY', strategy: pend.strategy, price: p.fill, qty: p.qty, notional: p.notional, fee: p.fee,
    pnl: null, pnl_pct: null, r_multiple: null, exit_reason: null, cash_after: bot.cash, order_ref: p.orderRef ?? null,
  })
  note(fx, o, true, 'buy', M.msgBuy(bot, pend.symbol, pend.strategy, p.fill, p.qty, p.notional, p.stop, p.hard, bot.cash, t), pend.strategy)
  dayLine(st, `${hhmm(t)} BUY ${pend.symbol} ${M.strat(pend.strategy)} @ ${M.px(p.fill)} (${M.fmt(p.notional)} USDT)`)
}

function fillEntry(bot: BotRow, st: BotState, fx: Fx, o: StepOpts, t: number, row: Row | undefined) {
  const pend = st.pending!
  st.pending = null
  if (!row || !Number.isFinite(row.open) || row.open <= 0) return rejectEntry(bot, st, fx, o, t, pend, 'no candle for the fill bar; entry dropped')
  const slip = pend.slip ?? slipFor(pend.symbol, row.volumeUsdMedian)
  const fill = row.open * (1 + slip)
  const z = sizeEntry(bot, pend, fill, st.regime.state)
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
  // Same capped stops as the simulated path. The pre-buy sizeEntry() check already ran at the reference price;
  // the cost gate is a pre-trade filter on the standard ATR stop and is not involved here.
  const z = entryStops(bot, pend, fill, st.regime.state)
  const sp = pend.strategy === 'B'
    ? bStopParams(st.regime.state, pend.mode ?? 'R')
    : { stopAtr: P.A.stopAtr, hardStopAtr: P.A.hardStopAtr }
  const stop = z.ok ? z.stop : fill - sp.stopAtr * pend.atr!
  const hard = z.ok ? z.hard : fill - sp.hardStopAtr * pend.atr!
  const stopDist = z.ok ? z.stopDist : (fill - hard) + fill * slip * P.stopSlipMult
  openPosition(bot, st, fx, o, t, pend, { fill, notional: real.usdt, qty: real.qty, fee: real.feeUsdt, stop, hard, stopDist, high: fill, close: fill, slip, orderRef: real.orderRef })
}

function manage(bot: BotRow, st: BotState, fx: Fx, o: StepOpts, i: number, t: number, row: Row | undefined) {
  const pos = st.position!
  // Strategy-specific management. A keeps the 1h Donchian stop model. B is faster by design: shorter holds,
  // tighter regime trail, and an earlier stagnation exit.
  const isB = pos.strategy === 'B'
  const bsp = isB ? bStopParams(st.regime.state, pos.mode ?? 'R') : null
  const trailAtr = bsp ? bsp.trailAtr : P.A.trailAtr
  const maxHoldBars = bsp ? bsp.maxHoldBars : P.maxHoldBars
  const beCfg = isB ? P.B.breakeven : P.A.breakeven
  const stagnationBars = isB ? bRegime(st.regime.state).stagnationBars : P.A.stagnationBars
  const stagnationMinR = isB ? P.B.stagnationMinR : P.A.stagnationMinR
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
    if (pos.barsHeld >= maxHoldBars) closePosition(bot, st, fx, o, i, t, c * (1 - pos.slip), 'TIME')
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
    ? pos.highestHigh >= pos.entryFill + beCfg.tpArmFraction * (tp - pos.entryFill)
    : pos.maxUnrealizedR >= beCfg.atR)
  const be = beArmed ? breakevenPrice(pos) + beCfg.bufferAtr * atr : null

  const trail = pos.highestClose - trailAtr * atr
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

  // 3. kill switch, time cap, regime tightening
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
  if (pos.barsHeld >= maxHoldBars) { closePosition(bot, st, fx, o, i, t, c * (1 - pos.slip), 'TIME'); return }
  if (P.regime.tightenOnBear && st.regime.state === BEAR && !bot.no_trailing) {
    const rs = c - P.regime.tightenAtrMult * atr
    if (Number.isFinite(rs) && rs > pos.stop) {
      pos.stop = rs
      pos.ratcheted = pos.stop > pos.initialStop
    }
  }
  // 4. stagnation: free the slot if the trade never reached the strategy's minimum R by its deadline
  if (pos.barsHeld >= stagnationBars && pos.maxUnrealizedR < stagnationMinR) {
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

  // 2. regime (every bar). Needs >= 4 dataOk symbols and the BTC anchor; otherwise the state is left unchanged.
  if (live.length >= P.minSymbolsCrossSection) {
    const anchor = rows.get(P.regimeAnchor)
    if (anchor && anchor.dataOk) {
      const breadth = live.filter((r) => r.close > r.ema200).length / live.length
      const before = st.regime.state
      if (regimeUpdate(st.regime, anchor.close > anchor.ema200, breadth)) {
        fx.events.push({ ts: o.now, kind: 'regime_change', symbol: null, detail: `${regimeName(before)} -> ${regimeName(st.regime.state)} (breadth ${(breadth * 100).toFixed(0)}%)` })
        dayLine(st, `${hhmm(t)} regime ${regimeName(before)} -> ${regimeName(st.regime.state)}`)
      }
    }
  }
  // 3. pause expiry, cooldown, rolling-window pruning
  if (st.pauseUntil != null && i >= st.pauseUntil) { st.pauseUntil = null; st.peak = bot.cash }
  if (st.cooldown > 0) st.cooldown--
  st.closedR = st.closedR.filter((x) => x.bar > i - P.lossWindowBars)
  for (const k of Object.keys(st.blockNotified)) if (i - st.blockNotified[k]! >= BLOCK_DEDUPE_BARS) delete st.blockNotified[k]

  // live: a sell that is still waiting for execution blocks everything else (src/live.ts retries it)
  if (o.live && st.exitNow) return

  // 4. pending order resolved at this bar's open
  if (st.pending) {
    const pend = st.pending
    if (pend.kind === 'entry') {
      if (o.live) { // live entries are executed by src/live.ts at the real open; one that is still pending now has expired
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
  // 5. manage the open position on its own symbol
  if (st.position) manage(bot, st, fx, o, i, t, rows.get(st.position.symbol))
  if (st.position || st.pending) return

  // 6. flat and nothing pending: scan the whole tracked universe
  scan(bot, st, rows, live, i, t, fx, o)
}

function scan(bot: BotRow, st: BotState, rows: Map<string, Row>, live: Row[], i: number, t: number, fx: Fx, o: StepOpts) {
  const strat: Strat = bot.strategy === 'B' ? 'B' : 'A'
  const hasSignal = (r: Row) => (strat === 'B' ? r.signalB !== 0 : r.signalA)
  for (const r of live) if (hasSignal(r)) st.day.signals[strat]++
  const weekR = st.closedR.reduce((a, x) => a + x.r, 0)
  const degraded: Record<Strat, boolean> = { A: st.frozenUntil.A > i, B: st.frozenUntil.B > i }
  const block: BlockReason | null =
    st.pauseUntil != null ? 'drawdown_pause'
      // A's no_cooldown skips the counter entirely. B keeps its short loss cooldown even with no_cooldown on.
      : st.cooldown > 0 && (strat === 'B' || !bot.no_cooldown) ? 'cooldown'
        : weekR <= P.lossFloorR ? 'rolling_loss_cap'
          : degraded[strat] ? 'strategy_degraded' : null
  const reg = P.regime.table[st.regime.state]!
  const blocked: Blocked[] = []

  // A is disabled in regimes that forbid entries. B deliberately trades in BEAR too (Mode R primary, Mode E
  // only for strong relative strength) — its regime thresholds, not an allow flag, control the risk.
  if (block || (strat === 'A' && !reg.allowEntries)) {
    const why = block ?? 'cooldown'
    for (const r of live) if (hasSignal(r)) blocked.push({ symbol: r.symbol, strategy: strat, reason: why, detail: '' })
    report(bot, st, blocked, i, t, fx, o)
    return
  }

  const rs = crossSection(new Map(live.map((r) => [r.symbol, r.relReturn])))
  const anchor = rows.get(P.regimeAnchor)
  const btcOk = !!(anchor && anchor.dataOk && (anchor.rsi14 > P.B.btcRsiFloor || anchor.close > anchor.ema50))
  const picks: Pick[] = []
  for (const r of live) {
    const e = evaluateSymbol(strat, r, rs.get(r.symbol) ?? 0.5, degraded, { state: st.regime.state, universeSize: live.length, btcOk, enforceMinScore: !o.allowLowScore })
    blocked.push(...e.blocked)
    if (e.pick) picks.push(e.pick)
  }
  picks.sort(rankCmp)
  const best = picks[0]
  for (const p of picks.slice(1)) blocked.push({ symbol: p.symbol, strategy: p.strategy, reason: 'slot_taken', detail: `${best!.symbol} ${M.strat(best!.strategy)} scored ${best!.score.toFixed(2)} vs ${p.score.toFixed(2)}` })
  if (best) {
    st.pending = { kind: 'entry', symbol: best.symbol, strategy: best.strategy, mode: best.mode, queuedBar: i, score: best.score, atr: best.atr, stopAtr: best.stopAtr, slip: best.slip }
    inc(st.counters, `queued${strat}`)
    fx.events.push({ ts: o.now, kind: 'entry_queued', symbol: best.symbol, detail: `${M.strat(best.strategy)} score ${best.score.toFixed(3)}` })
    const rank = picks.length > 1 ? `Best of ${picks.length} candidates` : 'Only candidate'
    note(fx, o, false, 'entry_queued', M.msgEntryQueued(bot, best.symbol, best.strategy, best.score, regimeName(st.regime.state), rank, t, best.minScore), best.strategy)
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
  const rg = regimeName(st.regime.state)
  fx.events.push({ ts: o.now, kind: 'blocked', symbol: null, detail: fresh.slice(0, 10).map((b) => `${b.symbol} ${b.strategy} ${b.reason}`).join('; ') })
  note(fx, o, false, 'blocked', M.msgBlocked(bot, fresh, rg, t))
}

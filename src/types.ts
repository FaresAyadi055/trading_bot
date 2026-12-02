import type { Strat } from './params'
import type { TrailState } from './trail'
export type { Strat }
/** Any Binance spot USDT pair, e.g. "BTCUSDT", "PEPEUSDT". */
export type Symbol = string
export interface Candle { t: number; o: number; h: number; l: number; c: number; v: number }

/** Stop model per bot: the classic 1h ATR trail, or the 1s dynamic range trail (bot/TRAIL_PLAN.md). */
export type TrailMode = 'classic' | 'dynamic'

export interface Position {
  symbol: Symbol
  strategy: Strat
  entryTs: number          // open time of the bar the order filled on
  entryFill: number
  qty: number
  notional: number         // USDT spent (cost basis, fee included)
  initialStop: number      // classic: entry - 3.0 ATR14; dynamic: entry - 2.0 ATR14 (B0)
  stop: number             // current trail stop (never loosened)
  hardStop: number         // classic: entry - 3.5 ATR14; dynamic: the initial 2 ATR stop
  restingStop: number      // level resting on Binance (classic: max(hardStop, stop - 0.75 ATR); dynamic: trail.s)
  stopOrderId?: string | null
  stopOrderPlaced?: number // stop price of the order currently resting on the exchange
  highestClose: number
  highestHigh: number
  ratcheted: boolean
  barsHeld: number
  riskUsdt: number         // qty * worst-case stop distance (stop + stop slippage)
  maxUnrealizedR: number   // best unrealized R seen, for the stagnation exit
  slip: number             // entry/exit slippage used by the simulated path
  /** Dynamic mode only: the 1s trail state (persisted path-dependent fields). */
  trail?: TrailState
  /** Dynamic mode only: ATR14 frozen at entry (also used when switching modes mid-trade). */
  atrAtEntry?: number
}

export interface PendingOrder {
  kind: 'entry' | 'exit'
  symbol: Symbol
  strategy: Strat
  queuedBar: number        // absolute bar index of the decision bar
  // entry only (frozen at the signal bar)
  score?: number; atr?: number; stopAtr?: number; slip?: number
}

export interface RegimeRec { state: 0 | 1 | 2; pending: number | null; count: number }

/** Per-day (BARS_PER_DAY bars) accumulator, flushed into the Telegram daily summary and then reset. */
export interface DayLog {
  startBar: number                         // absolute bar index of the first bar of the accumulation
  lines: string[]                          // human-readable actions (capped)
  signals: { A: number }
  blocked: Record<string, number>          // reason -> count of blocked signals
  trades: number; pnl: number
}

/** Everything the bot must remember between bars. One JSON row per bot (table bot_state). */
export interface BotState {
  position: Position | null
  pending: PendingOrder | null
  peak: number                             // peak of realised cash (drawdown pause reference)
  pauseUntil: number | null                // bar index; entries blocked while set
  cooldown: number
  consecutiveLosses: number
  frozenUntil: { A: number }               // bar index until which the strategy is degraded
  rHistory: { A: number[] }                // last `degradeWindow` R
  closedR: { bar: number; r: number }[]    // trades closed within the rolling loss window
  regime: RegimeRec
  counters: Record<string, number>
  day: DayLog
  blockNotified: Record<string, number>    // `${symbol}:${strat}:${reason}` -> bar index (alert de-duplication)
  /** Live mode only: the engine decided to sell the open position at market; src/live.ts executes it (and retries until done). */
  exitNow?: { reason: string; bar: number; t: number }
}

export interface BotRow {
  id: string
  name: string
  assets: Symbol[]                          // snapshot of the dynamic universe (plus a held symbol)
  initial_capital: number
  cash: number
  /** Optional take-profit threshold as a percentage of the entry capital (e.g. 20 = +20%); null/0 = off. */
  tp_pct: number | null
  /** Optional: once maxUnrealizedR reaches P.A.breakeven.atR, floor both stops at net breakeven + the ATR buffer. */
  breakeven: boolean
  /** 1 = skip the post-exit cooldown; new entries are not blocked after a stop or a losing streak. */
  no_cooldown: boolean
  /** Stop model: classic 1h ATR trail, or the 1s dynamic range trail. New bots default to dynamic. */
  trail_mode: TrailMode
  status: 'active' | 'inactive'
  pending_action: PendingAction[]
  created_at: number
  updated_at: number
}

export type PendingAction =
  | { type: 'deactivate'; requestedAt: number }
  | { type: 'delete'; requestedAt: number }
  | { type: 'set_capital'; capital: number; requestedAt: number }

export interface TxRow {
  ts: number; bar_time: number | null; symbol: string | null; action: 'BUY' | 'SELL' | 'CAPITAL'
  strategy: string | null; price: number | null; qty: number | null; notional: number | null; fee: number | null
  pnl: number | null; pnl_pct: number | null; r_multiple: number | null; exit_reason: string | null; cash_after: number
  /** Exchange order reference (spot orderId) of the real fill. Absent for simulated fills. */
  order_ref?: string | null
}
export interface EvRow { ts: number; kind: string; symbol: string | null; detail: string }
/** A Telegram message composed at event time and persisted in the outbox in the same transaction. */
export interface Note { kind: string; strategy?: string | null; text: string }
export interface Fx { tx: TxRow[]; events: EvRow[]; notes: Note[] }
export const newFx = (): Fx => ({ tx: [], events: [], notes: [] })

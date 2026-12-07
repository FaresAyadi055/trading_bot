import type { BMode, Strat } from './params'
export type { BMode, Strat }
/** Any Binance spot USDT pair, e.g. "BTCUSDT", "PEPEUSDT". */
export type Symbol = string
export interface Candle { t: number; o: number; h: number; l: number; c: number; v: number }

export interface Position {
  symbol: Symbol
  strategy: Strat
  /** Strategy B only: which entry mode opened the trade (drives stops / trail / time stop). */
  mode?: BMode
  entryTs: number          // open time of the bar the order filled on
  entryFill: number
  qty: number
  notional: number         // USDT spent (cost basis, fee included)
  initialStop: number      // entry - 2.0 ATR14 (capped by the take-profit when one is set)
  stop: number             // current trail stop (never loosened)
  hardStop: number         // entry - 2.0 ATR14 (capped by the take-profit when one is set)
  restingStop: number      // level resting on Binance: max(hardStop, stop)
  stopOrderId?: string | null
  stopOrderPlaced?: number // stop price of the order currently resting on the exchange
  highestClose: number
  highestHigh: number
  ratcheted: boolean
  barsHeld: number
  riskUsdt: number         // qty * worst-case stop distance (stop + stop slippage)
  maxUnrealizedR: number   // best unrealized R seen, for the stagnation exit
  slip: number             // entry/exit slippage used by the simulated path
}

export interface PendingOrder {
  kind: 'entry' | 'exit'
  symbol: Symbol
  strategy: Strat
  /** Strategy B only: entry mode frozen at the signal bar. */
  mode?: BMode
  queuedBar: number        // absolute bar index of the decision bar
  // entry only (frozen at the signal bar)
  score?: number; atr?: number; stopAtr?: number; slip?: number
}

export interface RegimeRec { state: 0 | 1 | 2; pending: number | null; count: number }

/** Per-day (BARS_PER_DAY bars) accumulator, flushed into the Telegram daily summary and then reset. */
export interface DayLog {
  startBar: number                         // absolute bar index of the first bar of the accumulation
  lines: string[]                          // human-readable actions (capped)
  signals: { A: number; B: number }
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
  frozenUntil: { A: number; B: number }    // bar index until which the strategy is degraded
  rHistory: { A: number[]; B: number[] }   // last `degradeWindow` R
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
  /** Which strategy this bot runs: A = Donchian, B = Bollinger rebound/expansion (test mode only). */
  strategy: Strat
  assets: Symbol[]                          // snapshot of the dynamic universe (plus a held symbol)
  initial_capital: number
  cash: number
  /** Optional take-profit threshold as a percentage of the entry capital (e.g. 20 = +20%); null/0 = off. */
  tp_pct: number | null
  /** Optional: once maxUnrealizedR reaches P.A.breakeven.atR, floor both stops at net breakeven + the ATR buffer. */
  breakeven: boolean
  /** 1 = keep the stop at its initial level instead of trailing it; the breakeven floor still applies. */
  no_trailing: boolean
  /** 1 = skip the post-exit cooldown; new entries are not blocked after a stop or a losing streak. */
  no_cooldown: boolean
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

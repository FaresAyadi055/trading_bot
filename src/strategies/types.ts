import type { Row, Series } from '../features'
import type { StrategyId } from '../types'

/** BTC market context passed to strategies that need a market-wide gate. */
export interface MarketContext {
  /** BTCUSDT feature series. */
  series: Series
  /** Index of the evaluated bar in `series`. */
  index: number
}

/** Read-only context passed to a strategy on each closed bar. */
export interface StrategyContext {
  /** The feature row of the symbol being evaluated. */
  row: Row
  /** Every row the bot can see on this bar (the full universe when flat, the held symbol in a trade). */
  universe: readonly Row[]
  /** Full feature series of `row.symbol` (history is required by the Bollinger strategies). */
  series?: Series
  /** Index of `row` inside `series`. */
  index?: number
  /** BTC regime data; null when BTC candles are unavailable. */
  market?: MarketContext | null
}

/** A stop-entry trigger: the engine fills at `max(open, trigger)` while the order is valid. */
export interface StrategyEntry {
  /** Buy-stop level (the trigger bar's high plus one small tick). */
  trigger: number
  /** Number of bars the trigger stays valid after the signal bar. Defaults to 2. */
  validBars?: number
}

/** What a strategy returns when it wants an entry, or a filter rejection worth reporting. */
export interface StrategySignal {
  /** Ranking score for the single bot slot; higher wins. Defaults to 0. */
  score?: number
  /** ATR multiple for the initial stop. Defaults to P.risk.stopAtr. */
  stopAtr?: number
  /** Optional human-readable reason, stored in the entry event. */
  detail?: string
  /** Optional buy-stop trigger. Without it the entry fills at the next bar open. */
  entry?: StrategyEntry
  /** The setup matched but a risk filter rejected it; reported as a blocked trade. */
  blocked?: { reason: BlockReason; detail: string }
}

/**
 * A pluggable strategy. Implementations must be pure: no DB, no network, no mutation of `ctx`.
 * Add one with `registerStrategy()` in `src/strategies/index.ts`.
 */
export interface Strategy {
  /** Stable id persisted in transactions and bot state, e.g. "my-strategy". */
  id: StrategyId
  /** Display name used by the dashboard and Telegram messages. */
  name: string
  /** True when the strategy needs the BTC market context (its bot then pulls BTCUSDT too). */
  requiresMarket?: boolean
  /** Return a signal for one symbol, or null. */
  evaluate(ctx: StrategyContext): StrategySignal | null
}

export type BlockReason =
  | 'cost_gate' | 'slot_taken' | 'min_notional' | 'drawdown_pause' | 'cooldown' | 'rolling_loss_cap'
  | 'entry_expired' | 'capital_guard' | 'exec_failed'

export interface Blocked { symbol: string; strategy: StrategyId; reason: BlockReason; detail: string }

/** A candidate selected from the bot's strategy, before it is queued for the next bar. */
export interface StrategyPick {
  symbol: string
  strategy: StrategyId
  score: number
  stopAtr: number
  atr: number
  slip: number
  volumeUsdMedian: number
  trigger?: number
  validBars?: number
}

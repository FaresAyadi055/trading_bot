import type { Row } from '../features'
import type { StrategyId } from '../types'

/** Read-only context passed to a strategy on each closed bar. */
export interface StrategyContext {
  /** The feature row of the symbol being evaluated. */
  row: Row
  /** Every row the bot can see on this bar (the full universe when flat, the held symbol in a trade). */
  universe: readonly Row[]
}

/** What a strategy returns when it wants an entry. */
export interface StrategySignal {
  /** Ranking score for the single bot slot; higher wins. Defaults to 0. */
  score?: number
  /** ATR multiple for the initial stop. Defaults to P.risk.stopAtr. */
  stopAtr?: number
  /** Optional human-readable reason, stored in the entry event. */
  detail?: string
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
  /** Return a signal for one symbol, or null. */
  evaluate(ctx: StrategyContext): StrategySignal | null
}

export type BlockReason =
  | 'slot_taken' | 'min_notional' | 'drawdown_pause' | 'cooldown' | 'rolling_loss_cap'
  | 'entry_expired' | 'capital_guard' | 'exec_failed'

export interface Blocked { symbol: string; strategy: StrategyId; reason: BlockReason; detail: string }

/** A candidate selected from the registered strategies, before it is queued for the next bar. */
export interface StrategyPick {
  symbol: string
  strategy: StrategyId
  score: number
  stopAtr: number
  atr: number
  slip: number
  volumeUsdMedian: number
}

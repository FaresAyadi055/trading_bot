// Strategy registry. A bot runs exactly one registered strategy, chosen when it is created/edited.
//
// To add a strategy:
//   1. create `src/strategies/my-strategy.ts` exporting a `Strategy` object;
//   2. import it here and call `registerStrategy(myStrategy)`.
//
// To remove it, delete the import/registration (or call `unregisterStrategy('my-strategy')`). Persisted positions
// and trades keep the id, so the dashboard still names them even after the strategy is removed.
import type { Strategy } from './types'
import { donchianStrategy } from './donchian'
import { bollingerSqueezeStrategy } from './bollinger-squeeze'
import { bollingerReclaimStrategy } from './bollinger-reclaim'

export type { Strategy, StrategyContext, StrategySignal, StrategyEntry, MarketContext, BlockReason, Blocked, StrategyPick } from './types'

const registry = new Map<string, Strategy>()

/** Add (or replace) one strategy. Returns an unregister function. */
export function registerStrategy(strategy: Strategy): () => void {
  if (!strategy.id) throw new Error('strategy id must not be empty')
  registry.set(strategy.id, strategy)
  return () => { if (registry.get(strategy.id) === strategy) registry.delete(strategy.id) }
}

/** Add several strategies at once. */
export function registerStrategies(list: readonly Strategy[]): void {
  for (const s of list) registerStrategy(s)
}

export function unregisterStrategy(id: string): boolean {
  return registry.delete(id)
}

export function getStrategy(id: string): Strategy | undefined {
  return registry.get(id)
}

/** Registered strategies in registration order. */
export function strategies(): Strategy[] {
  return [...registry.values()]
}

/** Display name for a persisted strategy id; falls back to the id when the strategy was removed. */
export function strategyName(id: string | null | undefined): string | undefined {
  return id ? registry.get(id)?.name ?? id : undefined
}

/** `{ id: name }` for `/api/status` and the dashboard. */
export function strategyCatalog(): Record<string, string> {
  return Object.fromEntries(strategies().map((s) => [s.id, s.name]))
}

registerStrategies([donchianStrategy, bollingerSqueezeStrategy, bollingerReclaimStrategy])

// Pure strategy logic: score, per-symbol pick, cross-section and the regime engine (BOT_SPEC §7, §8).
import { BEAR, BULL, NEUTRAL, P, STATE_NAME, bRegime, bStopParams, slipFor, type BMode, type Strat } from './params'
import type { Row } from './features'
import type { RegimeRec } from './types'

export const clip01 = (x: number) => (Number.isFinite(x) ? Math.max(0, Math.min(1, x)) : 0)

/** rsPct = (count(rel_j <= rel_i) - 1) / (N - 1); 0.5 when N == 1. Non-finite returns are ignored. */
export function crossSection(rel: Map<string, number>): Map<string, number> {
  const vals = [...rel.entries()].filter(([, v]) => Number.isFinite(v))
  const n = vals.length
  const out = new Map<string, number>()
  for (const [k, v] of rel) out.set(k, n < 2 ? 0.5 : (vals.filter(([, o]) => o <= v).length - 1) / (n - 1))
  return out
}

/** Strategy B mode R: how deep the washout undercut the lower band, blended with the RSI oversold level. */
function washoutScore(row: Row): number {
  const depth = row.atr14 > 0 ? clip01((row.bbLower - row.bWashoutLow) / (0.75 * row.atr14)) : 0
  const rsi = clip01((50 - row.rsi14Prev) / 20) // 50 -> 0, 30 -> 1
  return clip01(0.6 * depth + 0.4 * rsi)
}

/** Strategy B mode E: bandwidth expansion + distance above the upper band + a prior squeeze. */
function expansionScore(row: Row): number {
  const ratio = row.bbWidthSma20 > 0 ? row.bbWidth / row.bbWidthSma20 - 1 : 0
  const expansion = clip01(ratio / (P.B.expansionMult - 1))
  const breakStrength = row.atr14 > 0 ? clip01((row.close - row.bbUpper) / row.atr14) : 0
  const squeeze = row.bSqueeze ? 1 : 0
  return clip01(0.5 * expansion + 0.3 * breakStrength + 0.2 * squeeze)
}

/**
 * Weighted score. A is the Donchian breakout score (its breakout term peaks at ~1 ATR and then declines).
 * B has two modes: R (washout reclaim) and E (squeeze/upper-band expansion).
 */
export function scoreStrategy(strategy: Strat, row: Row, rsPct: number, mode: BMode = 'R'): number {
  const s = P.score
  const volume = clip01((row.volRatio - 1) / (s.volumeCapRatio - 1))
  const relStrength = clip01(rsPct)
  let comp: Record<string, number>
  let w: Record<string, number>
  if (strategy === 'B') {
    const volatility = clip01(row.atrPctPctl)
    comp = mode === 'E'
      ? { expansion: expansionScore(row), volume, volatility, relStrength }
      : { washout: washoutScore(row), volume, volatility, relStrength }
    w = mode === 'E' ? P.B.weightsE : P.B.weightsR
  } else {
    const over = ((row.close - row.donchian40) / row.atr14) / s.breakoutCapAtr
    comp = {
      breakout: clip01(over) * (over > 1 ? Math.max(0, 1 - (over - 1) * 0.35) : 1),
      volume,
      efficiency: clip01(row.persistenceEr),
      relStrength,
    }
    w = s.weights[strategy]
  }
  let num = 0, den = 0
  for (const k of Object.keys(w)) { num += w[k]! * comp[k]!; den += w[k]! }
  return den > 0 ? num / den : 0
}

/** Minimum score a signal must reach: the per-regime value plus the optional universe-size adjustment (A). */
export function effectiveMinScore(state: number, universeSize: number): number {
  let base = P.regime.table[state]!.minScore
  const adj = P.regime.universeSizeAdjust
  if (adj.enabled && universeSize > adj.reference) base += Math.min(adj.maxAdd, adj.addPerDoubling * Math.log2(universeSize / adj.reference))
  return Math.min(1, base)
}

/** B's minimum score is regime- and mode-specific (BEAR is deliberately stricter). */
export const effectiveMinScoreB = (state: number, mode: BMode): number =>
  mode === 'E' ? bRegime(state).minScoreE : bRegime(state).minScoreR

export type BlockReason =
  | 'score_below_min' | 'strategy_degraded' | 'cost_gate' | 'b_filter'
  | 'slot_taken' | 'min_notional' | 'drawdown_pause' | 'cooldown' | 'rolling_loss_cap'
  | 'entry_expired' | 'capital_guard' | 'exec_failed'
export interface Blocked { symbol: string; strategy: Strat; reason: BlockReason; detail: string }
export interface Pick {
  symbol: string; strategy: Strat; score: number; stopAtr: number; costInR: number; targetCostMultiple: number
  atr: number; volumeUsdMedian: number; slip: number
  /** Strategy B only: which entry mode was chosen. */
  mode?: BMode
  /** Strategy A: the regime minimum the score was measured against (reported even when not enforced). */
  minScore?: number
}

const f2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : 'n/a')

export interface CostMetrics {
  slip: number
  /** Round-trip fee + entry/exit slippage as a fraction of notional. */
  roundTrip: number
  /** Worst-case stop distance as a fraction of price (hard stop + stop slippage). */
  stopDistFrac: number
  /** Round-trip cost as a fraction of the budgeted risk (R). */
  costInR: number
  targetCostMultiple: number
}

/**
 * Cost gate inputs. `stopDistFrac` must match `sizeEntry()`: the worst-case price risk plus
 * price × slip × stopSlipMult, divided by price. The price risk is hardStopAtr × ATR (per strategy).
 * ATR is in price units, so the division by close is required to make cost and risk comparable.
 * The gate deliberately ignores any take-profit: it measures the strategy's standard ATR stop, so a bot's TP
 * choice cannot make the gate looser (a TP only caps the stop; see `entryStops` in the engine).
 */
export function costMetrics(row: { symbol: string; close: number; atr14: number; volumeUsdMedian: number }, hardStopAtr = P.A.hardStopAtr): CostMetrics {
  const slip = slipFor(row.symbol, Number.isFinite(row.volumeUsdMedian) ? row.volumeUsdMedian : 0)
  const roundTrip = 2 * P.fee + slip * (1 + P.stopSlipMult)
  const valid = row.close > 0 && Number.isFinite(row.close)
  const priceRisk = valid ? (hardStopAtr * row.atr14) / row.close : 0
  const stopDistFrac = valid ? priceRisk + slip * P.stopSlipMult : 0
  const costInR = stopDistFrac > 0 ? roundTrip / stopDistFrac : Infinity
  const targetCostMultiple = Number.isFinite(costInR) && costInR > 0 ? 1 / costInR : 0
  return { slip, roundTrip, stopDistFrac, costInR, targetCostMultiple }
}

/**
 * B's hard volume / volatility / structure filter. Returns a human-readable reason when the signal must be
 * dropped before scoring. The regime tables are the only source of thresholds.
 */
function bFilter(row: Row, state: number, mode: BMode, rsPct: number, btcOk: boolean): string | null {
  const r = bRegime(state)
  const usd = Number.isFinite(row.volumeUsdMedian) ? row.volumeUsdMedian : 0
  if (usd < P.B.minMedianHourlyUsd) return `30d median hourly volume ${f2(usd / 1e3)}k < ${P.B.minMedianHourlyUsd / 1e3}k`
  const volMin = mode === 'E' ? r.volumeMultE : r.volumeMultR
  const volMax = mode === 'E' ? r.volumeCeilE : r.volumeCeilR
  if (!(row.volRatio >= volMin && row.volRatio <= volMax)) return `volume ${f2(row.volRatio)}x outside [${volMin}, ${volMax}]`
  const atrPctl = mode === 'E' ? r.atrPctlE : r.atrPctlR
  if (!(row.atrPctPctl >= atrPctl)) return `ATR percentile ${f2(row.atrPctPctl)} < ${atrPctl}`
  const atrPct = row.close > 0 ? row.atr14 / row.close : 0
  const atrMin = mode === 'E' ? r.atrPctE : r.atrPctR
  if (!(atrPct >= atrMin)) return `ATR ${(atrPct * 100).toFixed(2)}% < ${(atrMin * 100).toFixed(2)}%`
  if (state === BEAR && !btcOk) return 'BTC not stabilized'
  if (mode === 'R') {
    if (r.requireEma200R && !(row.close > row.ema200)) return 'close below EMA200'
    if (!(row.rsi14Prev <= r.rsiWashout || row.bWashoutLow <= row.bbLower)) return 'no RSI/band washout'
  } else {
    if (!(row.close > row.ema200)) return 'close below EMA200'
    if (!(row.bSqueeze || row.bExpansion)) return 'no squeeze/expansion'
    const ext = row.atr14 > 0 ? (row.close - row.bbUpper) / row.atr14 : Infinity
    if (!(ext <= r.extensionAtrE)) return `extended ${f2(ext)} ATR above upper band`
    if (state === BEAR && !(rsPct >= r.rsPctMinE)) return `relative strength ${f2(rsPct)} < ${r.rsPctMinE}`
  }
  return null
}

export interface EvalOpts {
  /** BULL/NEUTRAL/BEAR regime (B's thresholds and A's minimum score depend on it). */
  state: number
  /** The bot's tracked universe size, for A's optional score adjustment. */
  universeSize?: number
  /** BEAR only: BTC 1h RSI14 > floor or close > EMA(fast). B's stabilization guard. */
  btcOk?: boolean
  /** Test/paper mode: A's regime minimum is reported but not enforced, so the trade is still allowed. */
  enforceMinScore?: boolean
}

/** Best eligible strategy for one symbol (or none) plus every signal that a filter rejected. */
export function evaluateSymbol(strategy: Strat, row: Row, rsPct: number, degraded: Record<Strat, boolean>, opts: EvalOpts): { pick: Pick | null; blocked: Blocked[] } {
  const blocked: Blocked[] = []
  const state = opts.state

  if (strategy === 'A') {
    if (!row.signalA) return { pick: null, blocked }
    const minScore = effectiveMinScore(state, opts.universeSize ?? 1)
    const score = scoreStrategy('A', row, rsPct)
    if (degraded.A) {
      blocked.push({ symbol: row.symbol, strategy: 'A', reason: 'strategy_degraded', detail: 'Donchian is frozen after a losing streak' })
      return { pick: null, blocked }
    }
    if (opts.enforceMinScore !== false && !(score >= minScore)) {
      blocked.push({ symbol: row.symbol, strategy: 'A', reason: 'score_below_min', detail: `score ${f2(score)} < min ${f2(minScore)}` })
      return { pick: null, blocked }
    }
    const { slip, costInR, targetCostMultiple } = costMetrics(row)
    if (!(costInR <= P.maxCostInR)) {
      blocked.push({ symbol: row.symbol, strategy: 'A', reason: 'cost_gate', detail: `cost ${costInR.toFixed(4)}R > ${P.maxCostInR}R` })
      return { pick: null, blocked }
    }
    // `targetCostMultiple` (1R / round-trip cost) is derived from `costInR`; the cost gate above is the
    // single source of truth. A separate edge gate used to duplicate it with a weaker threshold.
    return { pick: { symbol: row.symbol, strategy: 'A', score, minScore, stopAtr: P.A.stopAtr, costInR, targetCostMultiple, atr: row.atr14, volumeUsdMedian: Number.isFinite(row.volumeUsdMedian) ? row.volumeUsdMedian : 0, slip }, blocked }
  }

  // ---- strategy B ----
  if (!row.signalB) return { pick: null, blocked }
  const mode: BMode = row.signalB === 2 ? 'E' : 'R'
  if (degraded.B) {
    blocked.push({ symbol: row.symbol, strategy: 'B', reason: 'strategy_degraded', detail: 'Bollinger is frozen after a losing streak' })
    return { pick: null, blocked }
  }
  const why = bFilter(row, state, mode, rsPct, opts.btcOk !== false)
  if (why) {
    blocked.push({ symbol: row.symbol, strategy: 'B', reason: 'b_filter', detail: `${mode}: ${why}` })
    return { pick: null, blocked }
  }
  const minScore = effectiveMinScoreB(state, mode)
  const score = scoreStrategy('B', row, rsPct, mode)
  if (!(score >= minScore)) {
    blocked.push({ symbol: row.symbol, strategy: 'B', reason: 'score_below_min', detail: `${mode} score ${f2(score)} < min ${f2(minScore)}` })
    return { pick: null, blocked }
  }
  const stops = bStopParams(state, mode)
  const { slip, costInR, targetCostMultiple } = costMetrics(row, stops.hardStopAtr)
  if (!(costInR <= P.maxCostInR)) {
    blocked.push({ symbol: row.symbol, strategy: 'B', reason: 'cost_gate', detail: `${mode} cost ${costInR.toFixed(4)}R > ${P.maxCostInR}R` })
    return { pick: null, blocked }
  }
  return { pick: { symbol: row.symbol, strategy: 'B', score, stopAtr: stops.stopAtr, costInR, targetCostMultiple, atr: row.atr14, volumeUsdMedian: Number.isFinite(row.volumeUsdMedian) ? row.volumeUsdMedian : 0, slip, mode }, blocked }
}

/** Slot ranking: sort by (-score, -volumeUsdMedian, symbol). */
export const rankCmp = (a: Pick, b: Pick) => b.score - a.score || b.volumeUsdMedian - a.volumeUsdMedian || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0)

// ---------------------------------------------------------------- regime
export function regimeTarget(cur: number, btcAbove: boolean, breadth: number): number {
  const r = P.regime
  if (cur === BULL) {
    if (btcAbove && breadth >= r.bullExit) return BULL
    return !btcAbove && breadth <= r.bearEnter ? BEAR : NEUTRAL
  }
  if (cur === BEAR) {
    if (!btcAbove && breadth < r.bearExit) return BEAR
    return btcAbove && breadth >= r.bullEnter ? BULL : NEUTRAL
  }
  if (btcAbove && breadth >= r.bullEnter) return BULL
  if (!btcAbove && breadth <= r.bearEnter) return BEAR
  return NEUTRAL
}

/** Applies one bar's evidence; a switch needs `confirmBars` consecutive bars. Returns true if the state changed. */
export function regimeUpdate(rg: RegimeRec, btcAbove: boolean, breadth: number): boolean {
  const target = regimeTarget(rg.state, btcAbove, breadth)
  if (target === rg.state) { rg.pending = null; rg.count = 0; return false }
  rg.count = rg.pending === target ? rg.count + 1 : 1
  rg.pending = target
  if (rg.count >= P.regime.confirmBars) { rg.state = target as 0 | 1 | 2; rg.pending = null; rg.count = 0; return true }
  return false
}
export const regimeName = (s: number) => STATE_NAME[s] ?? '?'
export { NEUTRAL }

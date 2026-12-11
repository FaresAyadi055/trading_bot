// Old Donchian-40 / EMA200 breakout, restored as a plug-in and without the regime filter. One position slot,
// long-only. The score ranks assets when several break out on the same bar; there is no regime minimum score.
import { P, slipFor } from '../params'
import type { Strategy, StrategyContext } from './types'

const DONCHIAN = 40
const VOLUME_MULT = 1.5
const VOLUME_CEIL = 5.0
const EXTENSION_ATR = 2.0
const STOP_ATR = P.risk.stopAtr
const MAX_COST_R = 0.525 // fee + slippage must stay below this share of the 2 ATR risk unit
const BREAKOUT_CAP_ATR = 1.0
const VOLUME_CAP_RATIO = 3.0

const clip01 = (x: number) => (Number.isFinite(x) ? Math.max(0, Math.min(1, x)) : 0)

/** Percentile of the symbol's 60-bar relative return inside the visible universe (0..1). */
function relativeStrength(row: StrategyContext['row'], universe: readonly StrategyContext['row'][]): number {
  if (!Number.isFinite(row.relReturn)) return 0.5
  const vals = universe.map((r) => r.relReturn).filter(Number.isFinite).sort((a, b) => a - b)
  if (vals.length < 2) return 0.5
  let le = 0
  for (const v of vals) if (v <= row.relReturn) le++
  return (le - 1) / (vals.length - 1)
}

/** Round-trip cost as a fraction of the worst-case stop distance (hard stop + 5x stop slippage). */
function costInR(row: StrategyContext['row']): number {
  const slip = slipFor(row.symbol, Number.isFinite(row.volumeUsdMedian) ? row.volumeUsdMedian : 0)
  const roundTrip = 2 * P.fee + slip * (1 + P.stopSlipMult)
  const priceRisk = row.close > 0 ? (STOP_ATR * row.atr14) / row.close : 0
  const stopDistFrac = priceRisk + slip * P.stopSlipMult
  return stopDistFrac > 0 ? roundTrip / stopDistFrac : Infinity
}

export const donchianStrategy: Strategy = {
  id: 'donchian',
  name: 'Donchian 40',
  evaluate(ctx) {
    const { row, universe, series, index } = ctx
    if (!row.dataOk || !series || index == null) return null
    const level = series.donchianHigh40[index]!
    if (!(row.close > row.ema200 && row.close > level)) return null
    if (!(row.volRatio > VOLUME_MULT && row.volRatio <= VOLUME_CEIL)) return null
    if (!(row.close <= level + EXTENSION_ATR * row.atr14)) return null

    const cost = costInR(row)
    if (!(cost <= MAX_COST_R)) {
      return { blocked: { reason: 'cost_gate', detail: `cost ${cost.toFixed(3)}R > ${MAX_COST_R}R` } }
    }

    const over = ((row.close - level) / row.atr14) / BREAKOUT_CAP_ATR
    const comp = {
      breakout: clip01(over) * (over > 1 ? Math.max(0, 1 - (over - 1) * 0.35) : 1),
      volume: clip01((row.volRatio - 1) / (VOLUME_CAP_RATIO - 1)),
      efficiency: clip01(row.persistenceEr),
      relStrength: clip01(relativeStrength(row, universe)),
    }
    const score = 0.30 * comp.breakout + 0.20 * comp.volume + 0.25 * comp.efficiency + 0.25 * comp.relStrength
    return {
      score,
      stopAtr: STOP_ATR,
      detail: `breakout ${((row.close - level) / row.atr14).toFixed(2)} ATR over the 40-bar high`,
    }
  },
}

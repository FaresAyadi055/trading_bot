// Bollinger spike and reclaim (mean reversion): a high-volume flush below the lower band that closes back inside
// within three bars. A compressed band is treated as a breakdown, not a liquidity sweep.
import { P } from '../params'
import { btcRegimeOk, clip01 } from './bollinger-common'
import type { Strategy, StrategyContext } from './types'

const FLUSH_LOOKBACK = 3
const FLUSH_ATR = 0.25
const FLUSH_VOLUME_MIN = 2.0
const FLUSH_BW_PCT_MIN = 40
const ROOM_R = 1.0
const SLOPE_LOOKBACK = 24
const SLOPE_MIN_ATR = -1.0
const STOP_ATR = P.risk.stopAtr

/** The most recent flush bar inside the lookback window, or -1. */
function flushBar(ctx: StrategyContext, index: number): number {
  const S = ctx.series!
  for (let j = index; j >= Math.max(0, index - FLUSH_LOOKBACK + 1); j--) {
    if (S.l[j]! < S.bbLower[j]! - FLUSH_ATR * S.atr14[j]! && S.c[j]! < S.bbLower[j]!) return j
  }
  return -1
}

export const bollingerReclaimStrategy: Strategy = {
  id: 'bollinger-reclaim',
  name: 'Bollinger reclaim',
  requiresMarket: true,
  evaluate(ctx) {
    const { row, series, index, market } = ctx
    if (!row.dataOk || !series || index == null || !btcRegimeOk(market)) return null
    if (index < 121) return null

    const lower = series.bbLower[index]!, mid = series.bbMid[index]!, atr = row.atr14
    // 2. Reclaim: close back inside the band, green, and %B rising.
    if (!(row.close > lower && row.close > row.open)) return null
    if (!(series.pctB[index]! > series.pctB[index - 1]!)) return null

    // 1. Flush below the lower band within the last three bars.
    const flush = flushBar(ctx, index)
    if (flush < 0) return null
    // 3. Capitulation volume on the flush bar.
    if (!(series.volRel24[flush]! >= FLUSH_VOLUME_MIN)) return null
    // 4. Not a squeeze: a flush from a compressed band is a breakdown.
    if (!(series.bbBwPct[flush]! >= FLUSH_BW_PCT_MIN)) return null
    // 5. Context: above EMA200, or at least the mid-band is not steeply falling over 24 bars.
    const midSlope = index >= SLOPE_LOOKBACK ? mid - series.bbMid[index - SLOPE_LOOKBACK]! : 0
    if (!(row.close > row.ema200 || midSlope >= SLOPE_MIN_ATR * atr)) return null
    // 6. Room to run: the mid-band (the natural magnet) must be at least 1R above the entry reference.
    const room = mid - row.close
    if (!(room >= ROOM_R * STOP_ATR * atr)) return null

    const reclaimStrength = clip01((row.close - lower) / (series.bbUpper[index]! - lower))
    const score = 0.40 * reclaimStrength
      + 0.30 * clip01((series.volRel24[flush]! - 1) / 3)
      + 0.30 * clip01(room / (2 * STOP_ATR * atr))
    return {
      score,
      stopAtr: STOP_ATR,
      detail: `reclaim of a ${series.volRel24[flush]!.toFixed(1)}x flush (${series.bbBwPct[flush]!.toFixed(0)}th pct), room ${(room / (STOP_ATR * atr)).toFixed(2)}R`,
    }
  },
}

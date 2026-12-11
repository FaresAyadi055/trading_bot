// Bollinger squeeze breakout (momentum): compressed volatility, then a confirmed expansion above the upper band.
// The entry is a buy-stop above the trigger bar's high, valid for two bars (so a one-bar wick does not enter).
import { P } from '../params'
import { btcRegimeOk, clip01 } from './bollinger-common'
import type { Strategy } from './types'

const SQUEEZE_LOOKBACK = 12
const SQUEEZE_PCT = 20
const VOLUME_MIN = 1.5
const EXTENSION_ATR = 2.5
const RANGE_ATR = 2.5
const CLOSE_STRENGTH = 0.70
const VALID_BARS = 2
const STOP_ATR = P.risk.stopAtr
// Exchange tick sizes are unknown to the engine; 1 bp above the high is the "one tick" buffer used here.
const TRIGGER_TICK = 0.0001

export const bollingerSqueezeStrategy: Strategy = {
  id: 'bollinger-squeeze',
  name: 'Bollinger squeeze',
  requiresMarket: true,
  evaluate(ctx) {
    const { row, series, index, market } = ctx
    if (!row.dataOk || !series || index == null || !btcRegimeOk(market)) return null
    if (index < 120) return null

    // 1. A squeeze existed at some point in the last 12 bars.
    let minBwPct = Infinity
    for (let j = index - SQUEEZE_LOOKBACK + 1; j <= index; j++) minBwPct = Math.min(minBwPct, series.bbBwPct[j]!)
    if (!(minBwPct <= SQUEEZE_PCT)) return null

    const mid = series.bbMid[index]!, upper = series.bbUpper[index]!, atr = row.atr14
    // 2. Trigger bar closes above the upper band.
    if (!(row.close > upper)) return null
    // 3. Participation.
    if (!(series.volRel24[index]! >= VOLUME_MIN)) return null
    // 4. Not already extended, and the bar itself is not oversized.
    const range = row.high - row.low
    if (!((row.close - mid) <= EXTENSION_ATR * atr)) return null
    if (!(range > 0) || !(range <= RANGE_ATR * atr)) return null
    // 5. Closing strength: close in the top 30% of the bar's range.
    const closeStrength = (row.close - row.low) / range
    if (!(closeStrength >= CLOSE_STRENGTH)) return null

    const breakoutAtr = (row.close - upper) / atr
    const score = 0.35 * clip01(breakoutAtr) + 0.35 * clip01((series.volRel24[index]! - 1) / 2)
      + 0.30 * clip01((closeStrength - 0.5) / 0.5)
    return {
      score,
      stopAtr: STOP_ATR,
      entry: { trigger: row.high * (1 + TRIGGER_TICK), validBars: VALID_BARS },
      detail: `squeeze ${minBwPct.toFixed(0)}th pct, breakout ${breakoutAtr.toFixed(2)} ATR, vol ${series.volRel24[index]!.toFixed(2)}x`,
    }
  },
}

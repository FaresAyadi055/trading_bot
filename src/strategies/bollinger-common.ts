// Shared helpers for the Bollinger setups: the BTC global gate and score clipping.
import type { MarketContext } from './types'

export const clip01 = (x: number) => (Number.isFinite(x) ? Math.max(0, Math.min(1, x)) : 0)

/**
 * Global market gate used by both Bollinger setups. True when BTC's 1h close is above its EMA50, or when BTC has
 * not fallen more than 3 ATR from its highest close of the last 6 bars. A missing BTC series fails closed.
 */
export function btcRegimeOk(market: MarketContext | null | undefined): boolean {
  if (!market) return false
  const { series: S, index: i } = market
  const close = S.c[i], atr = S.atr14[i], ema50 = S.ema50[i]
  if (!Number.isFinite(close) || !Number.isFinite(atr) || !Number.isFinite(ema50)) return false
  if (close! > ema50!) return true
  let high = -Infinity
  for (let j = Math.max(0, i - 5); j <= i; j++) high = Math.max(high, S.c[j]!)
  return high - close! <= 3 * atr!
}

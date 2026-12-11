import { BAR_MS, BARS_PER_DAY } from './time'
import { P } from './params'
import * as ind from './indicators'
import type { Candle } from './types'

const EMA_LEN = 200
const EMA_FAST_LEN = 50
const VOL_LEN = 20
const ER_LEN = 20
const REL_LOOKBACK = 60
const DONCHIAN_LEN = 40
const BB_LEN = 20
const BB_MULT = 2
const BB_RANK_LEN = 120
const VOL_MED_LEN = 24

/**
 * Generic market features for one symbol, index-aligned with its candle window. Strategy modules receive these and
 * can compute anything else they need from the raw series. No entry signal lives here: strategies are plug-ins.
 */
export interface Series {
  t: number[]; o: number[]; h: number[]; l: number[]; c: number[]; v: number[]
  ema50: number[]; ema200: number[]; atr14: number[]
  donchianHigh40: number[]; donchianLow40: number[]
  bbMid: number[]; bbUpper: number[]; bbLower: number[]; bbBw: number[]; bbBwPct: number[]; pctB: number[]
  volSma20: number[]; volRatio: number[]; volMed24: number[]; volRel24: number[]
  persistenceEr: number[]; relReturn: number[]; atrPctPctl: number[]; volumeUsdMedian: number[]
  dataOk: Uint8Array
  idx: Map<number, number>
}

/** Feature snapshot of one symbol on one closed bar (what a strategy sees in `StrategyContext.row`). */
export interface Row {
  symbol: string; t: number
  open: number; high: number; low: number; close: number; volume: number
  ema200: number; atr14: number; volRatio: number
  persistenceEr: number; relReturn: number
  atrPctPctl: number; volumeUsdMedian: number
  dataOk: boolean
}

/** Compute every generic market feature for the whole rolling window once; callers index by bar. */
export function buildSeries(candles: Candle[]): Series {
  const n = candles.length
  const t = candles.map((x) => x.t), o = candles.map((x) => x.o), h = candles.map((x) => x.h)
  const l = candles.map((x) => x.l), c = candles.map((x) => x.c), v = candles.map((x) => x.v)

  // EMA200 seeded with adjust=False and min_periods=400 (the seed weight is ~2% at bar 400).
  const ema50 = ind.ema(c, EMA_FAST_LEN, EMA_FAST_LEN)
  const ema200 = ind.ema(c, EMA_LEN, P.warmupBars)
  const atr14 = ind.atr(h, l, c, 14)
  const donchianHigh40 = ind.donchian(h, DONCHIAN_LEN)
  const donchianLow40 = ind.donchianLow(l, DONCHIAN_LEN)
  const volSma20 = ind.sma(v, VOL_LEN)
  const volRatio = v.map((x, i) => x / volSma20[i]!)
  const volMed24 = ind.rollingMedian(v, VOL_MED_LEN)
  const volRel24 = v.map((x, i) => x / volMed24[i]!)

  // Bollinger bands (20, 2σ population) and the squeeze/reclaim inputs.
  const bbMid = ind.sma(c, BB_LEN)
  const bbStd = ind.rollingStd0(c, BB_LEN)
  const bbUpper = bbMid.map((m, i) => m + BB_MULT * bbStd[i]!)
  const bbLower = bbMid.map((m, i) => m - BB_MULT * bbStd[i]!)
  const bbBw = bbUpper.map((u, i) => (u - bbLower[i]!) / bbMid[i]!)
  const bbBwPct = ind.rollingRankPct(bbBw, BB_RANK_LEN)
  const pctB = c.map((x, i) => (x - bbLower[i]!) / (bbUpper[i]! - bbLower[i]!))

  const persistenceEr = ind.efficiencyRatio(c, ER_LEN)
  const relReturn = c.map((x, i) => (i >= REL_LOOKBACK ? x / c[i - REL_LOOKBACK]! - 1 : NaN))
  const atrPctPctl = ind.priorRank(atr14, 300)
  // 30 complete days at 1h. Keeps the slippage buckets and the universe's 30-day median on the same
  // wall-clock window.
  const volumeUsdMedian = ind.rollingMedian(v.map((x, i) => x * c[i]!), P.universe.medianDailyDays * BARS_PER_DAY)

  const dataOk = new Uint8Array(n)
  let lastGap = -Infinity // index of the most recent missing bar
  for (let i = 0; i < n; i++) {
    if (i > 0 && t[i]! - t[i - 1]! !== BAR_MS) lastGap = i
    const finite = [ema50[i], ema200[i], atr14[i], donchianHigh40[i], donchianLow40[i], bbMid[i], bbUpper[i], bbLower[i],
      bbBw[i], bbBwPct[i], pctB[i], volSma20[i], volRatio[i], volMed24[i], volRel24[i], persistenceEr[i], relReturn[i]]
      .every((x) => Number.isFinite(x))
    // Contiguity: the whole warmup window must be gap-free, not just the last two bars. A gap anywhere in the
    // last `warmupBars` invalidates dataOk until enough fresh bars have accumulated.
    const contiguous = i - lastGap + 1 >= P.warmupBars
    dataOk[i] = i + 1 >= P.warmupBars && contiguous && finite ? 1 : 0
  }
  return {
    t, o, h, l, c, v, ema50, ema200, atr14, donchianHigh40, donchianLow40,
    bbMid, bbUpper, bbLower, bbBw, bbBwPct, pctB, volSma20, volRatio, volMed24, volRel24,
    persistenceEr, relReturn, atrPctPctl, volumeUsdMedian, dataOk,
    idx: new Map(t.map((ti, i) => [ti, i])),
  }
}

export function rowAt(symbol: string, S: Series, i: number): Row {
  return {
    symbol, t: S.t[i]!, open: S.o[i]!, high: S.h[i]!, low: S.l[i]!, close: S.c[i]!, volume: S.v[i]!,
    ema200: S.ema200[i]!, atr14: S.atr14[i]!, volRatio: S.volRatio[i]!,
    persistenceEr: S.persistenceEr[i]!, relReturn: S.relReturn[i]!,
    atrPctPctl: S.atrPctPctl[i]!, volumeUsdMedian: S.volumeUsdMedian[i]!,
    dataOk: S.dataOk[i] === 1,
  }
}

/** Latest market features, persisted (overwritten) in symbol_features. */
export function latestMarket(S: Series) {
  const i = S.t.length - 1
  const r = rowAt('', S, i)
  const { symbol: _s, t: _t, ...rest } = r
  return { barTime: S.t[i]!, ...rest }
}

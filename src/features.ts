import { BAR_MS, BARS_PER_DAY } from './time'
import { P } from './params'
import * as ind from './indicators'
import type { Candle } from './types'

/** All indicators + signals for one symbol, index-aligned with its candle window. */
export interface Series {
  t: number[]; o: number[]; h: number[]; l: number[]; c: number[]; v: number[]
  ema200: number[]; ema50: number[]; atr14: number[]; donchian40: number[]; donchianLow40: number[]
  volSma20: number[]; volRatio: number[]
  persistenceEr: number[]; relReturn: number[]; atrPctPctl: number[]; volumeUsdMedian: number[]
  // Strategy B (Bollinger rebound + expansion)
  bbMid: number[]; bbUpper: number[]; bbLower: number[]; bbWidth: number[]; bbWidthSma20: number[]
  bbWidthPctl: number[]; bbPctB: number[]; rsi14: number[]; rsi14Prev: number[]
  bSqueeze: Uint8Array; bExpansion: Uint8Array; bWashoutLow: number[]
  dataOk: Uint8Array; signalA: Uint8Array; signalB: Uint8Array
  idx: Map<number, number>
}

/** Feature snapshot of one symbol on one closed bar (what the strategy code reads). */
export interface Row {
  symbol: string; t: number
  open: number; high: number; low: number; close: number; volume: number
  ema200: number; ema50: number; atr14: number; donchian40: number; donchianLow40: number; volRatio: number
  persistenceEr: number; relReturn: number
  atrPctPctl: number; volumeUsdMedian: number
  // Strategy B
  bbMid: number; bbUpper: number; bbLower: number; bbWidth: number; bbWidthSma20: number
  bbWidthPctl: number; bbPctB: number; rsi14: number; rsi14Prev: number
  bSqueeze: boolean; bExpansion: boolean; bWashoutLow: number
  /** 0 = none, 1 = lower-band washout reclaim (R), 2 = fresh upper-band break (E). */
  signalB: 0 | 1 | 2
  dataOk: boolean; signalA: boolean
}

/** Compute every market feature for the whole rolling window once; callers index by bar. */
export function buildSeries(candles: Candle[]): Series {
  const n = candles.length
  const t = candles.map((x) => x.t), o = candles.map((x) => x.o), h = candles.map((x) => x.h)
  const l = candles.map((x) => x.l), c = candles.map((x) => x.c), v = candles.map((x) => x.v)

  // EMA200 seeded with adjust=False and min_periods=400 (the seed weight is ~2% at bar 400).
  const ema200 = ind.ema(c, P.A.ema, P.A.emaMinPeriods)
  const ema50 = ind.ema(c, P.B.btcEmaFast, P.B.btcEmaFast)
  const atr14 = ind.atr(h, l, c, 14)
  const donchian40 = ind.donchian(h, P.A.donchian)
  const donchianLow40 = ind.donchianLow(l, P.A.donchian)
  const volSma20 = ind.sma(v, 20)
  const volRatio = v.map((x, i) => x / volSma20[i]!)

  // Bollinger Bands: population std (ddof=0), matching the spec's bandwidth definition.
  const bbMid = ind.sma(c, P.B.bb)
  const bbStd = ind.rollingStd0(c, P.B.bb)
  const bbUpper = bbMid.map((m, i) => m + P.B.bbMult * bbStd[i]!)
  const bbLower = bbMid.map((m, i) => m - P.B.bbMult * bbStd[i]!)
  const bbWidth = bbMid.map((m, i) => (m > 0 ? (bbUpper[i]! - bbLower[i]!) / m : NaN))
  const bbWidthSma20 = ind.sma(bbWidth, 20)
  const bbWidthPctl = ind.priorRank(bbWidth, P.B.bandwidthWindow)
  const bbPctB = bbUpper.map((u, i) => {
    const range = u - bbLower[i]!
    return range > 0 ? (c[i]! - bbLower[i]!) / range : NaN
  })
  const rsi14 = ind.rsi(c, P.B.rsi)
  const rsi14Prev = rsi14.map((_, i) => (i > 0 ? rsi14[i - 1]! : NaN))

  const persistenceEr = ind.efficiencyRatio(c, 20)
  const relReturn = c.map((x, i) => (i >= 60 ? x / c[i - 60]! - 1 : NaN))
  const atrPctPctl = ind.priorRank(atr14, 300)
  // 30 complete days at 1h (was 180 bars = 30 days at 4h). Keeps the slippage buckets and the
  // universe's 30-day median on the same wall-clock window.
  const volumeUsdMedian = ind.rollingMedian(v.map((x, i) => x * c[i]!), P.universe.medianDailyDays * BARS_PER_DAY)

  const dataOk = new Uint8Array(n), signalA = new Uint8Array(n), signalB = new Uint8Array(n)
  const bSqueeze = new Uint8Array(n), bExpansion = new Uint8Array(n), bWashoutLow = new Array<number>(n).fill(NaN)
  let lastGap = -Infinity // index of the most recent missing bar
  for (let i = 0; i < n; i++) {
    if (i > 0 && t[i]! - t[i - 1]! !== BAR_MS) lastGap = i
    const finite = [ema200[i], ema50[i], atr14[i], donchian40[i], donchianLow40[i], volSma20[i], volRatio[i],
      persistenceEr[i], relReturn[i], bbMid[i], bbUpper[i], bbLower[i], bbWidth[i], bbWidthSma20[i], bbWidthPctl[i], bbPctB[i], rsi14[i]]
      .every((x) => Number.isFinite(x))
    // Contiguity (spec §3): the whole warmup window must be gap-free, not just the last two bars. A gap
    // anywhere in the last `warmupBars` invalidates dataOk until enough fresh bars have accumulated.
    const contiguous = i - lastGap + 1 >= P.warmupBars
    const ok = i + 1 >= P.warmupBars && contiguous && finite
    dataOk[i] = ok ? 1 : 0
    if (!ok) continue
    const cl = c[i]!, atr = atr14[i]!, level = donchian40[i]!
    // Donchian-40 breakout, volume floor + ceiling, and the 2 ATR extension gate.
    const volumeOk = volRatio[i]! > P.A.volumeMult && volRatio[i]! <= P.A.volumeCeilMult
    const extensionOk = cl <= level + P.A.extensionAtr * atr
    signalA[i] = Number(cl > ema200[i]! && cl > level && volumeOk && extensionOk)

    // ---- strategy B structural events (regime/volume/volatility filters live in strategy.ts) ----
    const up = bbUpper[i]!, lo = bbLower[i]!, mid = bbMid[i]!, bw = bbWidth[i]!
    let squeeze = false
    for (let j = Math.max(0, i - (P.B.squeezeLookback - 1)); j <= i; j++) if (bbWidthPctl[j]! <= P.B.squeezePctl) squeeze = true
    const expansion = bw >= P.B.expansionMult * bbWidthSma20[i]!
    bSqueeze[i] = squeeze ? 1 : 0
    bExpansion[i] = expansion ? 1 : 0

    // Washout over the short lookback: an undercut of the lower band, then a strong reclaim on this bar.
    let washout = false
    let washLow = Infinity
    for (let j = Math.max(0, i - (P.B.washoutLookback - 1)); j <= i; j++) {
      washLow = Math.min(washLow, l[j]!)
      if (l[j]! <= bbLower[j]! || c[j]! < bbLower[j]!) washout = true
    }
    bWashoutLow[i] = washLow
    const reclaim = cl > lo && cl > o[i]! && cl >= l[i]! + 0.5 * (h[i]! - l[i]!) && i > 0 && cl > c[i - 1]! && cl < mid
    const freshBreak = i > 0 && cl > up && c[i - 1]! <= bbUpper[i - 1]!
    signalB[i] = freshBreak ? 2 : washout && reclaim ? 1 : 0
  }
  return {
    t, o, h, l, c, v, ema200, ema50, atr14, donchian40, donchianLow40, volSma20, volRatio,
    persistenceEr, relReturn, atrPctPctl, volumeUsdMedian,
    bbMid, bbUpper, bbLower, bbWidth, bbWidthSma20, bbWidthPctl, bbPctB, rsi14, rsi14Prev,
    bSqueeze, bExpansion, bWashoutLow, dataOk, signalA, signalB,
    idx: new Map(t.map((ti, i) => [ti, i])),
  }
}

export function rowAt(symbol: string, S: Series, i: number): Row {
  return {
    symbol, t: S.t[i]!, open: S.o[i]!, high: S.h[i]!, low: S.l[i]!, close: S.c[i]!, volume: S.v[i]!,
    ema200: S.ema200[i]!, ema50: S.ema50[i]!, atr14: S.atr14[i]!, donchian40: S.donchian40[i]!, donchianLow40: S.donchianLow40[i]!, volRatio: S.volRatio[i]!,
    persistenceEr: S.persistenceEr[i]!, relReturn: S.relReturn[i]!,
    atrPctPctl: S.atrPctPctl[i]!, volumeUsdMedian: S.volumeUsdMedian[i]!,
    bbMid: S.bbMid[i]!, bbUpper: S.bbUpper[i]!, bbLower: S.bbLower[i]!, bbWidth: S.bbWidth[i]!, bbWidthSma20: S.bbWidthSma20[i]!,
    bbWidthPctl: S.bbWidthPctl[i]!, bbPctB: S.bbPctB[i]!, rsi14: S.rsi14[i]!, rsi14Prev: S.rsi14Prev[i]!,
    bSqueeze: S.bSqueeze[i] === 1, bExpansion: S.bExpansion[i] === 1, bWashoutLow: S.bWashoutLow[i]!,
    signalB: (S.signalB[i]! === 1 ? 1 : S.signalB[i]! === 2 ? 2 : 0) as 0 | 1 | 2,
    dataOk: S.dataOk[i] === 1, signalA: S.signalA[i] === 1,
  }
}

/** Latest market features, persisted (overwritten) in symbol_features. */
export function latestMarket(S: Series) {
  const i = S.t.length - 1
  const r = rowAt('', S, i)
  const { symbol: _s, t: _t, ...rest } = r
  return { barTime: S.t[i]!, ...rest }
}

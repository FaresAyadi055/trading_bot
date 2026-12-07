// Locked strategy configuration. Source of truth: bot/BOT_SPEC.md (A) and bot/BOT_SPEC_B.md (B).
// No decision tree and no runtime schema: these are plain constants, so a typo is a compile error.
export type Strat = 'A' | 'B'
export const STRATEGY_NAME: Record<Strat, string> = { A: 'Donchian', B: 'Bollinger' }

export const BULL = 2, NEUTRAL = 1, BEAR = 0
export type RegimeState = 0 | 1 | 2
export const STATE_NAME: Record<number, string> = { [BULL]: 'BULL', [NEUTRAL]: 'NEUTRAL', [BEAR]: 'BEAR' }

/** Strategy B's two entries: R = lower-band washout reclaim, E = upper-band expansion/breakout. */
export type BMode = 'R' | 'E'

/**
 * Strategy B is regime-adaptive: the same Bollinger events are filtered and managed differently in BULL,
 * NEUTRAL and BEAR. The BEAR profile deliberately stays enabled (a long-only rebound strategy must trade
 * relief rallies) but demands a deeper washout, more volume, and exits faster.
 */
export interface BRegime {
  minScoreR: number
  minScoreE: number
  volumeMultR: number
  volumeMultE: number
  volumeCeilR: number
  volumeCeilE: number
  atrPctlR: number
  atrPctlE: number
  atrPctR: number
  atrPctE: number
  stopAtrR: number
  stopAtrE: number
  hardStopAtrR: number
  hardStopAtrE: number
  trailAtrR: number
  trailAtrE: number
  stagnationBars: number
  maxHoldBarsR: number
  maxHoldBarsE: number
  /** Mode E additionally needs this cross-sectional relative-strength percentile (0 = off). */
  rsPctMinE: number
  requireEma200R: boolean
  rsiWashout: number
  extensionAtrE: number
}

export const P = {
  /** EMA200 with min_periods=400: 400 closed bars are required before any signal is evaluated. */
  warmupBars: 400,
  minSymbolsCrossSection: 4,
  regimeAnchor: 'BTCUSDT',

  // ---- costs (BOT_SPEC: fee 0.001/side, tiered slip, stop slip stress-tested at 5x) ----
  fee: 0.001,
  // Tier thresholds are per 1h bar. The 4h specification used $100M / $25M; 1h bars carry about a
  // quarter of the volume, so the same daily-liquidity buckets are $25M / $6.25M here.
  slip: {
    major: 0.0005, mid: 0.001, alt: 0.0015, illiquid: 0.002,
    midVolumeUsd: 25_000_000, altVolumeUsd: 6_250_000,
  },
  stopSlipMult: 5.0,

  // ---- Donchian-40 / EMA200 / 1h long-only (all lengths below are in bars) ----
  A: {
    donchian: 40,
    ema: 200,
    emaMinPeriods: 400,
    volumeMult: 1.5,
    volumeCeilMult: 5.0,
    extensionAtr: 2.0,
    stopAtr: 2.0,
    hardStopAtr: 2.0,
    trailAtr: 2.0,
    /**
     * Optional per bot: floor both stops at net breakeven + `bufferAtr` ATR once the trade is protected. Without a
     * take-profit the arm is `atR` of the initial-stop distance; with one it is `tpArmFraction` of the TP distance.
     */
    breakeven: { atR: 0.5, bufferAtr: 0.15, tpArmFraction: 0.5 },
    /** Safety valve: free the slot if the trade never reached +1R by this bar. */
    stagnationBars: 24,
    stagnationMinR: 1.0,
  },
  maxHoldBars: 48,

  // ---- Bollinger rebound + expansion (B), 1h long-only, test mode only ----
  B: {
    bb: 20,
    bbMult: 2.0,
    /** Prior-bandwidth percentile window and the squeeze/expansion thresholds. */
    bandwidthWindow: 300,
    squeezeLookback: 5,
    squeezePctl: 0.30,
    expansionMult: 1.15,
    rsi: 14,
    /** BTC stabilization guard used only in BEAR: RSI > floor or close > EMA(fast). */
    btcEmaFast: 50,
    btcRsiFloor: 30,
    washoutLookback: 3,
    /** B needs real exit liquidity: 30-day median of hourly dollar volume (same field as the slippage tiers). */
    minMedianHourlyUsd: 250_000,
    stagnationMinR: 0.5,
    /** Even with `no_cooldown`, a losing B exit waits this many bars before re-entry. */
    lossCooldownBars: 3,
    breakeven: { atR: 0.5, bufferAtr: 0.15, tpArmFraction: 0.5 },
    weightsR: { washout: 0.35, volume: 0.20, volatility: 0.20, relStrength: 0.25 },
    weightsE: { expansion: 0.30, volume: 0.25, volatility: 0.20, relStrength: 0.25 },
    regime: {
      [BULL]: {
        minScoreR: 0.50, minScoreE: 0.50,
        volumeMultR: 1.5, volumeMultE: 1.8, volumeCeilR: 5.0, volumeCeilE: 6.0,
        atrPctlR: 0.50, atrPctlE: 0.50, atrPctR: 0.005, atrPctE: 0.005,
        stopAtrR: 1.5, stopAtrE: 1.5, hardStopAtrR: 2.0, hardStopAtrE: 2.0,
        trailAtrR: 1.0, trailAtrE: 1.5, stagnationBars: 12,
        maxHoldBarsR: 36, maxHoldBarsE: 36, rsPctMinE: 0,
        requireEma200R: false, rsiWashout: 35, extensionAtrE: 1.5,
      },
      [NEUTRAL]: {
        minScoreR: 0.62, minScoreE: 0.62,
        volumeMultR: 1.6, volumeMultE: 1.9, volumeCeilR: 5.0, volumeCeilE: 6.0,
        atrPctlR: 0.55, atrPctlE: 0.55, atrPctR: 0.005, atrPctE: 0.005,
        stopAtrR: 1.5, stopAtrE: 1.5, hardStopAtrR: 2.0, hardStopAtrE: 2.0,
        trailAtrR: 1.0, trailAtrE: 1.5, stagnationBars: 10,
        maxHoldBarsR: 30, maxHoldBarsE: 36, rsPctMinE: 0,
        requireEma200R: true, rsiWashout: 35, extensionAtrE: 1.5,
      },
      [BEAR]: {
        minScoreR: 0.72, minScoreE: 0.82,
        volumeMultR: 2.0, volumeMultE: 2.2, volumeCeilR: 6.0, volumeCeilE: 7.0,
        atrPctlR: 0.65, atrPctlE: 0.60, atrPctR: 0.007, atrPctE: 0.006,
        stopAtrR: 1.5, stopAtrE: 1.25, hardStopAtrR: 1.5, hardStopAtrE: 2.0,
        trailAtrR: 1.0, trailAtrE: 1.0, stagnationBars: 6,
        maxHoldBarsR: 18, maxHoldBarsE: 24, rsPctMinE: 0.70,
        requireEma200R: false, rsiWashout: 30, extensionAtrE: 1.2,
      },
    } as Record<number, BRegime>,
  },

  score: {
    breakoutCapAtr: 1.0,
    volumeCapRatio: 3.0,
    weights: {
      A: { breakout: 0.30, volume: 0.20, efficiency: 0.25, relStrength: 0.25 },
      // B uses P.B.weightsR / weightsE (the mode decides which components apply).
      B: { expansion: 0.30, volume: 0.25, volatility: 0.20, relStrength: 0.25 },
    } as Record<Strat, Record<string, number>>,
  },

  regime: {
    bullEnter: 0.60, bullExit: 0.45, bearEnter: 0.35, bearExit: 0.50, confirmBars: 2,
    table: {
      [BULL]: { allowEntries: true, minScore: 0.45 },
      [NEUTRAL]: { allowEntries: true, minScore: 0.60 },
      [BEAR]: { allowEntries: true, minScore: 0.80 },
    } as Record<number, { allowEntries: boolean; minScore: number }>,
    universeSizeAdjust: { enabled: false, reference: 4, addPerDoubling: 0.05, maxAdd: 0.15 },
    tightenOnBear: false, tightenAtrMult: 1.5,
  },

  maxPositions: 1,
  /** Whole-cash entries: a bot's capital allocation is its risk budget. Entries below this are not attempted. */
  minNotional: 10.0,

  ddPause: 0.10, ddPauseBars: 42, lossWindowBars: 42, lossFloorR: -3.0,
  cooldownBase: 6, cooldownStop: 12, cooldownMax: 48, cooldownStep: 6,
  degradeWindow: 12, degradeMinSumR: -6.0, degradeBars: 180,
  kill: { pctlMin: 0.99, rNowMin: 0.5, tightenAtr: 1.5 },

  /**
   * Cost gate: round-trip cost (fees + 5x stop slippage) must be ≤ this fraction of the
   * worst-case stop distance (R). The risk unit is now the 2.0 ATR hard stop, so 0.525 keeps
   * the same absolute cost allowance as the previous 1h calibration (0.30 × 3.5 ATR) and as the
   * 4h spec (0.15 × 3.5 ATR): 0.525 × 2.0 = 1.05 ATR.
   */
  maxCostInR: 0.525,

  // ---- dynamic universe filter (refreshed twice a day, at 00:00 and 11:45 UTC) ----
  // Deliberately limited to three layers: eligibility, liquidity, and history. Liquidity needs BOTH a 24h
  // floor and a 30-day median floor: the median is what stops a single volume spike from buying a slot.
  universe: {
    /** Default maximum; the live value is stored in meta.universe_max_assets and is API-editable. */
    maxDefault: 60,
    /** Layer 2a: minimum 24h quote volume (USDT), measured over the 24 closed 1h bars ending at the update. */
    volume24hMinUsd: 2_000_000,
    /** Layer 2b: minimum median daily dollar volume over the last `medianDailyDays` complete days. */
    medianDailyMinUsd: 1_500_000,
    /** Days in the median: 30 non-overlapping 24h windows, each made of 24 closed 1h bars. */
    medianDailyDays: 30,
    /** Layer 3: minimum contiguous 1h bars (matches the EMA warmup plus a buffer). */
    historyBars: 450,
    /**
     * Refresh slots, in hours UTC. 00:00 is the daily close / Asian open (the 23:00 bar closes exactly then);
     * 11:45 is just before the 12:00 bar, so the London session's volume reaches the ranking.
     */
    updateHoursUtc: [0, 11.75],
    /** Reject a scan that keeps less than this fraction of a previously healthy selection (data failure). */
    minRetainFraction: 0.5,
  },
}

/** Tiered entry/exit slippage (BOT_SPEC costs): majors 5 bps, mid-caps 10-20 bps by 1h-bar liquidity. */
export function slipFor(symbol: string, volumeUsdMedian: number): number {
  if (symbol === 'BTCUSDT' || symbol === 'ETHUSDT') return P.slip.major
  if (volumeUsdMedian >= P.slip.midVolumeUsd) return P.slip.mid
  if (volumeUsdMedian >= P.slip.altVolumeUsd) return P.slip.alt
  return P.slip.illiquid
}

export const bRegime = (state: number): BRegime => P.B.regime[state] ?? P.B.regime[NEUTRAL]!

/** Stop distance settings for one B mode under the current regime. */
export const bStopParams = (state: number, mode: BMode) => {
  const r = bRegime(state)
  return mode === 'E'
    ? { stopAtr: r.stopAtrE, hardStopAtr: r.hardStopAtrE, trailAtr: r.trailAtrE, maxHoldBars: r.maxHoldBarsE }
    : { stopAtr: r.stopAtrR, hardStopAtr: r.hardStopAtrR, trailAtr: r.trailAtrR, maxHoldBars: r.maxHoldBarsR }
}

export const STRATEGY_VERSION = 'A: Donchian-40 / EMA200 · B: Bollinger rebound+expansion (test only)'

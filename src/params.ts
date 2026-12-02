// Locked strategy configuration (Donchian-only). Source of truth: bot/BOT_SPEC.md.
// No decision tree and no runtime schema: these are plain constants, so a typo is a compile error.
export type Strat = 'A'
export const STRATEGY_NAME: Record<Strat, string> = { A: 'Donchian' }

export const BULL = 2, NEUTRAL = 1, BEAR = 0
export type RegimeState = 0 | 1 | 2
export const STATE_NAME: Record<number, string> = { [BULL]: 'BULL', [NEUTRAL]: 'NEUTRAL', [BEAR]: 'BEAR' }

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
    stopAtr: 3.0,
    hardStopAtr: 3.5,
    trailAtr: 3.0,
    /** Resting stop = max(hardStop, trailStop - 0.75 ATR), refreshed every scan. */
    restingTrailAtr: 0.75,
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

  /**
   * Dynamic range trailing stop (bot/TRAIL_PLAN.md §4). Evaluated once per closed 1s kline for
   * dynamic-mode positions; it replaces the close-based ATR trail / break-even for those bots.
   * `scale = (atr / entry)^2 / atrSeconds` converts the 1h ATR into a per-tick variance, so
   * `windowTicks = 60` is one minute of 1s returns.
   */
  trail: {
    /** B0 = stopAtr * atr14, frozen at the real fill. */
    stopAtr: 2.0,
    windowTicks: 60,
    tickSeconds: 1,
    atrSeconds: 3600,
    kUp: 0.25,
    kDown: 0.65,
    gDown: 1.0,
    downCap: 2.0,
    /** 1s closes kept, including the current one (W + 1). */
    seedBars: 61,
  },

  /** 1s kline feed guard (bot/TRAIL_PLAN.md §5). Locked defaults; transport URL lives in config. */
  feed: {
    /** A closed bar older than this means the feed is stale. Closed bars arrive every second. */
    staleAfterMs: 3_000,
    /**
     * A live socket can skip a second when the symbol does not trade. Missing seconds up to this
     * age are carried forward as flat bars (previous close) instead of leaving the feed in `gap`
     * forever; longer holes still require a REST backfill. Kept short so a real outage cannot be
     * hidden by a long run of synthetic bars.
     */
    carryMs: 60_000,
    /** Consecutive malformed messages before the socket is considered down. */
    maxMalformed: 5,
    backoffBaseMs: 500,
    backoffCapMs: 30_000,
    backoffJitter: 0.2,
    /** Longest gap replayed from 1s REST; older gaps use the 1m fallback. */
    maxResyncSec: 3_600,
  },

  score: {
    breakoutCapAtr: 1.0,
    volumeCapRatio: 3.0,
    weights: {
      A: { breakout: 0.30, volume: 0.20, efficiency: 0.25, relStrength: 0.25 },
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
   * worst-case stop distance (R). Recalibrated for 1h bars: the 4h spec used 0.15, but a 1h
   * ATR (and therefore the 3.5 ATR risk unit) is roughly half as large, so 0.30 keeps the same
   * absolute cost allowance instead of silently doubling the effective strictness.
   */
  maxCostInR: 0.30,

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

export const STRATEGY_VERSION = 'Donchian-40 / EMA200 / 1h long-only (BOT_SPEC)'

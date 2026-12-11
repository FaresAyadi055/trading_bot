// Trading-system configuration. Strategy-specific parameters live in their strategy module
// (src/strategies/*); this file only holds the shared risk, cost and universe settings.

export const P = {
  /** Generic market-data warmup: a bar is usable once this many contiguous bars exist. */
  warmupBars: 400,
  /** Symbol used only to wait for the exchange to publish a bar before a universe scan. */
  anchorSymbol: 'BTCUSDT',

  // ---- costs (fee 0.001/side, tiered slip, stop slip stress-tested at 5x) ----
  fee: 0.001,
  // Tier thresholds are per 1h bar. The 4h specification used $100M / $25M; 1h bars carry about a
  // quarter of the volume, so the same daily-liquidity buckets are $25M / $6.25M here.
  slip: {
    major: 0.0005, mid: 0.001, alt: 0.0015, illiquid: 0.002,
    midVolumeUsd: 25_000_000, altVolumeUsd: 6_250_000,
  },
  stopSlipMult: 5.0,

  // ---- position risk (shared by every strategy; editable from the dashboard Settings button) ----
  risk: {
    /** Default initial/resting stop distance (1R). The global setting keeps `hardStopAtr` in sync. */
    stopAtr: 1.0,
    hardStopAtr: 1.0,
    trailAtr: 2.0,
    /** Default take-profit distance above the fill, stored as a percentage of entry capital at every fill. */
    tpAtr: 3.0,
    /**
     * Optional per bot: floor both stops at net breakeven once the trade is protected. Without a take-profit the arm
     * is `atR` of the initial-stop distance; with one it is `tpArmFraction` of the TP distance.
     */
    breakeven: { atR: 0.5, tpArmFraction: 0.5 },
    /** Safety valve: free the slot if the trade never reached +1R by this bar. */
    stagnationBars: 24,
    stagnationMinR: 1.0,
  },
  maxHoldBars: 48,

  maxPositions: 1,
  /** Whole-cash entries: a bot's capital allocation is its risk budget. Entries below this are not attempted. */
  minNotional: 10.0,

  ddPause: 0.10, ddPauseBars: 42, lossWindowBars: 42, lossFloorR: -3.0,
  cooldownBase: 6, cooldownStop: 12, cooldownMax: 48, cooldownStep: 6,
  kill: { pctlMin: 0.99, rNowMin: 0.5, tightenAtr: 1.5 },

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
    /** Layer 3: minimum contiguous 1h bars. */
    historyBars: 450,
    /**
     * Refresh slots, in hours UTC. 00:00 is the daily close / Asian open (the 23:00 bar closes exactly then);
     * 11:45 is just before the 12:00 bar, so the London session's volume reaches the ranking.
     */
    updateHoursUtc: [0, 11.75],
    /** Reject a scan that keeps less than this fraction of a previously healthy selection (data failure). */
    minRetainFraction: 0.5,
    /** A selection at or above this size is treated as "previously healthy" for the retain check. */
    minBaselineSymbols: 4,
  },
}

/** Tiered entry/exit slippage: majors 5 bps, mid-caps 10-20 bps by 1h-bar liquidity. */
export function slipFor(symbol: string, volumeUsdMedian: number): number {
  if (symbol === 'BTCUSDT' || symbol === 'ETHUSDT') return P.slip.major
  if (volumeUsdMedian >= P.slip.midVolumeUsd) return P.slip.mid
  if (volumeUsdMedian >= P.slip.altVolumeUsd) return P.slip.alt
  return P.slip.illiquid
}

/** Build/version tag shown by `/api/status` and the dashboard. */
export const STRATEGY_VERSION = 'modular strategies · donchian, bollinger-squeeze, bollinger-reclaim'

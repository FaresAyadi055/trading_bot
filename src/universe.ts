// Pure dynamic-universe logic. The filter is deliberately limited to three layers:
//   1. eligibility (exchangeInfo: TRADING, USDT quote, spot, no stable/fiat-pegged/gold-backed/leveraged/wrapped,
//      no `Monitoring` or `bStocks` product tag; `Seed` listings are allowed. Paper mode (MODE=test) keeps
//      `Monitoring`-tagged assets, since only simulated funds are at risk)
//   2. liquidity: 24h quote volume >= P.universe.volume24hMinUsd AND median daily dollar volume >=
//      P.universe.medianDailyMinUsd over the last 30 complete days
//   3. at least P.universe.historyBars contiguous bars (1h)
// Survivors are ranked by 24h quote volume and capped at `maxAssets`.
// No DB / env access, so the worker can import it.
import { P } from './params'
import { BARS_PER_DAY, BAR_MS, DAY_MS, HOUR_MS } from './time'
import type { Candle } from './types'

const EPS = 1e-9

export interface UniverseCandidate {
  symbol: string
  /** 24h quote volume (USDT) over the 24 closed 1h bars ending at the update (bar-aligned, not the rolling ticker). */
  quoteVolume24h: number
  /** Median daily dollar volume over the last `P.universe.medianDailyDays` complete days. */
  medianDailyUsd: number
  bars: number
  contiguous: boolean
  historyOk: boolean
  lastBar: number
}

export interface UniverseRow extends UniverseCandidate {
  rank: number | null
  selected: boolean
  reason: string
  updatedAt: number
}

/** Layer 3: at least `historyBars` candles and no gap over that window. */
export function historyCheck(candles: Candle[]): { bars: number; contiguous: boolean; historyOk: boolean; lastBar: number } {
  const n = candles.length
  const lastBar = n ? candles[n - 1]!.t : 0
  if (n < P.universe.historyBars) return { bars: n, contiguous: false, historyOk: false, lastBar }
  const checkFrom = n - P.universe.historyBars
  let contiguous = true
  for (let i = Math.max(1, checkFrom); i < n; i++) {
    if (candles[i]!.t - candles[i - 1]!.t !== BAR_MS) { contiguous = false; break }
  }
  return { bars: n, contiguous, historyOk: contiguous, lastBar }
}

export interface SelectOpts {
  maxAssets: number
}

export interface SelectResult {
  rows: UniverseRow[]
  selected: string[]
}

/** Layer 2: both liquidity floors must hold. A single spike day cannot lift the 30-day median. */
export const liquidityOk = (c: Pick<UniverseCandidate, 'quoteVolume24h' | 'medianDailyUsd'>): boolean =>
  c.quoteVolume24h >= P.universe.volume24hMinUsd && c.medianDailyUsd >= P.universe.medianDailyMinUsd

/**
 * Median daily dollar volume over `days` non-overlapping 24h windows, anchored at the newest closed bar (or at
 * `end`, its open time): [end-(N-1)..end], [end-(2N-1)..end-N], ... (N = BARS_PER_DAY) so every window is a full 24h and no partial bar
 * is ever counted. Pinning `end` makes a scan that spans a bar boundary use the same anchor for every symbol.
 * Returns NaN when fewer than `days` complete windows are available or `end` is not present.
 */
export function medianDailyVolume(candles: Candle[], days = P.universe.medianDailyDays, end?: number): number {
  const need = days * BARS_PER_DAY
  if (candles.length < need) return NaN
  let last = candles.length - 1
  if (end != null) {
    while (last >= 0 && candles[last]!.t > end) last--
    if (last < 0 || candles[last]!.t !== end) return NaN
  }
  if (last + 1 < need) return NaN
  const sums: number[] = []
  for (let k = 0; k < days; k++) {
    const hi = last - BARS_PER_DAY * k
    const lo = hi - BARS_PER_DAY + 1
    let sum = 0
    for (let i = lo; i <= hi; i++) sum += candles[i]!.v * candles[i]!.c
    sums.push(sum)
  }
  sums.sort((a, b) => a - b)
  const mid = sums.length >> 1
  return sums.length % 2 ? sums[mid]! : (sums[mid - 1]! + sums[mid]!) / 2
}

/**
 * Sum of `v*c` over the 24 closed 1h bars ending at `end` (inclusive). Returns NaN when that exact hour is not
 * present: the 24h volume must cover the same window for every symbol, so a shorter tail is never accepted.
 * The window is a fixed 24 hours, so `h1` must be 1h candles (the bot's own timeframe is 1h).
 */
export function quoteVolume24h(h1: Candle[], end: number): number {
  const n = DAY_MS / HOUR_MS
  let i = h1.length - 1
  while (i >= 0 && h1[i]!.t > end) i--
  if (i < n - 1 || h1[i]!.t !== end) return NaN
  let sum = 0
  for (let k = i - (n - 1); k <= i; k++) sum += h1[k]!.v * h1[k]!.c
  return sum
}

/**
 * Latest universe refresh slot at or before `now`. Slots are hours-UTC inside the day (e.g. 0 and 11.75),
 * so the schedule is restart-safe: a missed slot is still "due" until a scan records it.
 */
export function universeSlotAt(now: number, hours: readonly number[] = P.universe.updateHoursUtc): number {
  const day = Math.floor(now / DAY_MS) * DAY_MS
  const h = (now - day) / HOUR_MS
  const past = hours.filter((x) => x <= h + EPS)
  return past.length ? day + Math.max(...past) * HOUR_MS : day - DAY_MS + Math.max(...hours) * HOUR_MS
}

/** First universe refresh slot strictly after `now`. */
export function nextUniverseSlot(now: number, hours: readonly number[] = P.universe.updateHoursUtc): number {
  const day = Math.floor(now / DAY_MS) * DAY_MS
  const h = (now - day) / HOUR_MS
  const ahead = hours.filter((x) => x > h + EPS)
  return ahead.length ? day + Math.min(...ahead) * HOUR_MS : day + DAY_MS + Math.min(...hours) * HOUR_MS
}

/** Rank liquid, history-ok candidates by 24h quote volume and keep the top `maxAssets`. */
export function selectUniverse(candidates: UniverseCandidate[], opts: SelectOpts): SelectResult {
  const max = Math.max(1, Math.floor(opts.maxAssets))
  const pass = candidates
    .filter((c) => c.historyOk && liquidityOk(c))
    .sort((a, b) => b.quoteVolume24h - a.quoteVolume24h || (a.symbol < b.symbol ? -1 : 1))
  const rankOf = new Map(pass.map((c, i) => [c.symbol, i + 1]))
  const selected = new Set(pass.slice(0, max).map((c) => c.symbol))
  const now = Date.now()
  const rows: UniverseRow[] = candidates.map((c) => {
    const rank = rankOf.get(c.symbol) ?? null
    const sel = selected.has(c.symbol)
    // Negated comparisons: a missing median is NaN, and `NaN >= floor` is false, so it is reported as 'median'.
    const reason = !c.historyOk ? 'history'
      : !(c.quoteVolume24h >= P.universe.volume24hMinUsd) ? 'volume'
      : !(c.medianDailyUsd >= P.universe.medianDailyMinUsd) ? 'median'
      : sel ? '' : 'rank outside the cap'
    return { ...c, rank, selected: sel, reason, updatedAt: now }
  }).sort((a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9) || b.quoteVolume24h - a.quoteVolume24h || (a.symbol < b.symbol ? -1 : 1))
  return { rows, selected: pass.slice(0, max).map((c) => c.symbol) }
}

/**
 * Known Binance leveraged-token bases. They used to be detected with a `(UP|DOWN|BULL|BEAR)$` suffix,
 * which wrongly excluded real assets such as JUP, SYRUP and SETUP. Binance delisted its leveraged tokens,
 * so an explicit list is both safer and stable; 3L/3S/5L/5S are distinctive enough to keep as a suffix rule.
 */
const LEVERAGED_BASES = new Set([
  'BTCUP', 'BTCDOWN', 'ETHUP', 'ETHDOWN', 'BNBUP', 'BNBDOWN', 'XRPUP', 'XRPDOWN',
  'DOTUP', 'DOTDOWN', 'ADAUP', 'ADADOWN', 'LINKUP', 'LINKDOWN', 'BCHUP', 'BCHDOWN',
  'LTCUP', 'LTCDOWN', 'EOSUP', 'EOSDOWN', 'TRXUP', 'TRXDOWN', 'XLMUP', 'XLMDOWN',
  'XTZUP', 'XTZDOWN', 'ETCUP', 'ETCDOWN', 'ATOMUP', 'ATOMDOWN', 'NEOUP', 'NEODOWN',
  'ONTUP', 'ONTDOWN', 'IOTAUP', 'IOTADOWN', 'ETHBULL', 'ETHBEAR', 'EOSBULL', 'EOSBEAR',
  'BCHBULL', 'BCHBEAR', 'XRPBULL', 'XRPBEAR', 'TRXBULL', 'TRXBEAR', 'BNBBULL', 'BNBBEAR',
])
const LEVERAGED_SUFFIX = /(3L|3S|5L|5S)$/

export interface EligibilityRow {
  symbol: string
  status: string
  quoteAsset: string
  isSpotTradingAllowed?: boolean
  /** Binance product tags (public product metadata); includes `Monitoring` / `bStocks` / `Seed` when applicable. */
  tags?: readonly string[]
}

export interface EligibilityOpts {
  /**
   * Paper mode only: keep `Monitoring`-tagged assets. `Monitoring` marks an asset under review (delisting risk),
   * which matters for real funds but not for simulated ones; `bStocks` stays excluded in every mode.
   */
  allowMonitoring?: boolean
}

const BLOCKED_TAGS = /^(monitoring|bstocks)$/i
const BLOCKED_TAGS_PAPER = /^bstocks$/i

/** Eligibility heuristic for exchangeInfo rows (layer 1). */
export function eligibleSymbol(s: EligibilityRow, opts: EligibilityOpts = {}): boolean {
  if (s.quoteAsset !== 'USDT' || s.status !== 'TRADING' || s.isSpotTradingAllowed === false) return false
  // `Monitoring` marks an asset under review (delisting risk) and `bStocks` the tokenized-equity products, which
  // trade on an equity calendar and gap outside crypto hours. `Seed` (new listings) is deliberately allowed.
  // The spot exchangeInfo payload does not expose tags, so the worker attaches the public product tags when available.
  if (s.tags?.some((t) => (opts.allowMonitoring ? BLOCKED_TAGS_PAPER : BLOCKED_TAGS).test(t))) return false
  const base = s.symbol.slice(0, -4)
  // Stablecoins / fiat pegs. Their tiny ATR makes a 0.02% move look like a
  // multi-ATR breakout, so they must never reach the Donchian scan.
  // `U`, `RWUSD` and `KGST` are newer listings that bypassed the old list.
  if (/^(USDC|FDUSD|TUSD|BUSD|DAI|USDP|USDD|EUR|GBP|AEUR|BIDR|IDRT|TRY|RUB|UAH|BRL|ARS|JPY|ZAR|PLN|RON|MXN|CZK|NGN|XUSD|USD1|PYUSD|RLUSD|BFUSD|USDE|SUSDE|USDS|LUSD|GUSD|FRAX|CRVUSD|USDF|USDG|AUSD|EURC|EURI|EURS|RWUSD|KGST|U)$/.test(base)) return false
  // Gold-backed tokens track a single commodity, not a crypto market.
  if (/^(XAUT|PAXG|KAU)$/.test(base)) return false
  if (LEVERAGED_BASES.has(base) || LEVERAGED_SUFFIX.test(base)) return false
  if (/^(WBTC|WBETH|WBNB|WETH|WMATIC|WAVAX|WSOL|WFTM|WONE|WCELO|WROSE|WZEC|WXRP)$/.test(base)) return false
  return true
}

/**
 * Reject a universe snapshot that is empty or lost most of a previously healthy selection. A partial
 * kline/API failure looks exactly like a legitimate small universe, so keeping the previous snapshot is safer.
 */
export function universeLooksBroken(prevSelected: number, selected: number): boolean {
  if (selected <= 0) return true
  return prevSelected >= P.minSymbolsCrossSection && selected < prevSelected * P.universe.minRetainFraction
}

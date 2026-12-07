// Bar clock helpers (pure, no environment access).
// The whole bot runs on ONE candle timeframe. Change BAR_MS / BAR_INTERVAL / BAR_LABEL together (they must agree);
// every "per day" quantity below is derived from BAR_MS, so nothing else needs to know the timeframe.
export const BAR_MS = 3600_000
/** Binance kline interval string matching BAR_MS. */
export const BAR_INTERVAL = '1h'
/** Human label of the timeframe (messages, dashboard). */
export const BAR_LABEL = '1h'
export const HOUR_MS = 3600_000
export const DAY_MS = 86_400_000
/** One UTC calendar week. */
export const WEEK_MS = 7 * DAY_MS
/** Closed bars in one UTC day (24 at 1h). */
export const BARS_PER_DAY = DAY_MS / BAR_MS
/** Rolling candle window kept per symbol (constant storage). */
export const WINDOW = 1000
export const barOpen = (ms: number) => Math.floor(ms / BAR_MS) * BAR_MS
/** Open time of the most recent fully closed candle at `now`. */
export const lastClosedBar = (now = Date.now()) => barOpen(now) - BAR_MS
/** Open time of the most recent fully closed 1h candle at `now`. */
export const lastClosedHour = (now = Date.now()) => Math.floor(now / HOUR_MS) * HOUR_MS - HOUR_MS
/** Absolute bar number (monotonic, restart-safe clock for cooldowns / pauses / windows). */
export const barIndex = (t: number) => Math.floor(t / BAR_MS)
/** After a bar closes, how long a bot waits for lagging symbols before evaluating the bar without them. */
export const BAR_GRACE_MS = 10 * 60_000
/** A UTC day = BARS_PER_DAY bars; the day's last bar opens at 23:00 UTC at 1h (closes at 00:00). */
export const isDayEndBar = (t: number) => t % DAY_MS === DAY_MS - BAR_MS
/**
 * Start of the UTC calendar week containing `t`: Monday 00:00 UTC. Epoch day 0 (1970-01-01) was a
 * Thursday, so a UTC week begins at `(t - 4 days) / 7 days` (exact integer maths, no timezone).
 */
export const weekStart = (t: number) => Math.floor((t - 4 * DAY_MS) / WEEK_MS) * WEEK_MS + 4 * DAY_MS
/** Live mode: a closed bar is only evaluated (and its entry executed) within this long after it closed. Older bars are SKIPPED, never replayed. */
export const LIVE_BAR_MAX_AGE_MS = 15 * 60_000

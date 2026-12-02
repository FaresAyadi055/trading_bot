// Dynamic range trailing stop (bot/TRAIL_PLAN.md §4).
//
// A pure state machine: one call per CLOSED 1s kline, no I/O and no clock. The caller persists the
// returned state and acts on the action; src/trail_service.ts does the wiring.
//
// Why 1s bars: the constants were measured on 1s returns (`scale` converts the 1h ATR into a
// per-tick variance) and the rule is intrabar (`low <= S`). Evaluating it on 1h OHLC would make
// the up/down intensity terms meaningless.
import { P } from './params'

/** Minimal OHLC of a closed bar; `Candle` is structurally assignable (extra `v` is fine). */
export interface ClosedBar { t: number; o: number; h: number; l: number; c: number }

export interface TrailState {
  /** Real fill price of the entry (never the signal reference price). */
  entry: number
  /** ATR14 of the 1h signal bar, frozen at entry. */
  atr: number
  /** B0 = stopAtr * atr. */
  b0: number
  /** Current stop level. Monotonic non-decreasing. */
  s: number
  /** Highest close since entry. */
  peak: number
  /** Close of the previously processed bar (entry until the first bar). */
  prevClose: number
  /** Open time of the last processed bar, for duplicate/out-of-order protection. */
  lastBarTs: number | null
  /** Last `windowTicks + 1` closes, oldest first. Rebuilt from REST backfill after a restart. */
  closes: number[]
}

export type TrailExitWhy = 'stop' | 'lag'
export type TrailAction = { kind: 'hold' } | { kind: 'exit'; level: number; why: TrailExitWhy }

/** Fresh state at the real fill. `seedCloses` are pre-entry 1s closes, oldest first. */
export function newTrail(entry: number, atr: number, seedCloses: number[] = []): TrailState {
  if (!Number.isFinite(entry) || entry <= 0) throw new Error(`trail: entry must be a positive finite price (got ${entry})`)
  if (!Number.isFinite(atr) || atr <= 0) throw new Error(`trail: atr must be positive and finite (got ${atr})`)
  const b0 = P.trail.stopAtr * atr
  return {
    entry,
    atr,
    b0,
    s: entry - b0,
    peak: entry,
    prevClose: entry,
    lastBarTs: null,
    closes: cleanSeed(seedCloses),
  }
}

/** Defensive copy (the state is persisted as JSON; callers may keep a reference for the dashboard). */
export function cloneTrail(st: TrailState): TrailState {
  return { ...st, closes: st.closes.slice() }
}

/** Per-tick variance implied by the 1h ATR, used to normalise the intensity terms. */
export function trailScale(st: TrailState): number {
  return (st.atr / st.entry) ** 2 / P.trail.atrSeconds
}

/**
 * Mean of the squared one-sided returns over the last `windowTicks` returns, divided by `scale`.
 * `I ≈ 1` under the volatility implied by the 1h ATR; it grows when the last minute is more
 * volatile than that. Fewer than two closes, or an unusable price, yields `0` (no tilt).
 */
export function intensity(st: TrailState, side: 'up' | 'down'): number {
  const a = st.closes
  const scale = trailScale(st)
  if (a.length < 2 || !(scale > 0) || !Number.isFinite(scale)) return 0
  let sum = 0
  let n = 0
  const from = Math.max(1, a.length - P.trail.windowTicks)
  for (let i = from; i < a.length; i++) {
    const prev = a[i - 1]!
    const cur = a[i]!
    if (!(prev > 0) || !(cur > 0) || !Number.isFinite(prev) || !Number.isFinite(cur)) continue
    const r = Math.log(cur / prev)
    if (!Number.isFinite(r)) continue
    const v = side === 'up' ? Math.max(r, 0) : Math.max(-r, 0)
    sum += v * v
    n++
  }
  return n > 0 ? sum / n / scale : 0
}

/**
 * Apply one closed 1s bar.
 *
 * Order matters and is part of the spec:
 *   1. the stop set on the PREVIOUS bar is checked against this bar's low (gap fill at the open);
 *   2. the return window absorbs this close;
 *   3. a new close high raises S by `1/(1 + kUp*I_up)` of the gain;
 *   4. a down close below entry tightens S toward entry, scaled by drawdown and `I_down`;
 *   5. the lag cap keeps the band at most B0 wide, so S >= close - B0;
 *   6. if S is at or above the close, exit at the close.
 */
export function onClosedBar(st: TrailState, bar: ClosedBar): TrailAction {
  if (!Number.isFinite(bar.c) || !(bar.c > 0)) return { kind: 'hold' }
  if (st.lastBarTs != null && bar.t <= st.lastBarTs) return { kind: 'hold' } // duplicate / out of order

  // 1. the stop level from the previous bar governs this bar's low
  if (bar.l <= st.s) return { kind: 'exit', level: Math.min(bar.o > 0 ? bar.o : st.s, st.s), why: 'stop' }

  // 2. extend the return window with this close
  const prev = st.prevClose
  st.closes.push(bar.c)
  while (st.closes.length > P.trail.windowTicks + 1) st.closes.shift()

  // 3. new close high: bank a slack-limited part of the gain
  if (bar.c > st.peak) {
    const iUp = Math.max(0, intensity(st, 'up'))
    const ratio = 1 / (1 + P.trail.kUp * iUp)
    st.s += ratio * (bar.c - st.peak)
    st.peak = bar.c
  // 4. loss-side tightening: only on a down close that is still below entry
  } else if (bar.c < prev && bar.c < st.entry) {
    const iDown = Math.max(0, intensity(st, 'down'))
    const tight = P.trail.kDown * (st.entry - bar.c) * (1 + P.trail.gDown * Math.min(iDown, P.trail.downCap))
    st.s = Math.max(st.s, st.entry - st.b0 + tight)
  }

  // 5. lag cap: the band may never exceed B0
  st.s = Math.max(st.s, bar.c - st.b0)
  st.prevClose = bar.c
  st.lastBarTs = bar.t

  // 6. never leave the stop at or above the price
  if (st.s >= bar.c) return { kind: 'exit', level: bar.c, why: 'lag' }
  return { kind: 'hold' }
}

/**
 * Raise the stop to at least `level` (monotonic max). Used by engine floors such as the kill
 * switch / bear tightening; never used to loosen. Returns the new level.
 */
export function applyFloor(st: TrailState, level: number): number {
  if (Number.isFinite(level)) st.s = Math.max(st.s, level)
  return st.s
}

function cleanSeed(seed: number[]): number[] {
  const out: number[] = []
  for (const c of seed) {
    if (Number.isFinite(c) && c > 0) out.push(c)
  }
  return out.slice(-(P.trail.windowTicks + 1))
}

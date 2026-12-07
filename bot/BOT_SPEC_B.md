# Strategy B — Bollinger rebound + expansion (1h, long-only, test mode)

Strategy B runs beside A as a **per-bot** choice (`bots.strategy = 'B'`). It shares A's dynamic universe,
whole-cash sizing, one-position slot, costs, and dashboard configuration model (capital, take-profit,
breakeven, trailing, cooldown). It is only offered in `MODE=test` for now; the live engine refuses to create a
B bot.

Goal: capture short-lived 10–20% spikes (especially altcoins) by entering market rebounds and re-entering
several times during a sustained breakout.

## Indicators (closed 1h bars)

| element | value |
|---|---|
| Bollinger bands | SMA(20), population std, ±2.0σ |
| bandwidth | `(upper − lower) / mid` |
| bandwidth percentile | prior 300-bar rank (current bar excluded) |
| squeeze | bandwidth percentile ≤ 0.30 on any of the last 5 bars |
| expansion | current bandwidth ≥ 1.15 × SMA20(bandwidth) |
| `%B` | `(close − lower) / (upper − lower)` |
| RSI | Wilder RSI14 |
| ATR / ATR% | ATR14; `atr14 / close` |
| EMA200 / EMA50 | EMA200 is the trend gate; EMA50 + RSI14 on BTCUSDT is the BEAR stabilization guard |

## Entries

* **Mode R — lower-band washout reclaim.** Within the last 3 bars the low undercut the lower band (or a close
  finished below it), then the current bar closes back above the lower band, above its open, in the upper half
  of its range, and below the mid-band. RSI14 on the previous bar must be at or below the regime's
  `rsiWashout` (or a fresh band undercut must exist).
* **Mode E — fresh upper-band break / expansion.** The current close is above the upper band and the previous
  close was not. A squeeze or an expansion must be present. The close must not be more than
  `extensionAtrE` ATR above the upper band (no chasing), and it must be above EMA200.

Mode E is the primary continuation entry; Mode R is the primary BEAR entry.

## Filters (hard gates, before scoring)

| filter | BULL | NEUTRAL | BEAR |
|---|---|---|---|
| Mode R volume / ceiling | 1.5× / 5× | 1.6× / 5× | 2.0× / 6× |
| Mode E volume / ceiling | 1.8× / 6× | 1.9× / 6× | 2.2× / 7× |
| ATR percentile floor R / E | 0.50 / 0.50 | 0.55 / 0.55 | 0.65 / 0.60 |
| ATR% floor R / E | 0.5% / 0.5% | 0.5% / 0.5% | 0.7% / 0.6% |
| 30-day median hourly USD | ≥ $250k | ≥ $250k | ≥ $250k |
| EMA200 | R only in NEUTRAL; E always | R: close > EMA200; E: close > EMA200 | E: close > EMA200 |
| BTC stabilization | — | — | RSI14 > 30 or close > EMA50 on BTCUSDT |
| relative strength | — | — | E: rsPct ≥ 0.70 |

B is **not disabled in BEAR**: relief rallies are exactly where a long-only rebound strategy earns. BEAR instead
demands a deeper washout, more volume, stronger relative strength for Mode E, a stable BTC, and faster exits.

## Score and minimums

| component | R weight | E weight |
|---|---|---|
| washout depth / RSI | 0.35 | — |
| bandwidth expansion / break strength / squeeze | — | 0.30 |
| volume (capped at 3×) | 0.20 | 0.25 |
| volatility (ATR percentile) | 0.20 | 0.20 |
| relative strength (rsPct) | 0.25 | 0.25 |

Minimum score: R 0.50 / 0.62 / 0.72 and E 0.50 / 0.62 / 0.82 in BULL / NEUTRAL / BEAR.

The cost gate is unchanged: round-trip cost ≤ `0.525` × the worst-case hard-stop distance (fees + 5× stop
slippage). B's smaller stop therefore makes the gate stricter automatically.

## Exits and risk

| element | BULL | NEUTRAL | BEAR |
|---|---|---|---|
| initial stop R / E | 1.5 / 1.5 ATR | 1.5 / 1.5 ATR | 1.5 / 1.25 ATR |
| hard stop R / E | 2.0 / 2.0 ATR | 2.0 / 2.0 ATR | 1.5 / 2.0 ATR |
| trail R / E | 1.0 / 1.5 ATR | 1.0 / 1.5 ATR | 1.0 / 1.0 ATR |
| stagnation | 12 bars < +0.5R | 10 bars < +0.5R | 6 bars < +0.5R |
| time stop R / E | 36 / 36 bars | 30 / 36 bars | 18 / 24 bars |

* Whole cash per entry; one position slot.
* Stop-to-breakeven is optional and off by default in the B preset; the ATR trail stays on.
* `no_cooldown` is on in the B preset so a sustained breakout can be re-entered. A **losing** B exit still
  waits `lossCooldownBars = 3` bars to avoid re-buying the same failed washout.
* Account-level protections (drawdown pause, rolling-loss cap, per-strategy degradation) apply exactly as for A.
* Take-profit preset: +12% of entry capital (the dashboard can change it per bot).

## State and dashboard

* `bots.strategy` (`'A' | 'B'`), schema v16; existing bots migrate to `'A'`.
* Pending orders and positions carry `mode?: 'R' | 'E'`.
* `frozenUntil`, `rHistory` and `day.signals` are keyed by strategy, so A and B degradation never cross.
* New Bot shows an A/B dropdown; B is disabled outside test mode.

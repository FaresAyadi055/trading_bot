# binance spot tradign bot design 
## Donchian parameters 1H:
(All lengths below are in bars. They were specified on 4h candles and are applied unchanged to 1h candles, so each window now covers 4x less wall-clock time; re-validate before trading real funds.)

| element | suggested | reason |
|---|---|---|
| `donchian` | **40, current bar excluded** | Keep |
| `ema` | **200, `adjust=False`, `min_periods=400`** (or SMA-seeded) | Seed weight is still about 13% at bar 200; 400 bars cuts it to about 2% and screens out young listings |
| `volume_mult` | **1.5 × `volSma20`**, plus **ceiling 5×** | 1.2x passes about 35-45% of bars; the ceiling rejects blow-off candles |
| extension gate | **skip if close > level + 2.0 ATR** | Late entries have poor stop-to-reward |
| initial stop | **`entry − 2.0 × ATR14`** (capped to the TP's net profit when a take-profit is set) | Keep |
| hard stop | **`entry − 2.0 × ATR14`**, resting intrabar; capped so hard-stop + 5× slip ≤ TP net profit (1:1) | The sizing distance is the realized risk budget |
| resting stop ratchet | **`max(hardStop, trailStop)`**, updated each scan | The exchange order is the same level as the software trail, so it cannot exit earlier or later than the strategy |
| trail | **`highest close − 2.0 × ATR14`** | The 1h ATR trail; never loosens |
| disable trailing | **optional, off by default**: skip the trail (and kill-switch/bear-regime tighten); the stop stays at the initial level. The stop-to-breakeven floor still applies when enabled | Locks the risk at the entry stop while allowing a breakeven floor |
| trail exit | **same** | Keep |
| stop-to-breakeven | **optional, off by default**: without a TP, after `maxUnrealizedR ≥ 0.5R`; with one, at 50% of the distance to the TP; floor both stops at net breakeven + 0.15 ATR | Protects a winner without waiting for the bar close |
| time stop | **`barsHeld ≥ 48`** (keep) | Safety valve only |
| stagnation exit | **exit at bar 24 if max unrealized < +1R** | Frees capital under one-trade-at-a-time |
| sizing | **whole cash per entry** (the bot's capital allocation is the risk budget) | No separate risk % or position cap; the worst-case stop distance defines the loss |
| stop band gate | **drop**, or make the stop structure-based so it varies | Redundant when the stop is always exactly 2.0 ATR |
| score weights (A) | **same starting weights**, run ablations | Confirm each term adds value and isn't correlated with another |
| caps | **breakout term peaks at ~1.0 ATR then declines** (or keep cap plus the 2 ATR gate); volume cap 3.0× | A 3 ATR breakout shouldn't score the same as a 1 ATR one |
| dataOk | **≥ 400 bars**, contiguous, finite | Matches the EMA warmup |
| costs: fee | **0.001/side** (0.00075 with BNB) | Keep |
| costs: slip | **0.001-0.002 for alts**, tiered by 1h-bar dollar volume (0.0005 for BTC/ETH; 10 bps ≥ $25M/bar, 15 bps ≥ $6.25M/bar) | Mid-cap alts at breakout opens cost more; thresholds are the 4h $100M/$25M divided by four |
| costs: stop slip | **stress test at 5×** | Stops fill in the worst conditions |
| cost gate | **round-trip cost ≤ 0.525 × the 2.0 ATR risk** | Keeps the same absolute cost allowance as the 4h calibration (0.15 × 3.5 = 0.525 × 2.0 ATR) |

## Universe Filter Conditions:
## Universe filter for Donchian-40 / EMA200 / 1h long-only

These filters select assets where this specific setup has structural reasons to work: enough liquidity to enter and exit cleanly, enough volatility to pay for costs, and a tendency to trend rather than chop. All are computed on closed bars and refreshed twice a day, at **00:00 and 11:45 UTC**.

| # | filter | condition | why |
|---|---|---|---|
| 1 | **Eligibility** | status TRADING, quote = USDT, spot allowed, no `Monitoring` or `bStocks` tag (`Seed` listings are allowed; `Monitoring` is allowed in paper mode `MODE=test`), not a stablecoin, leveraged token, or wrapped/pegged asset (WBTC, WBETH, etc.) | Pegged, leveraged and tokenized-equity assets have no real crypto breakouts and distort rankings |
| 2 | **Liquidity** | 24h quote volume ≥ $2M over the 24 closed 1h bars **and** 30-day median daily dollar volume ≥ $1.5M | filters low-volume markets while the median rejects one-off volume spikes |
| 3 | **History** | at least 450 contiguous 1h bars (about 19 days), no gaps | Matches `dataOk` at 400 bars, plus a buffer for the Donchian-40 and ATR warmup |


## filtering results (2026-11-28 snapshot):
### layer 1: 3756 => 357 assets
### layer 2: 357 => 43 assets
### layer 3: removes 0 ~ 5 assets
### universe size: 40 ~ 60 assets (cap 60)


**Notes**
- **Use structural properties, not strategy results.** Don't select pairs by how well this strategy backtested on them, since that is in-sample selection and will overfit. Filters 6-8 are properties of the price series, not of the strategy's P&L.
- **Cross-asset correlation.** Many alts move with BTC, so one-trade-at-a-time matters here. If the top-ranked candidates are all alts in the same sector, the score ranking is picking essentially the same bet. Optionally cap the universe at 3-5 names per sector or a high-correlation cluster.
- **Stale-pair check each scan.** Between the 00:00 and 11:45 UTC refreshes, re-verify status and spread, and drop a pair on a delisting or monitoring announcement. Never drop the symbol of an open position.
- **Backtest it point-in-time.** Rebuild the universe at each scan slot using only data available at that moment, including delisted pairs. Otherwise filters 3 and 9 leak look-ahead information.
- **Check filter value individually.** As with the entry filters, remove each one and compare expectancy and drawdown. Filters 6, 8, and 10 are the most likely to matter, and 9 is the most likely to be redundant with the entry rules.
- **Thresholds are starting points.** Liquidity and spread levels depend on your account size. Scale 3-5 to your position size, and if you trade a small account, you can relax them.

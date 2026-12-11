# Binance spot trading bot — strategy, risk and universe specification

Entry strategies are **pluggable modules** in `src/strategies`. Every bot runs one selected strategy (`donchian`,
`bollinger-squeeze` or `bollinger-reclaim` by default); an unregistered id manages open positions but scans no
entries. Everything below (stops, trail, TP/SL, sizing, costs, universe) is shared by every strategy.

(All lengths below are in bars. The bot runs on 1h candles; a window covers 4× less wall-clock time than the same
window on 4h candles. Re-validate before trading real funds.)

## Shared position risk

| element | value | reason |
|---|---|---|
| initial stop | **`entry − stopAtr × ATR14`**, global setting, default **1.0 ATR** on a 0.5 grid (capped to the take-profit's net profit) | Dashboard → Risk settings; applies to every bot on its next entry |
| hard stop | **`entry − stopAtr × ATR14`**, resting intrabar, kept in sync with the initial stop; capped so hard-stop + 5× slip ≤ the TP net profit (1:1) | The sizing distance is the realized risk budget |
| resting stop ratchet | **`max(hardStop, trailStop)`**, updated each scan | The exchange order is the same level as the software trail, so it cannot exit earlier or later than the strategy |
| trail | **`highest close − 2.0 × ATR14`** | The 1h ATR trail; never loosens |
| disable trailing | **optional, off by default**: skip the trail and the kill-switch tighten; the stop stays at the initial level. The stop-to-breakeven floor still applies when enabled | Locks the risk at the entry stop while allowing a breakeven floor |
| trail exit | close below the stop → exit at the next open | Keep |
| stop-to-breakeven | **optional, off by default**: without a TP, after `maxUnrealizedR ≥ 0.5R`; with one, at 50% of the distance to the TP; floor both stops at net breakeven (no extra buffer) | Protects a winner without waiting for the bar close |
| take-profit | **`tpAtr × ATR14` above every fill**, global setting, default **3.0 ATR** on a 0.5 grid, stored as the equivalent percentage of entry capital (the per-bot value is overwritten on the fill) | Dashboard → Risk settings; applies to every bot on its next entry |
| time stop | **`barsHeld ≥ 48`** | Safety valve only |
| stagnation exit | **exit at bar 24 if max unrealized < +1R** | Frees capital under one-trade-at-a-time |
| sizing | **whole cash per entry** (the bot's capital allocation is the risk budget) | No separate risk % or position cap; the worst-case stop distance defines the loss |
| dataOk | **≥ 400 bars**, contiguous, finite ATR/indicator warmup | Indicators must be finite and gap-free |

## Costs

| element | value | reason |
|---|---|---|
| fee | **0.001/side** (0.00075 with BNB) | Keep |
| slippage | **0.001-0.002 for alts**, tiered by 1h-bar dollar volume (0.0005 for BTC/ETH; 10 bps ≥ $25M/bar, 15 bps ≥ $6.25M/bar) | Mid-cap alts at breakout opens cost more; thresholds are the 4h $100M/$25M divided by four |
| stop slippage | **stress test at 5×** | Stops fill in the worst conditions |

## Universe filter

These filters select assets with enough liquidity to enter and exit cleanly, enough volatility to pay for costs, and a
tendency to trend rather than chop. All are computed on closed bars and refreshed twice a day, at **00:00 and 11:45
UTC**.

| # | filter | condition | why |
|---|---|---|---|
| 1 | **Eligibility** | status TRADING, quote = USDT, spot allowed, no `Monitoring` or `bStocks` tag (`Seed` listings are allowed; `Monitoring` is allowed in paper mode `MODE=test`), not a stablecoin, leveraged token, or wrapped/pegged asset (WBTC, WBETH, etc.) | Pegged, leveraged and tokenized-equity assets have no real crypto breakouts and distort rankings |
| 2 | **Liquidity** | 24h quote volume ≥ $2M over the 24 closed 1h bars **and** 30-day median daily dollar volume ≥ $1.5M | filters low-volume markets while the median rejects one-off volume spikes |
| 3 | **History** | at least 450 contiguous 1h bars (about 19 days), no gaps | Matches `dataOk` at 400 bars plus a buffer for indicator warmup |


## Filtering results (2026-11-28 snapshot):
### layer 1: 3756 => 357 assets
### layer 2: 357 => 43 assets
### layer 3: removes 0 ~ 5 assets
### universe size: 40 ~ 60 assets (cap 60)


**Notes**
- **Use structural properties, not strategy results.** Don't select pairs by how well a strategy backtested on them,
  since that is in-sample selection and will overfit. The filters are properties of the price series, not of any
  strategy's P&L.
- **Cross-asset correlation.** Many alts move with BTC, so one-trade-at-a-time matters here. If the top-ranked
  candidates are all alts in the same sector, the score ranking is picking essentially the same bet. Optionally cap the
  universe at 3-5 names per sector or a high-correlation cluster.
- **Stale-pair check each scan.** Between the 00:00 and 11:45 UTC refreshes, re-verify status and spread, and drop a
  pair on a delisting or monitoring announcement. Never drop the symbol of an open position.
- **Backtest it point-in-time.** Rebuild the universe at each scan slot using only data available at that moment,
  including delisted pairs. Otherwise the filters leak look-ahead information.
- **Check filter value individually.** Remove each filter and compare expectancy and drawdown.
- **Thresholds are starting points.** Liquidity and spread levels depend on your account size. Scale them to your
  position size, and if you trade a small account, you can relax them.

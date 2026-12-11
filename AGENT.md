# AGENTS.md — project status, architecture and remaining tasks (per-bot strategies, schema v18)

Read `README.md` first. Entry strategies are plug-ins in `src/strategies`; every bot runs one registered strategy
(`donchian`, `bollinger-squeeze` or `bollinger-reclaim`). The
universe and shared risk rules are documented in `bot/BOT_SPEC.md`. Keep this file current when you change anything.

## Commands
```sh
bun install
cp .env.example .env     # set ACCESS_TOKEN, MODE=live|test; live also needs BINANCE_API_KEY/SECRET (Telegram optional)
bun run dev              # http://localhost:3000/bot  (hot reload; dashboard also at /bot/dashboard)
bun test                 # unit + lifecycle + notification + migration + capital + live-execution + security tests (in-memory sqlite, MockExchange)
bun run smoke            # end-to-end: app + worker against a mock Binance server and a mock account (no credentials needed)
bun run tunnel           # standalone tunnel (the app starts it automatically when TUNNEL=true)
```
`bun run parity` is a legacy no-op: the Python reference implements the old Donchian/VCEB pipeline and no longer
matches the modular engine (the Donchian rules themselves are restored in `src/strategies/donchian.ts`).

## Architecture
| Piece | File | Role |
|---|---|---|
| HTTP app | `src/index.ts` (router in `src/http.ts`) | Security middleware, REST API, streams `public/index.html`; starts the worker, syncs the pulled-symbol list after every state change. No in-memory caches. |
| Security | `src/security.ts` | HTTPS enforcement for public addresses (loopback + private LAN exempt), persistent signed HttpOnly session cookie (Max-Age + Expires), Bearer tokens, per-IP auth lockout + API budget, security headers. Forwarded headers are trusted only from the local tunnel/proxy; the same-origin check on cookie writes uses the browser-visible host/scheme so it works behind a TLS-terminating proxy. |
| Config | `src/config.ts` | `MODE` (`live`\|`test`), keys, execution base (`BINANCE_BASE_URL`) vs data base (`BINANCE_DATA_URL`, mainnet) vs product-tag metadata (`UNIVERSE_TAGS_URL`), paper-account settings, poll / slippage / HTTP-hardening settings. Fails fast on missing `ACCESS_TOKEN` / `MODE`; API keys are required in live mode only (`NODE_ENV=test`, `NO_EXCHANGE=1` and paper mode inject a simulated exchange). |
| Tunnel | `src/tunnel.ts` | `TUNNEL=true` starts a supervised temporary Cloudflare quick tunnel on boot: cloudflared is restarted with exponential back-off when it exits, and the new URL (with the dead one) is sent to Telegram. `TUNNEL_QUICK=false` uses a named tunnel (`TUNNEL_CONFIG`, stable hostname, restart logged but not re-sent). `TRUST_PROXY` defaults to 1 while the tunnel is on. `tunnelStatus()` feeds `/api/status`. A tunnel failure is logged and never stops the app. |
| Exchange | `src/exchange.ts` | `Exchange` interface (`balances`, `prices`, `buy`, `sell`, `placeStop`, `cancelOrder`, `orderStatus`, `tradable`). `SpotExchange` is the live mainnet venue: MARKET orders, LOT_SIZE rounding, client order ids, `STOP_LOSS` with a `STOP_LOSS_LIMIT` fallback; signed requests percent-encode the query *before* signing. `PaperExchange` (`MODE=test`) uses real mainnet prices but simulated fills and a fake `paper_account` balance in `data-test/`. `setExchange()` injects a mock. |
| Paper account | `src/exchange.ts`, `data-test/trading.sqlite` | `MODE=test` copies the live DB once (`VACUUM INTO`) into `data-test/`, seeds fake USDT (`PAPER_START_USDT`, or enough to back the copied bots) plus the base assets of copied open positions, and simulates buys/sells/stops. `POST /api/paper/capital` / dashboard **+ add test capital** credits more. Live mode never reads these tables. |
| Capital ledger | `src/capital.ts` | Real balances vs the bots' sub-allocations: `unallocated = free USDT − Σ bot cash`, `allocated = Σ(cash + position cost)`. `assertAllocatable` / `assertBacked` guard create, capital increase (request *and* apply time) and activate; `snapshot()` feeds `GET /api/capital` and detects drift (USDT and held-asset shortfalls). |
| Live executor | `src/live.ts` | Turns the engine's decisions into real orders right after each bar: per-bot lock, fresh-balance capital guard before every buy, sell retries with back-off, **resting stop placement/ratchet/reconciliation**, market-sell backstop (`monitorTick`), intrabar take-profit trigger, `closeBotNow` for `when=now` API actions. Books the actual fill (`order_ref`). `priceTick` (1s) fires stop / take-profit from the websocket feed; `monitorTick` (15s) reconciles the resting order and is the REST fallback. |
| Price feed | `src/feed.ts` | One combined `@kline_1s` websocket for the symbols of **open positions and pending buy-stop entries** (empty when flat). Refreshed by `syncPriceFeed()` after every state change; reconnects with back-off, ignores ticks older than `FEED_STALE_SECONDS`. It never touches the DB or the engine: `priceTick` reads it and, when a level is crossed, asks the executor to sell. |
| Worker | `src/worker.ts` | The only code calling the *public* candle/universe REST (the paper exchange additionally reads `ticker/price`). One timer wakes ~5s after each 1h boundary; rate limiter (≤1200 weight/min, request spacing, 429/418 `Retry-After`), skips symbols that already have the latest closed candle, retries lagging symbols for 10 min. Also runs the **universe scan** twice a day (00:00 and 11:45 UTC): one `exchangeInfo` + `ticker/24hr` + the public product metadata (`Monitoring`/`bStocks` tags), the $1M/24h ticker pre-filter, then one 722-bar 1h kline request per survivor (history check + 30-day median + exact 24h volume) and `selectUniverse()`. |
| Universe | `src/universe.ts`, `src/universe_store.ts` | Three-layer filter (`eligibleSymbol`; liquidity = 24h quote volume ≥ $2M **and** 30-day median daily dollar volume ≥ $1.5M; `historyCheck` ≥450 contiguous bars), then `selectUniverse()` ranks by 24h volume and applies `maxAssets` (default 60); persistence of every candidate and the selected list in `meta.universe_max_assets`. `Monitoring` and `bStocks` tags are excluded in both paper and live mode — there is no test-only eligibility override. |
| Runner | `src/runner.ts` | On `cycleDone`: upsert candles (rolling window), per bot evaluate the live bar(s) (`processBot`; bars older than `LIVE_BAR_MAX_AGE_MS` = 15 min are dropped by `skipStaleBars`, never replayed), persist atomically per bar, refresh `symbol_features`, GC. On `cycleDone` the app then calls `executeAll()`. |
| Features | `src/features.ts`, `src/indicators.ts` | Generic indicators only: EMA50/EMA200 (`adjust=False`, EMA200 `min_periods=400`), Wilder ATR14, Donchian-40 high/low, Bollinger 20/2σ (mid/upper/lower/width/percentile/`%B`), vol SMA20/ratio, 24-bar volume median/ratio, Kaufman ER-20, rel. return 60, ATR percentile, median USD volume, `dataOk` (≥400 contiguous finite bars). No entry signal lives here. |
| Strategies | `src/strategies/*`, `src/params.ts` | Registry (`registerStrategy`, `strategies`, `strategyName`, `strategyCatalog`) shipping `donchian`, `bollinger-squeeze` and `bollinger-reclaim`. A `Strategy` gets `{ row, universe, series?, index?, market? }` and returns `{ score?, stopAtr?, detail?, entry?: { trigger, validBars }, blocked? }` or `null`; `requiresMarket` makes its bots pull `BTCUSDT`. Strategies read `P.risk.stopAtr` at evaluate time, so the global setting applies without a restart. `src/params.ts` holds the defaults; `src/risk_store.ts` loads/persists the global stop/TP overrides. |
| Weekly guard | `src/weekly.ts` | After the UTC week closes (Monday 00:00, once the week-end bar has been processed), sum the net PnL of every SELL booked in `[weekStart - 7d, weekStart)`. A negative week deactivates **all** active bots: flat ones immediately (queued entries dropped), in-trade ones via `pending_action` after their position exits (no forced market sell). One `weekly` Telegram summary; `meta.weekly_checked_week` makes it run once per week. `WEEKLY_LOSS_DEACTIVATE=0` disables the action. |
| Engine | `src/engine.ts` | `stepBot`: pipeline (pause/cooldown → pending order at the open → manage position → scan the bot's selected strategy → bookkeeping). Pending entries may carry a buy-stop `trigger` + `expiresBar`; the simulated path fills at `max(open, trigger)` while valid. `StepOpts.series` and `StepOpts.market` give strategies history and the BTC regime. Whole-cash sizing (the capital allocation is the risk budget) with the worst-case stop distance (hard stop + 5× stop slippage), fees, R accounting, protections, resting-stop ratchet, stagnation exit, time stop, take-profit fixed at `P.risk.tpAtr` ATR from every fill (`entryTakeProfitPct` overwrites `bot.tp_pct` with the exact percentage equivalent; `takeProfitPrice` nets the exit fee/slip; intrabar `TAKE_PROFIT` exit). `P.risk.stopAtr`/`hardStopAtr`/`tpAtr` are mutable and persisted by `src/risk_store.ts`; defaults are 1 ATR / 1 ATR / 3 ATR. The TP target also caps the initial/hard stops at its net unit profit (minimum 1:1 payoff); optional per-bot stop-to-breakeven (`breakevenPrice`; +0.5R of the initial-stop distance without a TP, 50% of the TP distance with one; floors both stops at net breakeven, then trails up). The classic 1h ATR trail: `P.risk.stopAtr` initial/hard stop, 2 ATR trail from the highest close, and the same level as the exchange resting stop (`max(hardStop, stop)`), so the software trail and the live order cannot diverge. Pure function of (bot, state, rows). Two paths: **simulated** (unit tests) and `live` (`StepOpts.live`): the engine only decides; `applyLiveEntry` / `closePosition(..., real fill)` book what `live.ts` actually got from the exchange. |
| Bot service | `src/bots.ts`, `src/validate.ts` | Create/edit/activate/deactivate/delete, wait-for-exit pending actions, views, JSON export, `neededSymbols()`, universe→bot snapshot sync, GC; hand-written request validation. Assets are no longer user-editable. |
| Notifications | `src/messages.ts`, `src/summary.ts`, `src/notify.ts` | Messages are composed when the event happens and written to the `notifications` outbox in the same transaction as the bar; `flushNotifications` delivers and deletes them. Daily summary builder. |
| Schema | `schema.sql`, `src/schema.ts`, `src/migrate.ts` | Locked schema v18 (`universe`, paper tables, `bots.strategy`, `bots.tp_pct`, `bots.breakeven`, `bots.no_trailing`, `bots.no_cooldown`; the old `bots.all_in`, `bots.trail_mode` and `bots.score_tolerance_pct` columns were dropped), applied idempotently; v1–v17 databases are upgraded in place. v17 strips the retired strategy state (regime/frozenUntil/rHistory) and drops unfilled entries; v18 adds `bots.strategy` with a `donchian` default so existing bots keep trading. Open positions keep their stops. |
| Dashboard | `public/index.html` | Vanilla client-side rendering; sign-in exchanges the access token for an HttpOnly session cookie; LIVE/TEST badge, dynamic-universe panel (selection, max size, refresh), capital panel (`/api/capital`), **Risk settings** button next to **+ New bot** (global stop/default take-profit in 0.5 ATR steps via `/api/risk`), live prices streamed directly from Binance's combined `miniTicker` websocket (`binanceWs` from `/api/status`; no REST price polling). No manual asset picker. |

Recovery: all state is in SQLite (WAL). Every processed bar commits bot cash + `bot_state` + transactions + events +
outbox rows in one transaction and advances `bot_state.last_processed_bar`, so a crash re-processes at most the bar that
was in flight, never twice. **There is no catch-up replay.** On restart, bars that closed while the process was down are
skipped (`skipStaleBars`: `barsHeld` / cooldown advance, `skipped_bars` counter, `bars_skipped` event). There is no
connectivity heartbeat and no interrupt alert: Telegram messages come only from failed functional API requests or
rejected orders. Execution intents are persisted *before* the order is
sent (`exitNow`, `pending`); a buy is never re-sent, a sell is retried. Pending Telegram messages are re-sent (dropped
after 24h). An order that was executed but whose booking crashed is **not** auto-reconciled: the capital check reports
the drift and blocks entries until the books match the account.

Storage: candles are a rolling `WINDOW`=1000 rows/symbol; `symbol_features` is one row/symbol (overwritten each bar);
`universe` is one row/candidate (replaced per scan, small); candles/features of symbols nobody references are purged.
Growing tables: `bots`, `bot_state` (1 row/bot), `transactions`, `events` (capped at 200/bot). Deleting a bot cascades
everything it owns. `notifications` is a transient outbox.

## Data pulling and universe rules
- `neededSymbols()` = for each **active** bot: the symbol it holds / has an order pending on, else its whole `assets`
  list. `bots.assets` is a snapshot of the global selected universe, refreshed by `syncUniverseToBots()` (a held symbol
  is always kept). The worker fetches exactly that set.
- The universe is global, not per bot. It is rebuilt twice a day (00:00 and 11:45 UTC) or on `POST /api/universe/refresh`,
  and its maximum size lives in `meta.universe_max_assets` (API-editable, default 60).
- Between scans the worker only fetches the 1h candle tails for the selected symbols; a delisted / non-trading symbol is
  deselected by the next scan (never a symbol with an open position).
- Referenced-but-not-pulled symbols keep their stored candles; on resume the worker fetches forward from the newest
  stored candle (or the latest 1000 if the gap is > 990 bars), so series stay contiguous.

## Live-version decisions
- `MODE=live` → Binance spot on `api.binance.com`. `MODE=test` → paper trading: real mainnet prices, simulated fills,
  fake USDT, own database copy under `data-test/`, no API keys. Candles always from mainnet public data.
- Spot key with *Reading* + *Spot trading*, no withdrawals, IP whitelist.
- **Resting stop on the exchange** (`STOP_LOSS`, `STOP_LOSS_LIMIT` fallback) at `max(hardStop, trailStop)`: the same level as the software trail.
  While a position is open, a 1s kline websocket triggers the stop / take-profit exit; the 15s REST monitor
  reconciles fills/cancels, recreates a missing order, keeps a market-sell backstop, and is the fallback when the
  socket is down or stale. The feed is unsubscribed when the bot is flat.
- **Optional stop-to-breakeven** (`bots.breakeven`): without a take-profit, after `maxUnrealizedR >= 0.5`; with one,
  at 50% of the distance to the TP. The engine then floors both `stop` and `restingStop` at
  `breakevenPrice(pos)` (no extra ATR buffer). The floor is a ratchet, so the exchange order is replaced and the stop
  continues to trail up normally once the trail is above the floor. Existing bots default to off (v8 migration).
- **Optional disable trailing** (`bots.no_trailing`, v15): when on, the engine skips the 1h ATR trail and the
  kill-switch tighten, so the stop stays at its initial level. The stop-to-breakeven floor still applies
  when `breakeven` is on; a stop that has already trailed is never loosened. Existing bots keep trailing (default off).
- **Per-bot cooldown override** (`bots.no_cooldown`, v12): when on, `closePosition` leaves the cooldown at 0 and the
  scan ignores an existing counter, so the next signal can enter immediately. Drawdown pause and rolling-loss cap are
  unaffected; the dashboard shows the toggle in the create/edit dialog.
- Capital ledger invariant: `Σ bot cash ≤ free USDT` at all times; every allocation increase is checked against a fresh
  balance and inserted synchronously (no await between check and write). Inactive bots keep their cash reserved.
  Fail closed when the balance is unreadable.
- Order safety: buys once (a failed/ambiguous buy drops the entry), sells retried; a buy whose fill is more than
  `MAX_ENTRY_SLIPPAGE_PCT` above the reference is refused; entries older than 15 min are dropped; client order ids
  resolve ambiguous failures before a retry.
- Telegram alerts are emitted only for failed functional API requests (candles, universe, balances, prices) and
  rejected orders, rate-limited per key. There is no connectivity probe / heartbeat message.

## Product semantics
- **One slot and one strategy per bot**: when flat the bot evaluates only its selected strategy over its whole tracked
  set each bar and the best score wins (ties by median USD volume, then symbol); while a position or pending order
  exists nothing else is evaluated. An unregistered strategy id queues nothing (an open position is still managed).
- **Buy-stop entries**: a strategy may return `entry: { trigger, validBars }`. The order stays pending until the
  trigger is crossed (simulated: `max(open, trigger)`; live: the 1s feed / monitor buys at market once the price
  reaches it) and expires after `validBars` bars.
- **Adding a strategy**: create a module exporting `Strategy { id, name, evaluate(ctx) }`, then import it in
  `src/strategies/index.ts` and call `registerStrategy()`. Persisted positions/trades keep the id, so an unregistered
  strategy's history still renders with the raw id.
- **Bar completeness**: a bar is evaluated when all tracked symbols have it, or `BAR_GRACE_MS` (10 min) after it closed.
- **Capital**: one USDT portfolio per bot. Capital updates apply only when flat; the drawdown peak is rescaled
  proportionally so a capital move never triggers / hides a drawdown pause.
- **New / reactivated bots start live from the next closed candle** (no historical backfill of decisions).
- **Wait-for-exit actions** (`when=after_exit`, default) are stored in `bots.pending_action` and applied the moment the
  bot is flat: deactivate, delete, capital updates.
- **Equity for the drawdown pause is realised cash**; the dashboard marks open positions to live prices.
- Account protections are per **bot**: cooldown, drawdown pause and rolling loss cap.
- **Weekly loss guard** is global: after each UTC week closes, the combined realized PnL of all bots is checked;
  a negative week deactivates every active bot (flat now, in-trade after exit) and sends one Telegram summary.
  It is idempotent per week (`meta.weekly_checked_week`) and waits for `last_processed_at` to pass the boundary so
  the Sunday 23:00 bar's exits are included. Disable with `WEEKLY_LOSS_DEACTIVATE=0`.
- Simulated fills (tests only): entry at next bar open × (1+slip); resting-stop fills at the level (or open if gapped)
  with `slip × 5`; KILL / TIME / stagnation / trail exits at the decision-bar close × (1 − slip).
  **Live path: every fill is the real exchange fill.**

## Notifications (Telegram)
Kinds: `buy`, `sell`, `entry_queued`, `exit_queued`, `tighten`, `blocked`, `daily`, `weekly`, `lifecycle`; every trading
message names the strategy's display name and id (`Name (id)`), or just the id when it is no longer registered.
- **Blocked** reasons: `cost_gate`, `slot_taken`, `min_notional`, `drawdown_pause`, `cooldown`, `rolling_loss_cap`,
  `entry_expired`, `capital_guard`, `exec_failed`.
  One message per bar per bot; each (symbol, strategy, reason) is alerted at most once per 24 bars (24h); all occurrences are
  counted for the daily summary.
- **Daily summary** after the 23:00 UTC bar (24th candle of the day, `isDayEndBar`): `buildDailySummary` uses `BotState.day`
  (actions, signals, blocked counts), bot status, 24h stats from the stored candles, and the global universe-filter
  funnel (symbols → eligible → volume → history, selected/cap, last scan). The full asset list is on the dashboard.
  Reset after each day end.
- `api_error`: one message per failed functional Binance request (candles, universe, balances, prices), rate-limited
  30 min per key. Also `lifecycle` messages for `ORDER FAILED` (with the Binance API error reason; rate-limited 30 min
  per bot+side) and `CAPITAL INCREASE REJECTED`.

## Status
- [x] Modular strategy refactor (schema v17): shared risk (default 1 ATR initial/hard stop resting, default 3 ATR
      take-profit, trail, breakeven, stagnation/time exits, whole-cash sizing, 5× stop-slip stress, `dataOk` ≥ 400
      contiguous bars) stays.
- [x] Global risk settings: the stop and default take-profit are editable from the dashboard on a 0.5 ATR grid,
      persisted in `meta` (`src/risk_store.ts`), and applied to every bot on its next entry.
- [x] Per-bot strategy selection (schema v18) with a dashboard dropdown: restored `donchian`, added
      `bollinger-squeeze` (buy-stop entry, 2-bar validity) and `bollinger-reclaim`; generic EMA50/Bollinger/volume
      features, BTC market gate and BTC candle pulling for the Bollinger strategies.
- [x] Dynamic universe filter (3 layers: eligibility, 24h volume ≥ $2M AND 30-day median daily volume ≥ $1.5M,
      ≥450 contiguous bars), ranked by 24h volume with a configurable cap; global and database-backed, refreshed at
      00:00 and 11:45 UTC.
- [x] Manual asset selection removed (API, validation, dashboard); bots follow the universe, a held symbol is kept.
- [x] REST optimisation: weight limiter, request spacing, 429/418 handling, batched market calls, volume pre-filter,
      and a single 722-bar 1h kline request per surviving candidate.
- [x] Spot execution with exchange-side stop-loss orders (`STOP_LOSS` / `STOP_LOSS_LIMIT`), fill reconciliation and a
      market-sell backstop; Convert removed.
- [x] Schema v5 + v4 → v5 migration (paper tables); README / AGENT / schema.sql / openapi.yml updated.
- [x] HTTP hardening (HTTPS guard, session cookie, rate limits, security headers) wired into the app.
- [x] Dynamic range trail removed (schema v14); the classic 1h ATR trail is the only stop model, executed by the 15s
      exchange-stop reconciliation.

## Remaining tasks
- [ ] **Exercise paper mode end to end** (`MODE=test`): copied database, fake capital, simulated buy/sell/stop fills,
      dashboard **+ add test capital**.
- [ ] **Run `MODE=live` with the smallest possible capital first** and verify stop placement / ratchet / fill
      reconciliation against the real exchange.
- [ ] **Auto-reconcile a crash between "order executed" and "booked".** Today the ledger reports the drift and blocks
      entries; the order is findable by its client id. A `reconcile` pass should adopt or unwind it.
- [ ] Withdraw / unrelated balances: the ledger counts the *whole* free USDT of the account.
- [ ] Calibrate the three shipped strategies on paper data before any live run (squeeze/reclaim thresholds, cost gate).
- [ ] Dashboard: pagination for very long transaction logs; per-bot candle/feature inspector; an events view
      (`GET /api/bots/:id/events` already serves it).
- [ ] Optional: per-bot Telegram toggles, token rotation endpoint.
- [ ] Deployment notes (systemd/Docker volume for `data/`), HTTPS termination in front of the token.

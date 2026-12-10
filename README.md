# Lightweight Binance spot trading bot (live version)

Trades **Donchian-40 / EMA200** breakouts ([`bot/BOT_SPEC.md`](bot/BOT_SPEC.md)) and, in paper mode, **Bollinger
rebound/expansion** setups ([`bot/BOT_SPEC_B.md`](bot/BOT_SPEC_B.md)) on 1-hour Binance spot candles with **real orders
and a resting stop-loss on the exchange**. REST for candles/universe, plus a 1s
websocket price feed while a position is open (stop / take-profit triggers), state / persistence / transaction logs in
`bun:sqlite`, a native `Bun.serve` API (zero runtime dependencies) + a client-side rendered dashboard. Designed to run on a Raspberry Pi Zero 2W (about 35 MB RSS).

| `MODE` | Execution | Funds |
|---|---|---|
| `live` | Binance **spot** (`/api/v3/*`) on `api.binance.com` | **real** |
| `test` | **paper trading**: real mainnet prices, simulated fills, fake USDT | none |
| `dual` | **both at once**: a live and a paper engine side by side, switched with the mode badge | real (live side) + none (paper side) |

```sh
bun install
cp .env.example .env        # set ACCESS_TOKEN and MODE; live also needs BINANCE_API_KEY/SECRET (Telegram optional)
bun run dev                 # http://localhost:3000/bot
bun test                    # unit + lifecycle + capital + live-execution + paper + security tests (mock exchange)
bun run smoke               # end-to-end: app + worker against a mock Binance and a mock account
```

> **Start with `MODE=test`.** It needs no Binance keys: it reads real mainnet prices but keeps the books in a
> separate `data-test/trading.sqlite` copy, so nothing it does can reach the real account. Switching to `MODE=live`
> spends real money.

## Paper trading (`MODE=test`)
- **No API keys.** The exchange is a local simulator (`PaperExchange` in `src/exchange.ts`): fills happen at the real
  public ticker price with 10 bps slippage and 0.1% fee per side, and resting stops are simulated too.
- **Its own database.** On first boot the live database (`DB_PATH`, or `TEST_DB_SOURCE`) is copied with `VACUUM INTO`
  to `data-test/trading.sqlite` (`TEST_DB_PATH`); the app then only ever opens the copy. Delete the folder or set
  `TEST_DB_RESET=1` to start over from the current live books. `DB_PATH` is never used as the working database in
  test mode, so a paper run cannot touch the live account.
- **Fake capital.** A new paper account starts with `PAPER_START_USDT` (default 10,000), or enough to back the copied
  bots. Use **“+ add test capital”** in the dashboard capital panel (or `POST /api/paper/capital`) to credit more.
- The worker still fetches real mainnet candles/universe, so the strategy is evaluated on live data.

## Running both at once (`MODE=dual`)
`MODE=dual` starts the live engine and the paper engine in parallel and lets you flip the dashboard between them by
clicking the mode badge (`LIVE ⇄` / `TEST ⇄`, remembered per browser).

- **Two processes, two databases.** `bun run start` starts a supervisor (`src/dual.ts`) that owns `PORT`, serves the
  dashboard and the token / session security, and runs the engines as child processes on loopback ports
  (`LIVE_PORT`, default `PORT+1`; `TEST_PORT`, default `PORT+2`). The live engine uses `data/trading.sqlite`, the
  paper engine `data-test/trading.sqlite`, exactly as in the single modes. A crashed engine is restarted (the other
  one keeps running); the supervisor never opens a database and never trades.
- **One universe scan.** Only the live engine scans the market. The paper engine copies the finished snapshot (assets,
  scan counters, max assets) out of the live database whenever it changes (checked every 30 s; the live file is only
  opened read-only). In the paper view the max-assets field is therefore read-only and "refresh" re-syncs from live;
  change the max or start a scan in the live view. Candle fetching is still done by each engine for its own assets.
- **API.** Calls are prefixed with the engine: `/api/live/bots`, `/api/test/bots`, … (the prefix is stripped before
  the engine sees it). An unprefixed `/api/...` call is refused with `400 mode_required`, so a script can never act on
  the wrong engine by omission. `GET /api/mode` lists both engines and their health; `/api/session` stays unprefixed.
- **Credentials.** The paper engine never receives `BINANCE_API_KEY` / `BINANCE_API_SECRET`. The live keys are required to
  start (as in `MODE=live`). `TEST_DB_RESET=1` only applies to the paper engine.
- **Telegram.** Both engines use the same `TELEGRAM_*` settings; paper messages are prefixed with `[TEST]`.
- **Tunnel.** `TUNNEL=true` starts one tunnel on the supervisor; the engines are never exposed.
- The paper database is seeded from the live one on first boot, as in `MODE=test`. The live engine is started first
  so it exists by then.

## Live version: what is different
- **Spot API key.** Create the key with *Reading* + *Spot trading*, **no withdrawals**, and whitelist the server IP.
- **Real fills are booked.** The engine only *decides*; `src/live.ts` places the order right after each 1h bar closes
  and books the actual fill (price, quantity, fee, exchange order id → `transactions.order_ref`). Nothing is simulated
  on the live path.
- **The stop-loss rests on Binance.** Right after a BUY the bot places a `STOP_LOSS` sell order (falling back to
  `STOP_LOSS_LIMIT` when the symbol rejects it) at `max(hardStop, trailStop)`. It is cancelled and
  re-placed whenever the trail ratchets. While a position is open, a **1s kline websocket** (`@kline_1s`, one combined
  stream per held symbol) feeds the stop / take-profit trigger, so the exit is queued within a second of the level
  being crossed. A slower `STOP_POLL_SECONDS` monitor reconciles the resting order — it books an exchange fill,
  recreates a missing stop, and keeps a market-sell backstop if the order could not be placed (and is also the
  fallback when the socket is down).
- **Capital ledger** (`src/capital.ts`, `GET /api/capital`, dashboard panel). The bots are sub-allocations of the real
  account: `unallocated = free USDT − Σ bot cash`, `allocated = Σ (bot cash + open position cost)`,
  `actual capital = free USDT + open position cost`. Creating a bot, raising its capital or activating it is refused
  (**409 `over_allocation` / `capital_shortfall`**) when it does not fit; the check runs on a fresh balance and the
  insert is synchronous, so two concurrent requests cannot both claim the same USDT. If the balance cannot be read the
  request fails closed (503). Before every buy the real balances are compared with the books again.
- **No playback after an interruption.** There is no periodic connectivity probe. If 1h bars close while the process
  was down or offline, `skipStaleBars` drops them: those bars are **skipped, never replayed**, and time-based state
  (bars held, cooldown) still advances. Telegram messages are sent only when a real Binance request fails (candles,
  universe scan, balances, prices) or an order is rejected — never for connectivity or heartbeats.
- **Safe order handling.** Buys are never retried (a missed trade is cheap, a double buy is not); a live buy is
  sent as a limit-IOC order capped at `MAX_ENTRY_SLIPPAGE_PCT` above the reference price, so an adverse fill above the
  guard cannot happen. Sells are retried with back-off until they go through; if a sell fails after its resting stop
  was cancelled, protection is re-placed immediately. Every order carries a client order id so an ambiguous failure is
  resolved before retrying.

## Strategy and dynamic universe
- **Per-bot strategy (A/B).** Each bot is created with one strategy and keeps it for life.
- **A — Donchian-40 / EMA200, 1h long-only.** Entry on a 40-bar breakout above the prior 40 highs, close
  above EMA200 (`min_periods=400`), volume between 1.5× and 5× its 20-bar average, and no entry more than 2 ATR above
  the channel. **Classic 1h ATR trail:** initial and hard stops at 2 ATR (resting on the exchange), trailed at 2 ATR
  from the highest close. It keeps the stagnation exit at bar 24 if the trade never reached +1R and the time stop at
  48 bars.
  Every entry commits the bot's whole cash allocation (the allocation is the risk budget); the worst-case stop distance
  (stop + 5× stop slippage) defines the loss the position can take.
  In paper mode (`MODE=test`, including the test engine of `MODE=dual`) A's regime **minimum score is not enforced**:
  every Donchian signal is allowed, and the ENTRY SIGNAL message shows the asset's score (and notes that the minimum
  was not applied). This is a test-only override; live mode keeps BULL 0.45 / NEUTRAL 0.60 / BEAR 0.80.
- **B — Bollinger rebound/expansion, 1h long-only (test mode only).** Two entries on Bollinger(20, 2.0): a
  lower-band washout reclaim (Mode R) and a fresh upper-band break after a squeeze/expansion (Mode E). Volume,
  ATR percentile, ATR% and liquidity are hard filters; the score needs the regime minimum. B is **not disabled in
  BEAR** — Mode R is the primary BEAR entry, but it demands a deeper washout, more volume and a stable BTC, while
  Mode E requires EMA200 and top-30% relative strength. BEAR management uses tighter 1.0–1.5 ATR stops/trails and
  shorter stagnation/time stops (6/18–24 bars). The New Bot dialog offers A/B; B is refused outside `MODE=test`.
  See [`bot/BOT_SPEC_B.md`](bot/BOT_SPEC_B.md).
- **No manual asset selection.** A dynamic universe filter (`src/universe.ts`) is rebuilt twice a day, at **00:00 and
  11:45 UTC**, using three layers: (1) eligibility from `exchangeInfo` plus Binance's public product metadata (TRADING,
  USDT quote, spot, no `Monitoring`- or `bStocks`-tagged, stable, leveraged or wrapped assets; `Seed` listings are
  allowed — the same rule in paper and live mode),
  (2) 24h quote volume ≥ $2M over closed 1h bars **and** a 30-day median daily dollar volume ≥ $1.5M,
  (3) at least 450 contiguous 1h bars. Survivors are ranked by 24h volume and
  capped at the configured maximum (default 60). The maximum number of assets is stored in the database and editable from the
  API/dashboard.
- **Bot instances** follow the global universe. They have their own USDT portfolio (a slice of the account, see the
  capital ledger), state and transaction log. Activate / deactivate, change capital, delete: each either immediately
  or **after the current trade exits**. Download all bot data as JSON. A held symbol stays in the bot's list until the
  trade exits even if it drops out of the universe.
- **REST budget.** The worker is the only process that fetches candles / universe data (the paper exchange also reads
  the public ticker). It spaces requests, keeps a conservative
  weight limiter (≤1200/min vs Binance's 6000), honours 429/418 `Retry-After`, uses one `exchangeInfo` /
  `ticker/24hr` call for the whole market, and requests a single 722-bar 1h kline call per candidate (450 bars of history plus the 30 complete days of the median;
  the same candles give the exact 24h volume) for candidates that already passed the $1M/24h ticker pre-filter.
- **Data is pulled only when needed.** An asset is fetched only if at least one *active* bot follows it. While a bot is
  in a trade it needs only the asset it is trading. Stored candles of assets nobody references are purged.
- **State always lives in SQLite**: positions, pending orders, regime, cooldown, drawdown pause, degradation, rolling R,
  the daily accumulator and the last processed bar are committed atomically per bar. Schema upgrades run automatically
  (`src/migrate.ts`).
- **Telegram notifications** (set `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID`), each naming the bot and the strategy:
  entry signal queued, **BUY**, exit signal queued, **SELL** (P/L, R, reason), stop placed/tightened, bot lifecycle,
  failed orders with the Binance API error reason, failed functional API requests (candles, universe, balances,
  prices), blocked signals (at most once per 24h per symbol/reason), a daily summary every 24th candle (including
  the universe filter funnel; the full asset list is on the dashboard), and a **weekly-loss alert** that deactivates
  every bot when the UTC week's combined realized PnL is negative. Messages are queued in SQLite (outbox) and
  retried.

## Dashboard
`/bot` (alias `/bot/dashboard`): sign in with the access token (exchanged for an HttpOnly session cookie). A **LIVE**
(red) / **TEST** (amber, paper trading) badge shows the mode. The **universe panel** shows the selected assets, the
candidate count, the last refresh and the configurable maximum (with a manual refresh button). The **capital panel**
shows actual capital, allocated, unallocated, USDT free / locked, drift warnings and each bot's share; in test mode it
also has **+ add test capital** to credit fake USDT. Per bot: equity / P/L, position and strategy, regime and
protections, analytics and the transaction log.

**Capital allocation is the risk.** Every bot commits its entire cash balance on each entry — there is no separate
risk-percentage budget or position cap. The capital allocated to a bot is therefore what is at stake: the initial stop
(2 ATR initial / 2 ATR hard, plus the 5× stop-slippage stress) determines the
actual worst-case loss of the trade. Only allocate capital that is meant to be fully exposed. The schema v9 upgrade
removes the old per-bot override flag; existing bots keep their capital but switch to whole-cash entries.

**Take-profit** (optional): a PnL threshold as a percentage of the entry capital. The dashboard shows a slider; the
equity readout above it is the base capital (current cash while flat, the entry capital while in a trade) plus the
selected PnL. The bot exits at market as soon as the position reaches that net target (the threshold is grossed up for
the exit fee and slippage). Set it to 0 to disable. The threshold is checked intrabar by the 1s websocket price feed
(with the 15s REST monitor as the fallback) and again on every closed bar; editing it also applies to an open trade. **A take-profit also caps the stop:** the hard stop and
the initial/trail reference are tightened so the worst-case loss (stop distance + the 5× stop-slippage stress) cannot
exceed the TP's net profit — a minimum 1:1 payoff. The cost gate is deliberately independent of the TP (it always
measures the standard 2 ATR stop), so a tight TP is allowed; it simply makes the round trip a larger share of the
realized risk. Only a TP smaller than the stop-slippage stress itself is rejected (the stop would sit at or above the
fill).

**Stop-to-breakeven** (optional): when enabled, the bot floors both the close-based trail and the
resting exchange stop at **net breakeven + 0.15 ATR** (net breakeven is the exit price that returns the entry cost basis
after the exit fee and slippage). Without a take-profit the arm is **+0.5R** of unrealized profit, unchanged. With a
take-profit the arm is **50% of the distance to the TP**, so the stop is protected before the target instead of after
it. Until the trail climbs above that floor the exchange stop sits exactly at breakeven; after that the normal
2 ATR trail takes over and the stop trails up. The dashboard exposes a checkbox next to the take-profit
control; existing bots keep it disabled after the schema v8 migration, and editing it applies to an open trade too.
Because the floor is persisted in the existing `stop`/`restingStop` fields, the live executor replaces the exchange stop
automatically.

**Disable trailing** (optional, per bot): when enabled, the close-based 2 ATR trail is skipped and the stop stays at its
initial level (the same level as the hard stop). The optional stop-to-breakeven floor still applies, so with both
enabled the stop can move to net breakeven and no further; the volatility kill switch stops tightening the stop as
well. The checkbox can be changed on an open trade; enabling it does not loosen a stop that has already trailed
(stops never loosen). Existing bots keep the normal trail after the schema v15 migration.

**Cooldown** (per bot, on by default): after an exit the bot waits 6–48 bars (longer after a stop or a losing streak)
before it may open a new trade. The **Disable cooldown** checkbox in the create/edit dialog removes that pause; the
account-level protections (10% cash-drawdown pause, rolling-loss cap, strategy degradation) still apply. Disabling it
also releases an active cooldown immediately (the counter is simply ignored and expires on its own).

## Security
- Plaintext API traffic from public addresses is refused (`FORCE_HTTPS`) and page requests redirect to HTTPS.
  Loopback and private LAN addresses (for example `http://raspberrypi.local:3000`) are exempt. Forwarded headers are
  trusted only from the local tunnel/proxy, so a LAN client cannot spoof `CF-Connecting-IP`.
- The access token is exchanged for a signed, HttpOnly, Secure, SameSite=Strict session cookie; scripts can keep using
  `Authorization: Bearer <token>`. The cookie is persistent (`Max-Age` + `Expires`, 30 days by default), so closing the
  tab or the browser does not ask for the token again. Writes from the dashboard also work behind a TLS-terminating
  proxy/tunnel (the Origin check uses the browser-visible host/scheme, not the proxy's plaintext hop).
- Per-IP failed-auth lockout and a per-IP API request budget. Security headers (CSP, HSTS, nosniff, frame deny) are set
  on every response.

### Cloudflare Tunnel
1. In `.env`: `TUNNEL=true`. That is the only setting needed — on boot the app starts a temporary
   `https://<random>.trycloudflare.com` quick tunnel and sends the URL to Telegram (`TRUST_PROXY` defaults to 1
   while the tunnel is on). Add `HOST=0.0.0.0` to also serve the dashboard on the LAN, e.g.
   `BASE_URL=http://raspberrypi.local:3000`.
2. Start the app (`bun run start` or `bun run dev`); the tunnel starts with it. `TUNNEL=false` disables it.
3. The tunnel forwards to `http://127.0.0.1:3000`. A quick tunnel's URL changes on every run and has no uptime
   guarantee. For a stable hostname: `cp deploy/cloudflared.yml.example deploy/cloudflared.yml`, fill in the tunnel
   UUID / hostname, then set `TUNNEL_QUICK=false`.
4. The app supervises cloudflared: if it exits, it is restarted with exponential back-off (1s → 60s after a
   stable run; up to 5min while it keeps failing, because quick tunnels are rate-limited per IP). A quick tunnel
   gets a new hostname, and Telegram receives **“Tunnel restarted — new URL”** with the new link and the dead one.
   A named tunnel keeps its hostname, so a restart is logged but not re-sent. `/api/status` exposes
   `tunnel: { state, url, restarts, lastExitCode, lastError }` (`state` = `starting`/`up`/`down`/`stopped`);
   `lastError` is cloudflared's last `ERR`/`FTL` line, also included in the “Tunnel down” alert.
5. `TUNNEL_NOTIFY=false` keeps the tunnel but skips the Telegram message. `bun run tunnel` runs the tunnel
   standalone (without the app); do not use it while the app already runs with `TUNNEL=true`.

## Configuration (`.env`)
| Variable | Default | |
|---|---|---|
| `ACCESS_TOKEN` | — | required (dashboard / API token) |
| `MODE` | — | **required**: `live` (spot, real funds), `test` (paper trading) or `dual` (both at once, see above) |
| `LIVE_PORT`, `TEST_PORT` | `PORT+1`, `PORT+2` | loopback ports of the two engines (dual mode) |
| `UNIVERSE_SHARE_FROM` | — | test mode: live database to copy the universe from instead of scanning (set automatically in dual mode) |
| `TELEGRAM_PREFIX` | — | text put in front of every Telegram message (set to `[TEST] ` for the paper engine in dual mode) |
| `BINANCE_API_KEY`, `BINANCE_API_SECRET` | — | **required in live mode**; spot key, no withdrawals. Ignored in test mode |
| `PORT` | 3000 | |
| `HOST` | `127.0.0.1` | bind address; `0.0.0.0` makes the dashboard reachable on the LAN |
| `BASE_URL` | `http://<HOST>:<PORT>` | address shown in the boot log / tunnel message, e.g. `http://raspberrypi.local:3000` |
| `DB_PATH` | `data/trading.sqlite` | live database; in test mode it is the copy source (the paper DB is always separate) |
| `PAPER_START_USDT` | 10000 | fake USDT seeded into a new paper account (test mode) |
| `TEST_DB_PATH` | `data-test/trading.sqlite` | paper database file (test mode) |
| `TEST_DB_SOURCE` | `DB_PATH` or `data/trading.sqlite` | live database copied into the paper DB on first boot (test mode) |
| `TEST_DB_RESET` | 0 | `1` = re-copy the live database and reset the paper account on boot (test mode) |
| `BINANCE_BASE_URL` | `https://api.binance.com` | execution + account endpoint (live mode only) |
| `BINANCE_DATA_URL` | `https://api.binance.com` | public candles / universe / paper prices (mainnet in both modes) |
| `BINANCE_WS_URL` | `wss://stream.binance.com:9443` | public websocket base (1s stop feed while a position is open, dashboard live prices); mainnet in both modes |
| `UNIVERSE_TAGS_URL` | Binance product metadata | `Monitoring` / `bStocks` tags for the universe filter; empty disables the tag layer |
| `FETCH_DELAY_MS` | 5000 | wait after each 1h boundary before fetching |
| `STOP_POLL_SECONDS` | 15 | resting-stop reconciliation + backstop period (min 5) |
| `PRICE_TICK_MS` | 1000 | 1s websocket stop / take-profit trigger cadence while a position is open (min 200) |
| `FEED_STALE_SECONDS` | 5 | ignore a 1s feed tick older than this and fall back to the REST monitor (min 2) |
| `MAX_ENTRY_SLIPPAGE_PCT` | 1 | refuse a buy priced more than this above the reference |
| `BALANCE_TTL_SECONDS` | 10 | balance cache for the dashboard / ledger view |
| `WEEKLY_LOSS_DEACTIVATE` | 1 | after each UTC week closes, deactivate every active bot when the combined realized PnL is negative; `0` disables the action |
| `TRUST_PROXY` | `1` with `TUNNEL=true`, else `0` | honour `X-Forwarded-*` / `CF-Connecting-IP` |
| `TUNNEL` | false | `true` = start a temporary Cloudflare tunnel on boot and send its URL to Telegram |
| `TUNNEL_QUICK` | true | `false` = use a named tunnel (`TUNNEL_CONFIG`) instead of the temporary URL |
| `TUNNEL_NOTIFY` | true | send the tunnel's public URL to Telegram once it is up |
| `TUNNEL_CONFIG` | `deploy/cloudflared.yml` | cloudflared ingress config file |
| `CLOUDFLARED_BIN` | `cloudflared` | cloudflared binary name or absolute path |
| `FORCE_HTTPS` | 1 | set `0` only on a trusted LAN |
| `SESSION_SECRET` | access token | optional separate key for session cookies |
| `SESSION_TTL_SECONDS` | 2592000 | dashboard session lifetime (30 days); the cookie is persistent and survives closing the browser |
| `AUTH_RATE_LIMIT_MAX` / `AUTH_RATE_LIMIT_WINDOW_SECONDS` / `AUTH_RATE_LIMIT_BLOCK_SECONDS` | 5 / 300 / 900 | failed-login budget and lockout |
| `API_RATE_LIMIT_MAX` / `API_RATE_LIMIT_WINDOW_SECONDS` | 240 / 60 | per-IP API budget |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | — | optional, but strongly recommended in live mode |

The app refuses to start when `ACCESS_TOKEN` or `MODE` is missing, `MODE` is not `live|test|dual`, or live-mode API
credentials are absent (`MODE=dual` needs them too). `MODE=test` never reads `BINANCE_API_KEY` / `BINANCE_API_SECRET`.

## Behaviour worth knowing
- **Regime needs ≥ 4 assets including `BTCUSDT`** in the bot's tracked set (spec §8); otherwise it stays NEUTRAL.
  While a bot holds a position only the held asset is pulled, so the regime is frozen (kept, not reset) until it exits.
- A bar is evaluated once every asset the bot tracks has it (or 10 minutes after it closed, so a halted pair cannot stall
  a bot).
- Every entry commits the bot's whole cash allocation; entries below the 10 USDT minimum notional are skipped.
- Live fills differ from the 1h open used by the signal; P/L is booked from the real fill. Stop slippage is stress-tested
  at 5× when computing the worst-case stop distance.
- After downtime a position is not checked against its close-based trail for the skipped bars (no replay); the
  resting hard stop and the 48-bar time cap still apply.
- Deactivating / deleting a bot "now" sells the position for real first; if that sell fails the request errors and the
  position stays managed (the sell is retried automatically).

## Documentation
`AGENT.md` architecture and remaining tasks · `schema.sql` locked DB schema (v16) · `openapi.yml` HTTP API ·
`bot/BOT_SPEC.md` strategy A and universe specification · `bot/BOT_SPEC_B.md` strategy B (Bollinger) specification.

## Candle timeframe (1h)
The whole bot runs on **1h candles**. The timeframe lives in one place, `src/time.ts` (`BAR_MS`, `BAR_INTERVAL`,
`BAR_LABEL`); everything defined "per day" (`BARS_PER_DAY` = 24, the day-end bar at 23:00 UTC, the 24h alert
de-duplication, the 24h stats and the 30-day median) is derived from it.

- **Strategy lengths are in bars, not hours.** Donchian-40, EMA200, ATR14, the 20-bar volume average, the 60-bar
  relative return and the other indicator windows are unchanged, so on 1h they look back 4× less wall-clock time than
  they did on 4h. The risk timers in `src/params.ts` are bar counts too: drawdown pause (42), rolling-loss window (42),
  cooldowns (6/12/48), degrade freeze (180), time stop (48) and stagnation exit (24) now span 1h bars. Multiply them by
  4 if you want the same wall-clock durations as the 4h version; re-validate before trading real funds either way.
- **Cost gate follows the stop unit.** The gate is `maxCostInR = 0.525` of the 2.0 ATR risk — the same 1.05 ATR
  absolute cost allowance as the earlier 0.30 × 3.5 ATR calibration. Slippage tiers are per 1h bar: 10 bps at ≥ $25M/bar
  and 15 bps at ≥ $6.25M/bar (the 4h $100M/$25M divided by four), and `volumeUsdMedian` is a 720-bar (30-day)
  median so the tiers and the universe median use the same wall-clock window.
- **Upgrading an existing database** (schema v10 → v11) is automatic: stored 4h candles and features are dropped
  (the worker re-fetches 1h history), the bar indices inside each bot's state are multiplied by 4 so pauses, freezes
  and the rolling-loss window keep their wall-clock meaning, and the universe is rescanned. Relative counters
  (`cooldown`, `barsHeld`) are left as they are, so switch while bots are flat. Paper mode (`data-test/`) migrates the
  same way when its copy is opened.
- **REST budget.** The worker now wakes every hour instead of every four. The universe scan costs 5 request weight per
  candidate (one 722-bar kline call, weight 5) instead of 3 (452 4h bars + 26 1h bars), still under the 1200/min cap.

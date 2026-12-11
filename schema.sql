-- LOCKED DATABASE SCHEMA (version 18) -- bun:sqlite
-- Applied idempotently at startup (src/schema.ts). Do not change without a migration (src/migrate.ts).
-- v1 -> v2 (strategy rewrite: Donchian + VCEB spec, any Binance USDT asset):
--   + bot_state       one account/position/regime state row per bot (replaces bot_asset_state)
--   + notifications   Telegram outbox (replaces transactions.notified)
--   - bot_asset_state, transactions.notified, idx_tx_unnotified   (dropped by the migration)
-- v2 -> v3 (live version):
--   + transactions.order_ref   exchange order reference (spot orderId) of real fills
-- v3 -> v4 (Donchian-only + dynamic universe):
--   + universe        the selected dynamic universe and every evaluated candidate's metrics
-- v4 -> v5 (paper trading):
--   + paper_account   fake balances of MODE=test (never populated in a live database)
--   + paper_orders    simulated resting stop orders of MODE=test (never populated in a live database)
-- v5 -> v6 (all-in override):
--   + bots.all_in     size each entry with the whole cash balance (same ATR stop/trail as a normal bot)
-- v6 -> v7 (all-in take-profit):
--   + bots.tp_pct     optional take-profit threshold (% of the entry capital); NULL/0 = disabled
-- v7 -> v8 (optional stop-to-breakeven):
--   + bots.breakeven  1 = once maxUnrealizedR reaches 0.5R, floor both stops at net breakeven + 0.15 ATR
-- v8 -> v9 (all-in only):
--   - bots.all_in     every bot commits its whole cash allocation; the capital allocation is the risk budget
-- v9 -> v10 (universe filter v2):
--   ~ universe_max_assets default 50 -> 60; the filter adds a 30-day median daily volume floor and runs twice a day
-- v10 -> v11 (timeframe 4h -> 1h):
--   ~ candles / symbol_features are cleared (4h data), bar indices in bot_state are multiplied by 4, the universe is rescanned
-- v11 -> v12 (cooldown override):
--   + bots.no_cooldown  1 = no post-exit cooldown (new entries are not blocked after a stop / loss)
--   meta keys used: worker_last_cycle, last_processed_at, worker_error, schema_version,
--   universe_max_assets, universe_updated_at, universe_updated_bar, universe_slot, universe_total_symbols,
--   universe_eligible_symbols, universe_progress, universe_error.
-- The real account balance is never stored: the capital ledger (src/capital.ts) reads it from the exchange on demand.
-- The paper tables are the exception: in MODE=test they hold the simulated account of the `data-test/` database copy.
-- Constant-size tables: candles (rolling window per symbol), symbol_features (1 row / symbol), meta.
-- v12 -> v13 (dynamic range trail, since removed):
--   + bots.trail_mode   'classic' | 'dynamic'; existing bots stay classic, new bots default to dynamic
--   + bot_state.position.trail / atrAtEntry   persisted 1s trail path (dynamic mode only)
--   - meta.score_min_test   removed with the Phase 0 score-threshold cleanup
-- v13 -> v14 (classic-only stop model):
--   - bots.trail_mode   removed; the 1h ATR trail is the only stop model
--   - bot_state.position.trail / atrAtEntry   removed from persisted positions
-- v14 -> v15 (optional disable trailing):
--   + bots.no_trailing  1 = keep the stop at its initial level (no trail / kill-switch tighten);
--                       the stop-to-breakeven floor still applies when bots.breakeven is on
-- v15 -> v16 (optional score tolerance):  + bots.score_tolerance_pct  (removed again in v17)
-- v16 -> v17 (modular strategies, no built-in strategy):
--   - bots.score_tolerance_pct   the score gate belonged to the retired built-in strategy
--   - bot_state registry/degradation fields (regime, frozenUntil, rHistory) are stripped; pending ENTRY orders are
--     dropped because no strategy is registered. Open positions keep their stops and are managed normally.
-- v17 -> v18 (per-bot strategy selection):
--   + bots.strategy   registered strategy id chosen in the create/edit dialog (existing bots default to 'donchian')
-- Scaling tables: bots, bot_state (1 row / bot), transactions, events (capped per bot).
-- Every bot-owned table references bots(id) ON DELETE CASCADE, so deleting a bot removes its footprint.
-- Exception: notifications is a transient outbox (rows are deleted once delivered or after 24h).

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;

-- Rolling candle window (newest WINDOW rows kept per symbol; older rows are pruned on every insert).
-- Only symbols that at least one active bot may trade are ever fetched; a symbol nobody references is purged.
CREATE TABLE IF NOT EXISTS candles (
  symbol    TEXT    NOT NULL,           -- any Binance spot USDT pair, e.g. BTCUSDT, PEPEUSDT
  open_time INTEGER NOT NULL,           -- ms epoch, UTC 1h grid
  open      REAL    NOT NULL,
  high      REAL    NOT NULL,
  low       REAL    NOT NULL,
  close     REAL    NOT NULL,
  volume    REAL    NOT NULL,
  PRIMARY KEY (symbol, open_time)
) WITHOUT ROWID;

-- Latest computed market features, one row per symbol, overwritten every bar.
CREATE TABLE IF NOT EXISTS symbol_features (
  symbol     TEXT PRIMARY KEY,
  bar_time   INTEGER NOT NULL,
  features   TEXT    NOT NULL,          -- JSON (see src/features.ts latestMarket)
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;

-- Bot instances. One portfolio (USDT cash) and ONE position slot per bot.
CREATE TABLE IF NOT EXISTS bots (
  id              TEXT PRIMARY KEY,
  name            TEXT    NOT NULL,
  assets          TEXT    NOT NULL,     -- JSON array of symbols: the dynamic universe snapshot (plus a held symbol)
  initial_capital REAL    NOT NULL,     -- USDT capital base (changed by capital updates)
  cash            REAL    NOT NULL,     -- free USDT
  strategy        TEXT    NOT NULL DEFAULT 'donchian', -- registered strategy id (see src/strategies)
  tp_pct          REAL,                       -- optional take-profit threshold in % of entry capital (NULL/0 = off)
  breakeven       INTEGER NOT NULL DEFAULT 0, -- 1 = floor both stops at net breakeven after 0.5R of unrealized profit
  no_cooldown     INTEGER NOT NULL DEFAULT 0, -- 1 = skip the post-exit cooldown (entries are not blocked after a loss)
  no_trailing     INTEGER NOT NULL DEFAULT 0, -- 1 = keep the stop at its initial level; the breakeven floor (if on) still applies
  status          TEXT    NOT NULL CHECK (status IN ('active','inactive')),
  pending_action  TEXT,                 -- JSON array of actions waiting for the trade to exit
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
) WITHOUT ROWID;

-- Everything a bot must remember between bars (position, pending order, cooldown, pause,
-- rolling R, daily-summary accumulator, alert de-duplication). Rewritten atomically per bar.
CREATE TABLE IF NOT EXISTS bot_state (
  bot_id             TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
  last_processed_bar INTEGER,           -- open_time of the last evaluated closed candle
  state              TEXT    NOT NULL   -- JSON (see src/types.ts BotState)
) WITHOUT ROWID;

-- Transaction log (BUY / SELL / CAPITAL adjustments), one append-only log per bot.
CREATE TABLE IF NOT EXISTS transactions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id      TEXT    NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  ts          INTEGER NOT NULL,
  bar_time    INTEGER,
  symbol      TEXT,
  action      TEXT    NOT NULL CHECK (action IN ('BUY','SELL','CAPITAL')),
  strategy    TEXT,                     -- strategy id (see src/strategies) or NULL
  price       REAL,
  qty         REAL,
  notional    REAL,
  fee         REAL,
  pnl         REAL,                     -- net USDT, SELL only
  pnl_pct     REAL,                     -- net % on cost basis, SELL only
  r_multiple  REAL,                     -- SELL only
  exit_reason TEXT,                     -- STOP|HARD_STOP|KILL|TIME|TRAIL|MANUAL
  cash_after  REAL    NOT NULL,
  order_ref   TEXT                      -- exchange order id of the real fill (NULL for simulated fills)
);
CREATE INDEX IF NOT EXISTS idx_tx_bot ON transactions (bot_id, id);

-- Lifecycle / signal / blocked-trade log (capped to the newest 200 rows per bot).
CREATE TABLE IF NOT EXISTS events (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id TEXT    NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  ts     INTEGER NOT NULL,
  kind   TEXT    NOT NULL,
  symbol TEXT,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_bot ON events (bot_id, id);

-- Telegram outbox. Messages are composed when the event happens and committed in the same SQLite
-- transaction as the bar that produced them, so a crash never loses or duplicates one. Delivered rows
-- are deleted; undelivered rows older than 24h are dropped. Nothing is queued when Telegram is not configured.
CREATE TABLE IF NOT EXISTS notifications (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  ts       INTEGER NOT NULL,
  bot_id   TEXT,                        -- informational only (no FK: a delivered-later SELL may outlive its bot)
  kind     TEXT    NOT NULL,            -- buy|sell|entry_queued|exit_queued|tighten|blocked|daily|lifecycle|api_error
  strategy TEXT,                        -- strategy id (see src/strategies) | NULL
  text     TEXT    NOT NULL
);

-- Dynamic universe: every evaluated candidate (selected=1 for the trading list). Metrics is the JSON
-- snapshot from src/universe.ts (quoteVolume24h, medianDailyUsd, bars, contiguous, historyOk, lastBar).
CREATE TABLE IF NOT EXISTS universe (
  symbol     TEXT PRIMARY KEY,
  selected   INTEGER NOT NULL,          -- 1 = in the trading universe
  rank       INTEGER,                   -- 24h quote-volume rank among history-ok candidates
  metrics    TEXT    NOT NULL,          -- JSON UniverseCandidate
  reason     TEXT    NOT NULL DEFAULT '',-- why it was rejected / removed ('' when selected)
  updated_at INTEGER NOT NULL,
  added_at   INTEGER                    -- when it entered the selected list (dashboard)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_universe_selected ON universe (selected, rank);

-- Paper-trading account (MODE=test only). The live database never reads or writes these rows; the paper copy
-- starts from the live books and adds fake USDT through the dashboard ("Add test capital").
CREATE TABLE IF NOT EXISTS paper_account (
  asset  TEXT PRIMARY KEY,               -- USDT + every base asset held by a copied open position
  free   REAL NOT NULL DEFAULT 0,
  locked REAL NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- Simulated resting stop orders (MODE=test only). Status mirrors Binance: NEW|FILLED|CANCELED.
CREATE TABLE IF NOT EXISTS paper_orders (
  order_ref  TEXT PRIMARY KEY,
  symbol     TEXT    NOT NULL,
  qty        REAL    NOT NULL,
  stop_price REAL    NOT NULL,
  status     TEXT    NOT NULL,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;

INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '18');

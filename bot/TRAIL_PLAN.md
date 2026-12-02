# Dynamic range trailing stop — implementation plan

Status: **plan only, no production code changed**. This file is the source of truth for the
rework until it lands in `bot/BOT_SPEC.md`.

## 1. Scope

Three changes, in this order:

1. **Remove the test-only global score threshold.** The regime table is the only minimum
   score again (`BULL 0.45 / NEUTRAL 0.60 / BEAR 0.80`). Delete the API route, the
   dashboard panel, the `meta.score_min_test` knob and its tests.
2. **Replace the 15s REST price poll as the stop trigger with a 1s kline websocket.**
   The 15s tick is demoted to (a) resting-stop reconciliation and (b) a REST backstop when
   the feed is unhealthy. It is no longer the price source that decides a stop.
3. **Replace the ATR trail (`stopAtr` / `hardStopAtr` / `restingTrailAtr` / break-even)
   with the dynamic range trailing stop** described in §4. It is a separate system
   (own module, own state, own tests), not another Donchian parameter — the same way
   `src/universe.ts` is its own system rather than a scan parameter.

Kept as-is: Donchian entries, regime, universe, capital ledger, cooldown, drawdown pause,
rolling-loss cap, strategy degradation, take-profit semantics, **stagnation (`24` bars,
`< 1R`)**, time stop (`48` bars), kill switch, order safety rules, schema-cascade rules.

Out of scope: entry signal changes, universe/filter changes, multi-position bots.

---

## 2. Target architecture

```
1h worker ──► candles ──► processBot (1h, unchanged pipeline)
                          ├─ entries / pending orders
                          ├─ take-profit, kill, time, stagnation
                          └─ delegates the stop to pos.trail (does NOT trail)

pending entry (1h) ──► feed.acquire(symbol)      // warm the 1s window before the buy
buy fill ──► applyLiveEntry() ──► pos.trail = newTrail(fill, atr, seed)

1s websocket ──► KlineGuard ──► TrailService ──► onClosedBar() ──► pos.trail.s
   (per held symbol)                 │                              pos.stop
                                     ├─ exitNow ──► live.sellOut() (market)
                                     └─ restingStop (throttled) ──► live.ensureStop()

monitorTick (15s) ──► reconcile resting stop / retry sells / REST backstop if feed is down
```

**Single-writer rule.** `pos.trail` is written only by `TrailService` (1s path) and read by
`engine.manage()` (1h path). `manage()` may only raise the level through
`trail.applyFloor()`; it never writes `stop` directly in dynamic mode. All trail writes are
`synchronous load → mutate → save` inside one `tx()` (no `await` between), mirroring the
`ensureStop` pattern that already re-reads before writing.

New files:

| File | Role |
|---|---|
| `src/trail.ts` | Pure state machine (`newTrail`, `onClosedBar`, `applyFloor`). No I/O, no clock. |
| `src/feed_guard.ts` | Pure `KlineGuard` + `ConnectionGuard` (dedupe, gaps, stale, backoff). |
| `src/feed.ts` | `FeedManager`: Bun `WebSocket`, REST backfill, per-symbol health, ref-counted acquire/release. |
| `src/trail_service.ts` | Wiring: feed callbacks → trail → persist → `exitNow` / resting stop. |
| `scripts/replay_trail.ts` | Dev replay of the trail over cached 1s klines (not part of `bun test`). |

Modified: `types.ts`, `params.ts`, `config.ts`, `engine.ts`, `live.ts`, `bots.ts`,
`validate.ts`, `migrate.ts`, `schema.sql`, `index.ts`, `public/index.html`,
`openapi.yml`, `README.md`, `AGENT.md`, `bot/BOT_SPEC.md`.

---

## 3. Why a 1s feed is needed at all

The current stop is a *close-based* 1h trail: `manage()` queues the exit for the next bar
open. The dynamic rule is an *intrabar* engine (`l <= S`) whose constants were measured on
1s bars (`W = 60` ticks, `scale` per second). Evaluating it on 1h OHLC would make the
`I_up` / `I_down` features meaningless and the intrabar stop coarse. The 1s feed is what
makes the new model the same system that was validated.

---

## 4. Locked algorithm semantics

The pseudocode leaves several points ambiguous. These are the decisions the implementation
must follow; every one is covered by a test.

### 4.1 Constants (`P.trail`)

```ts
trail: {
  stopAtr: 2.0,        // B0 = stopAtr * atr14 (frozen at entry)
  windowTicks: 60,     // W
  tickSeconds: 1,      // feed interval
  atrSeconds: 3600,    // ATR is 1h; converts its variance to per-tick
  kUp: 0.25,
  kDown: 0.65,
  gDown: 1.0,
  downCap: 2.0,
  seedBars: 61,        // W + 1 closes kept (pre-entry backfill)
}
```

`scale = (atr / entry)^2 / atrSeconds`. Guard `entry > 0 && atr > 0`; if either is invalid,
the trail holds `S` (no tightening) and logs once.

### 4.2 State

```ts
export interface TrailState {
  entry: number        // real fill
  atr: number          // ATR14 of the 1h signal bar (frozen)
  b0: number           // stopAtr * atr
  s: number            // current stop
  peak: number         // highest close since entry
  prevClose: number
  lastBarTs: number | null
  closes: number[]     // last W+1 closes, oldest first (rebuilt after restart)
}
```

`newTrail(entry, atr, seedCloses)`: `b0 = stopAtr*atr`, `s = entry - b0`,
`peak = entry`, `prevClose = entry`, `closes = seedCloses.slice(-(W+1))`.

### 4.3 One closed bar (exact order)

```ts
type TrailAction = { kind: 'hold' } | { kind: 'exit'; level: number; why: 'stop' | 'lag' }

export function onClosedBar(st: TrailState, bar: ClosedBar): TrailAction {
  // 1. the stop level set on the PREVIOUS bar is checked against this bar's low
  if (bar.l <= st.s) return { kind: 'exit', level: Math.min(bar.o, st.s), why: 'stop' }

  // 2. keep the return window current (current bar's return is included)
  const prev = st.prevClose
  st.closes.push(bar.c)
  if (st.closes.length > P.trail.windowTicks + 1) st.closes.shift()

  // 3. new close high: slack-limited raise
  if (bar.c > st.peak) {
    const iUp = Math.max(0, intensity(st, 'up'))
    const ratio = 1 / (1 + P.trail.kUp * iUp)
    st.s += ratio * (bar.c - st.peak)
    st.peak = bar.c
  // 4. loss-side tightening: only on a down close below entry
  } else if (bar.c < prev && bar.c < st.entry) {
    const iDown = Math.max(0, intensity(st, 'down'))
    const tight = P.trail.kDown * (st.entry - bar.c) *
                  (1 + P.trail.gDown * Math.min(iDown, P.trail.downCap))
    st.s = Math.max(st.s, st.entry - st.b0 + tight)
  }

  // 5. lag cap: the band may never exceed B0
  st.s = Math.max(st.s, bar.c - st.b0)
  st.prevClose = bar.c

  // 6. the stop must never sit at or above the price
  if (st.s >= bar.c) return { kind: 'exit', level: bar.c, why: 'lag' }
  return { kind: 'hold' }
}
```

`intensity(st, side)` = mean of `max(±log(c_j/c_{j-1}), 0)^2` over the last
`min(W, closes.length-1)` returns, divided by `scale`. Fewer than 2 closes → `0`.

### 4.4 Semantics that must be stated explicitly

- **Step 5 dominates a clean uptrend.** On a new high, step 3 raises `S` to
  `c − B0 − (1−ratio)·gain`; step 5 then sets it to `c − B0`. So while the trade only makes
  higher highs, the stop is a **2·ATR chandelier**; `k_up` only matters when the stop is
  already tighter than the band (after a tightening), where it controls how fast the band
  re-widens. This is intentional, not a bug — confirm.
- **Tightening applies only below entry** (`c < entry`), and this was tested, not assumed.
  Replacing it with `c < peak` (or tightening on any down close from the peak) tightens
  into an early dip and knocks TRUMP out at **−2.40% instead of +20.32%** — the same
  failure mode as the gate-less shrink in the previous study. The in-profit giveback
  (a +3% peak can round-trip toward entry before the 2·ATR band binds) is the deliberate
  price of not being shaken out. Keep `c < entry`; do not "fix" it (§10.2).
- **Realised loss in a sustained decline is < 2 ATR.** `S` catches the price at
  `dd ≈ B0 / (1 + kDown·(1+I_down))`: ≈ `1.21 ATR` at `I_down = 0`, ≈ `0.68 ATR` at the cap.
  The 2 ATR level is the first-bars / gap worst case, which is what the cost gate must use.
- **Chop below entry ratchets the stop.** Every down close below entry raises `S` by
  `kDown·dd·(1+…)`, and `S` never moves back down. A position that oscillates at
  `entry − 1 ATR` therefore ratchets `S` up (to `entry − 1.35 ATR` at `I_down = 0`,
  `entry − 0.05 ATR` at the cap) and can exit without ever making a new high. This is the
  intended ratchet, not a bug; the lag cap does not undo it.
- **Fill semantics.** Live: the engine sets `exitNow` and `live.sellOut()` sells at market;
  the real fill is booked. Simulated/replay: `level × (1 − slip × stopSlipMult)` for a stop,
  `level × (1 − slip)` for a lag exit, matching the existing simulated stop convention.
  A gap through the level fills at `min(open, S)`.
- **Blind breach.** If the feed was unhealthy, the stop is *not* replayed as a historical
  fill: on recovery, if the live price is through `S`, or any buffered bar's low crossed
  the `S` in force at that bar, exit at the **first live price** (market), then stop replaying.

### 4.5 Invariants (property tests)

1. `S` is monotonic non-decreasing.
2. `S ≥ entry − B0` forever (never worse than the initial stop).
3. After a processed bar, `S < close` (otherwise it exited).
4. `S ≥ close − B0` (lag cap).
5. `peak` is monotonic; `peak ≥ entry`.
6. A window of closes at or above entry, with no new high, never moves `S`. Any close **below
   entry** may raise it — the tightening is a ratchet, not a symmetric band.
7. A sharp decline below entry tightens `S` strictly; a sharper decline tightens faster.
8. Replaying the same bars from the same state is deterministic.
9. Chop below entry ratchets `S` toward `entry − B0/2` (for `I_down = 0`) and can exit a
   position that never made a new high. This is by design: the stop only ever tightens.

---

## 5. Feed and guard

### 5.1 Transport

- `wss://stream.binance.com:9443/<symbol>@kline_1s`. `BINANCE_WS_URL` overrides the base
  (`config.binanceWs`); the default is Binance's stream host (the REST data host does not serve
  market streams), and a non-mainnet `BINANCE_DATA_URL` falls back to that host with `wss`. Mainnet public data in both modes; paper trading never needs keys.
- Bun's global `WebSocket` (no dependency). One socket per symbol for phase 1;
  `FeedManager` supports a combined-stream implementation later without changing callers.
- Only symbols with a **dynamic** position or **pending entry** are subscribed
  (`feedSymbols()`), not the whole universe. The pending acquisition warms the window so
  the entry can be gated on a healthy feed (§7.2).

### 5.2 `KlineGuard` (pure)

State: `lastOpen`, `lastSeenAt`, `lastClosedAt`, `dupes`, `malformed`, `gaps`, `missingFrom`.

`process(msg, now)` returns an **event** (`accepted | partial | duplicate | gap | malformed`)
plus the accepted closed bars. The event is not the health: partial messages arrive every
second before the close and must not flicker the feed between healthy and unhealthy.
`health(now)` is the decision value (`healthy | stale | gap | down`):
- `!msg.closed` → `partial`, refresh `lastSeenAt` only.
- `msg.t <= lastOpen` → `duplicate`, ignore (also covers out-of-order).
- `msg.t > lastOpen + interval` → if the hole is ≤ `carryMs` (60s) carry the previous close
  forward as flat bars and accept them with the real bar; otherwise `gap` with
  `missingFrom`/`missingTo` and no accepted bar.
- malformed fields/OHLC → `malformed`; more than 5 in a row makes health `down`.
- accepted → `lastOpen = t`, `lastClose = c`, `lastClosedAt = now`, `missingFrom = null`.

`resync(restBars, now)`: sort, dedupe, discard `≤ lastOpen`; seconds REST confirms have no
bar are carried forward as flat bars at the previous close (a thin symbol did not trade), so
a hole cannot leave the feed stuck in `gap`. A hole larger than the 1h resync limit is not
filled blindly and stays `gap` for a larger backfill. Then `lastClosedAt = now`,
`missingFrom = null`. Returns the accepted bars in order.

`health(now)`: `down` if the socket is down or too many malformed messages; `down` before
the first closed bar; `gap` while `missingFrom` is set; `stale` when
`now − lastClosedAt > staleAfterMs` (3s). Deliberate deviation from the pseudocode: a silent
socket is not by itself a reconnect trigger (thin symbols may not print every second). On
stale, first REST-backfill the missing range; reconnect only if the backfill also fails.
This avoids reconnect storms.

### 5.3 `ConnectionGuard` (pure)

Exponential backoff: base `500ms`, ×2, cap `30s`, jitter ±20%, unlimited attempts. Resets on
a successful socket open. Emits `connecting | open | down`.

### 5.4 Backfill

- On acquire / reconnect: `start = lastBarTs ? lastBarTs + 1000 : now − seedBars·1000`.
- Fetch `/api/v3/klines?interval=1s&startTime=&endTime=&limit=1000` in pages (max 4 pages
  for the 1h cap), replay in order.
- `now − lastBarTs > maxResyncBars·1000` (1h): cover the old gap with 1m klines
  (`interval=1m`): if any 1m low ≤ `S`, treat as a blind breach and exit at the live price;
  otherwise resume from the 1h boundary. This avoids replaying stale seconds while still
  detecting a missed stop.
- Backfill failures are retried with the connection backoff; the position stays protected
  by the resting order and the 15s REST backstop.

### 5.5 Health contract

| Feed state | trail | new entries | stop check |
|---|---|---|---|
| healthy | yes | yes | 1s |
| partial/gap | no (buffer) | no | last price vs `S` |
| stale/reconnecting | no (buffer) | no | last price vs `S` |
| down | no | no | 15s REST backstop + resting order |

On recovery: check live price first, then replay buffered bars (blind rule), then resume.

---

## 6. Data model and persistence

### 6.1 `Position`

Add `trail?: TrailState` and `atrAtEntry: number`. Keep `initialStop`, `stop`, `hardStop`,
`restingStop` for the classic path and for the dashboard/export.
In dynamic mode: `initialStop = entry − B0`, `stop = trail.s`,
`hardStop = initialStop` (compat), `restingStop = trail.s` (throttled).
`ratcheted = trail.s > initialStop`.

Persist only the path-dependent fields (`entry, atr, b0, s, peak, prevClose, lastBarTs`).
`closes` is rebuilt from the REST backfill on acquire/restart; if the backfill is
unavailable, it starts empty and `I = 0` (safe: no momentum tightening until the window
fills). This keeps the `bot_state` JSON small and avoids stale ring buffers.

### 6.2 `bots` table (v13)

```sql
ALTER TABLE bots ADD COLUMN trail_mode TEXT NOT NULL DEFAULT 'classic';
```

`createBot` writes `trail_mode` from the request (default `'dynamic'`); the migration leaves
existing bots `'classic'`. A bot can be switched at any time; switching mid-trade keeps the
**tighter** of the current stop and `entry − B0` and initialises `peak = max(highestClose,
entry)`, `atr = current ATR14` (from the latest 1h candle). Switching back to classic resumes
`manage()` from `pos.stop`.

Enum: `'classic' | 'dynamic'`. Why per-bot: existing open positions keep the old model, and
paper mode can run both side by side. Rejected alternative: a global env flag (simpler, but
no safe in-flight migration and no A/B in paper).

### 6.3 Restart

- Boot: for every dynamic bot with a position/pending, `feed.acquire(symbol)`; the guard
  backfills from `lastBarTs`; replay.
- If the process was down > 1h, the 1m fallback applies (§5.4).
- `maxHoldBars` / `stagnation` keep counting in `manage()`; a restart that skipped bars
  still advances `barsHeld` via `skipStaleBars`.

---

## 7. Execution and safety

### 7.1 Exit path

`TrailService` never calls the exchange directly:
1. inside `tx`: re-read state, run `onClosedBar`, write `pos.trail`/`pos.stop`/`pos.restingStop`;
   on exit set `st.exitNow = { reason, bar, t }` and stop;
2. after the transaction, `void executeBot(botId)` (which has the `busy` guard) →
   `sellOut` → cancel resting stop → market sell → `closePosition(..., real)`.

This is the same intent-then-execute contract as `monitorTick`; a crash cannot lose the exit.

### 7.2 Entry gate

`scan()` queues the entry and `syncFeeds()` acquires the symbol. `buyIn()` requires
`feed.isHealthy(symbol)`; if not, it attempts one REST resync; if still unhealthy, it drops
the entry with the new block reason `feed_unhealthy`. A 3s stale must not silently buy a
position whose stop feed is blind.

### 7.3 Resting stop

- `restingStop = trail.s`, refreshed on every `S` change (cheap, DB only).
- `live.ensureStop` (15s tick + after orders) places it when it improves by > 5 bps, exactly
  as today. No exchange call from the 1s path, so no order churn.
- Optional: if `S` jumps by ≥ 0.5 ATR and ≥ 10s since the last placement, trigger
  `executeBot` immediately.
- Never place a stop at or above the market (`placeStop` already rounds down; guard
  `desired < price`).
- Order of protection: resting stop → 1s engine → 15s REST backstop. All three are kept.

### 7.4 Take-profit, break-even, kill

- TP stays optional and unchanged (1h `high >= tp` + the existing monitor). It no longer
  caps the stop; the dynamic model is the risk model. If TP is on, `TrailService` may also
  check `close >= tp` on 1s bars for responsiveness (optional).
- `breakeven` is **ignored in dynamic mode** (the tightening subsumes it); the column stays
  for classic bots.
- Kill switch / bear tightening become `trail.applyFloor(S, c − tightenAtr·atr)` (monotonic
  max), not direct writes.

### 7.5 Shared symbols

Two dynamic bots can hold the same symbol. Each has its own `TrailState` and sells only
`pos.qty`; the feed is ref-counted per symbol and fans out bars to every position. Existing
resting-stop/oversell caveat is unchanged.

### 7.6 Shutdown

`FeedManager.close()` on SIGINT/SIGTERM before exit; sockets and watchdogs cleared.

---

## 8. Phased implementation

### Phase 0 — remove the global score threshold (small, independent) — DONE

- `src/settings.ts`: delete the file.
- `src/index.ts`: remove `PUT /api/score/config`, `getGlobalMinScore`/`setGlobalMinScore`,
  `score` from `/api/status` (keep `regimeMin` if the dashboard still shows it).
- `src/runner.ts`: remove `getGlobalMinScore` and the `globalMinScore` option.
- `src/engine.ts`: remove `StepOpts.globalMinScore` and the `scan` argument.
- `src/strategy.ts`: `effectiveMinScore(state, universeSize)` (drop `override`).
- `src/bots.ts`: `botView` uses the regime table.
- `src/validate.ts`: delete `parseScoreConfig`.
- `public/index.html`: delete `scorePanel()`, the `score-save`/`score-clear` handlers.
- `openapi.yml`, `README.md`, `AGENT.md`, `schema.sql` comment: remove the knob.
- `tests/engine.test.ts`: delete the "global score override" test; keep the regime test.
- v13 migration deletes `meta.score_min_test` (idempotent).

Done: `bunx tsc --noEmit` and `bun test` clean; no `score_min_test` references remain.

### Phase 1 — pure trail module + replay (no wiring) — DONE

- `src/trail.ts`: `newTrail` / `onClosedBar` / `applyFloor` / `intensity`, exactly §4.
- `tests/trail.test.ts`: 16 tests — initial 2 ATR, previous-`S` semantics, gap fill, chandelier
  on a new high, tightening only below entry, lag exit, flat window, sharp vs slow decline,
  duplicate bars, `applyFloor`, a 5k-bar random walk (monotonicity + band), determinism,
  +7%/−6.5% excursion, seed trimming, invalid input.
- `scripts/replay_trail.ts` + `scripts/replay/trail_cases.json`: the cached 1s replay driven by
  the real module. `bun run scripts/replay_trail.ts` reproduces the dry run exactly and asserts
  invariants 1–5 while replaying. Data stays in `$TRAIL_DATA_DIR` (default `/tmp/opencode/tickstudy`);
  add out-of-sample windows by appending cases, no code change.
- Correction found while testing: invariant 6 as first drafted was wrong — any close below entry
  ratchets `S` (not only a volatile one). §4.5 now states the ratchet explicitly.

**Replay result** (unchanged from the dry run):

| case | spec as written | old in-sample gate model |
|---|---|---|
| ZEC | +0.75% (still open at +2h) | +2.06% |
| SKY | −3.20% (exit at 1.33 ATR) | −1.20% |
| TRUMP | +20.32% (exit 6.3% off the peak) | +24.30% |
| sum | **+17.87%** | **+25.16%** |

This is **not** a like-for-like comparison (2 vs 3.5 ATR, 1s vs 15s, MSE vs rate shrink,
and the gate model is the one that was tuned on these windows). It does mean the "works
better" claim needs out-of-sample evidence before dynamic becomes the default; the plan
treats the 3 cases as a regression fixture, not as validation.

Still open in this phase: the 2 ATR cost-gate audit was **cancelled by decision** (the gate
stays on 3.5·ATR, §10.1), so no universe change is needed.

Done: `bun test tests/trail.test.ts` 16 pass; replay deterministic; model behaves as specified.

### Phase 2 — `KlineGuard` / `ConnectionGuard` (pure, no network) — DONE

- `src/feed_guard.ts`: event (`accepted|partial|duplicate|gap|malformed`) kept separate from
  `health(now)` so a pre-close partial cannot flicker the gate. `resync` accepts only the
  contiguous suffix; a hole stays `gap`.
- `tests/feed_guard.test.ts`: 15 tests — first bar, partial, duplicate/out-of-order, 1–2s hole,
  large gap, resync order/dedupe/hole, stale boundary, malformed limit/shape, socket down,
  backoff sequence + jitter + reset, connection state machine.

Done: guards are deterministic under injected clocks and bars.

### Phase 3 — `FeedManager` + mock socket — DONE (1m fallback deferred)

- `src/feed.ts`: ref-counted `acquire/release`, one Bun `WebSocket` per symbol, REST 1s
  backfill in 1000-row pages, `ensureHealthy` for the entry gate, health fan-out, `closeAll`.
  Bars that arrive during a backfill are buffered and replayed after the resync; a gap found
  during replay triggers a second backfill (bounded, then a forced reconnect).
- Watchdog is REST-first: a stale feed backfills; only a failed backfill closes the socket.
- `config.binanceWs` (`BINANCE_WS_URL`, default `wss://stream.binance.com:9443`).
- `tests/feed.test.ts`: local `Bun.serve` WS + kline endpoint; 6 tests — seed replay, live bar
  applied once, duplicates/older bars ignored, 4s gap filled from REST in order, reconnect
  replays missed seconds, `ensureHealthy`, ref counting, health transitions.

Deferred to the service (Phase 4): the 1m fallback for gaps older than 1h needs the live `S`
to decide whether a blind breach occurred; it belongs next to the trail, not the transport.

Done: an outage of several seconds recovers without a missed bar or a duplicate.

### Phase 4 — engine/service integration

- `src/trail_service.ts` (`applyBars`, `sync`, `onHealth`).
- `src/engine.ts`: `manage()` skips the trail/ratchet in dynamic mode; applies the other
  exits; `applyFloor` for kill/bear; `openPosition` seeds `trail`/`atrAtEntry` for dynamic.
- `src/live.ts`: `buyIn` feed-health gate; `ensureStop` unchanged; `monitorTick` unchanged
  (backstop); `executeAll` unchanged.
- `src/index.ts`: start/stop the feed manager; `syncFeeds()` after `processAll`,
  `executeAll`, `applyPending`; 1s reconciler as a safety net.
- `src/bots.ts`: `trail_mode` parse/save/view; `feedSymbols()`; `normalizeState` fills
  `trail`/`atrAtEntry`.
- `src/params.ts`, `src/config.ts`, `src/types.ts`, `src/validate.ts`.
- `tests/engine.test.ts`: dynamic branch (stop owned by trail, 1h backstop, stagnation
  still fires); `tests/live.test.ts`: exitNow from the trail path, feed gate.

Done: paper mode runs a dynamic bot end to end with a mock feed; classic bots are unchanged.

### Phase 5 — schema, API, dashboard, docs

- `migrate.ts` v13 + `schema.sql` header/column; `normalizeState`; existing bots classic.
- `openapi.yml`: remove the score route, add `trail_mode` to bot schemas and
  `GET /api/feed` (per-symbol health), optional `GET /api/bots/:id/trail`.
- `public/index.html`: remove the score panel; add a `trail_mode` create/edit toggle and a
  position badge (`S`, band in ATR, feed health); keep the account table.
- `bot/BOT_SPEC.md`: replace the stop section with a pointer to this file (or move §4 there).
- `AGENT.md`, `README.md`: architecture row for `trail.ts` / `feed.ts` / `trail_service.ts`;
  remove the "consider a websocket ticker" remaining task.

Done: dashboard shows the model; docs enumerate the new schema and semantics.

### Phase 6 — soak and pilot

- Paper: one classic and one dynamic bot, 1 week; compare fills, stops, feed gaps, order
  churn, and the exit distribution.
- Live: one dynamic bot, minimum capital; verify the 1s exit vs the resting fill.
- Then make dynamic the default for new bots.

---

## 9. Tests

| Area | Cases |
|---|---|
| trail | initial 2 ATR; stop uses previous `S`; gap fill; new-high ratio; down-tightening monotonic; lag cap; `S >= c` exit; oscillation does nothing; sharp drop exits earlier than a slow bleed; invariants 1–8 |
| guard | duplicate, out-of-order, partial, 1s gap, > tolerance gap, stale, resync, blind breach, malformed > 5, backoff |
| feed | reconnect, backfill pagination, 1m fallback for a > 1h gap, health transitions, ref-count shared symbol |
| service | persist `S/peak`, `exitNow` before sell, no trailing while unhealthy, live-price blind exit, restart replay |
| engine | dynamic branch skips trail, 1h low backstop, stagnation/time/kill still fire, classic unchanged |
| migration | v12 → v13: column default classic, `score_min_test` deleted, positions normalized |
| replay | 3 cached cases + additional windows; deterministic; report median/tail |

---

## 10. Risks and open decisions

1. **2 ATR vs the cost gate — decided: keep 3.5.** The gate stays on the 3.5·ATR
   denominator for dynamic bots, so the tradeable universe is unchanged. This is deliberately
   conservative (it understates the 2·ATR stop's true R), and it avoids a sudden universe
   contraction on the switch. Revisit only with out-of-sample evidence that the stricter gate
   pays for itself.
2. **In-profit giveback — resolved by dry run, keep `c < entry`.** Tightening from the peak
   instead (`c < peak`) turns TRUMP from +20.32% into −2.40% by tightening into the first
   dip; it reproduces the gate-less shrink failure. The +3% → entry round-trip is the
   accepted cost. No action unless the user overrides §4.4.
3. **Step 5 dominance — confirmed.** On a clean uptrend the stop is exactly `c − B0`; `k_up`
   only controls re-widening after a tightening. This is the intended 2·ATR chandelier.
4. **TP / break-even — decided.** TP remains an optional target and no longer caps
   the stop; `breakeven` is ignored in dynamic mode (the column stays for classic bots).
5. **Feed gating of entries — decided.** Try one REST resync, then drop with
   `feed_unhealthy`. Never open a position whose stop feed is blind.
6. **1s kline liveness** on thin symbols (no trade → no message). Mitigated by the
   closed-bar stale check + REST backfill; verify on the paper universe.
7. **1s history depth.** Binance may not serve 1s klines far back; the 1m fallback covers
   long gaps. Confirm the oldest available 1s range for the pilot symbols.
8. **Order churn.** The 1s path writes DB rows but no orders; the 15s reconcile keeps API
   calls at today's rate. Confirm the 5 bps deadband is enough for the paper universe.
9. **Sample size.** The model was tuned on 3 paths. The Phase 1 replay must add
   out-of-sample windows before dynamic becomes the default (same concern as the previous
   trail study).
10. **Simulated/backtest limitation.** `stepBot` is a 1h-bar simulator; a 1s stop cannot be
    faithfully backtested there. Dynamic backtests must feed 1s bars through `trail.ts`.
    `manage()` keeps a 1h low-vs-`S` backstop so a coarse run is not unprotected.

## 11. Acceptance criteria

- Score threshold is gone from code, API, dashboard, docs, DB meta.
- `trail.ts` passes the invariant/property suite and the replay on ≥ 10 windows.
- Feed recovers from a 30s outage; no missed breach; no duplicate bar application.
- A dynamic position's stop is decided by 1s closed bars; the 15s tick only reconciles.
- Blind-period rule exits at the first live price, never at a historical level.
- Stagnation at 24 bars and time at 48 bars still fire; TP/kill/regime behaviour unchanged.
- Classic bots produce byte-identical decisions to today's code.
- `bunx tsc --noEmit` and `bun test` clean; paper soak 1 week with no unexplained gap.

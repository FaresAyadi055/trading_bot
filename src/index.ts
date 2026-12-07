import { App, type Ctx } from './http'
import { BAR_MS, config } from './config'
import { db, getMeta, setMeta } from './db'
import { apiRateLimit, authMiddleware, httpsGuard, isSecureRequest, loginWithToken, logout, securityHeaders } from './security'
import {
  activate, botView, cancelPending, createBot, deactivate, deleteBot, exportBot, gcMarketData, getBot, listBots, need,
  loadState, neededSymbols, referencedSymbols, syncUniverseToBots, updateBot,
} from './bots'
import { P, STRATEGY_NAME, STRATEGY_VERSION } from './params'
import { processAll, upsertCandles } from './runner'
import { flushNotifications, notifyApiFailure } from './notify'
import { rt } from './runtime'
import { getExchange, addPaperCapital } from './exchange'
import { startTunnel, stopTunnel, tunnelStatus } from './tunnel'
import { fetchFree, resetCapitalCache, snapshot } from './capital'
import { closeBotNow, executeAll, monitorTick, priceTick } from './live'
import { currentPriceFeed, startPriceFeed } from './feed'
import * as M from './messages'
import { skipStaleBars } from './runner'
import { HttpError, parseCreate, parseUniverseConfig, parseUpdate, parseWhen } from './validate'
import {
  deselectSymbol, getUniverseMax, markUniverseBar, saveUniverse, shareUniverseFromLive,
  setUniverseMax, universeIsShared, universeRows, universeStatus,
} from './universe_store'
import { universeLooksBroken, universeSlotAt, type UniverseRow } from './universe'
import { runWeeklyLossCheck } from './weekly'

const app = new App()

// ---- worker wiring (Binance REST fetching lives in the worker) ----
declare global { var __tbWorker: Worker | undefined }
/** What the worker must pull right now: only assets an active bot listens to; a bot in a trade asks only for its asset. */
function workerSymbols() {
  return neededSymbols().map((symbol) => ({
    symbol,
    since: (db.query('SELECT MAX(open_time) m FROM candles WHERE symbol=?').get(symbol) as { m: number | null }).m,
  }))
}
function syncWorker(force = false) {
  globalThis.__tbWorker?.postMessage({
    type: 'config', base: config.dataBase, delay: config.fetchDelayMs, tagsUrl: config.universeTagsUrl,
    symbols: workerSymbols(), force,
  })
  syncPriceFeed() // the 1s websocket follows open positions only
}
/** Symbols with an open position: the 1s feed is only needed while a bot is actually in a trade. */
function heldSymbols(): string[] {
  const out = new Set<string>()
  for (const b of listBots()) {
    if (b.status !== 'active') continue
    const { st } = loadState(b.id)
    if (st.position) out.add(st.position.symbol)
  }
  return [...out].sort()
}
function syncPriceFeed() {
  currentPriceFeed()?.sync(heldSymbols())
}

let universeReqId = 0
let universeRequestedAt = 0
const UNIVERSE_REQUEST_TTL = 15 * 60_000
/** How often the schedule is checked. A due slot is retried on every tick until a scan records it. */
const UNIVERSE_TICK_MS = 30_000

/**
 * Paper engine of MODE=dual: take the live engine's finished scan out of the live database instead of fetching the
 * whole market a second time. Cheap enough to run on every schedule tick; it only copies when the live snapshot changed.
 */
function shareUniverse(force: boolean) {
  const r = shareUniverseFromLive(force)
  if (!r.synced) {
    if (r.reason === 'error') console.warn('[universe] could not read the live universe:', r.message)
    else if (r.reason !== 'unchanged' && !universeRows(true).length) setMeta('universe_progress', 'waiting for the live scan')
    return false
  }
  syncUniverseToBots()
  syncWorker(true)
  console.log(`[universe] ${r.selected} selected from ${r.candidates} candidates, shared from the live database`)
  return true
}

/**
 * Ask the worker for a new universe snapshot. It is due once per scheduled slot (00:00 and 11:45 UTC); a slot
 * that fails or is missed stays due, so the next tick retries instead of waiting for the following day.
 */
function refreshUniverse(force = false) {
  if (universeIsShared()) return shareUniverse(force)
  const w = globalThis.__tbWorker
  if (!w) return false
  const now = Date.now()
  const slot = universeSlotAt(now)
  const lastSlot = Number(getMeta('universe_slot') ?? 0) || 0
  if (!force && lastSlot >= slot) return false
  // A slot that lands on a bar boundary must wait for that boundary's candle cycle: the snapshot and the signal
  // pass have to be built from the same closed bar, and the scan must not run while a fetch is in flight.
  if (!force && slot % BAR_MS === 0 && (Number(getMeta('worker_last_cycle') ?? 0) || 0) < slot) return false
  if (!force && universeRequestedAt && now - universeRequestedAt < UNIVERSE_REQUEST_TTL) return false
  universeRequestedAt = now
  setMeta('universe_progress', 'requested')
  w.postMessage({ type: 'universe', id: ++universeReqId, maxAssets: getUniverseMax(), slot })
  return true
}

/** How often the completed-week loss check is evaluated; `weekly_checked_week` makes it act once per week. */
const WEEKLY_CHECK_MS = 60_000
/**
 * After each UTC week closes: if the combined realized PnL of all bots is negative, deactivate every active
 * bot (flat ones now, in-trade ones after their exit) and queue one Telegram summary. Idempotent per week.
 */
function checkWeeklyLoss() {
  try {
    const r = runWeeklyLossCheck()
    if (!r.triggered) return
    console.log(`[weekly] week ${new Date(r.start).toISOString().slice(0, 10)} net ${r.pnl.toFixed(2)} USDT -> deactivated ${r.deactivated} now, ${r.afterExit} after exit`)
    syncWorker() // deactivated bots change which assets the worker must pull
    void flushNotifications()
  } catch (e) { console.error('[weekly]', e) }
}

const waiting = new Map<number, (r: any[]) => void>()
let rpcId = 0
function startWorker() {
  globalThis.__tbWorker?.terminate() // hot-reload safe
  const w = new Worker(new URL('./worker.ts', import.meta.url))
  w.onmessage = (e: MessageEvent) => {
    const m = e.data
    if (m.type === 'candles') upsertCandles(m.symbol, m.candles)
    else if (m.type === 'error') {
      setMeta('worker_error', `${new Date().toISOString()} ${m.symbol}: ${m.message}`); console.error('[worker]', m.symbol, m.message)
      notifyApiFailure(`candles:${m.symbol}`, M.msgApiFailed(`Candles ${m.symbol}`, m.message))
      void flushNotifications()
      if (m.permanent) {
        const held = listBots().some((b) => { const { st } = loadState(b.id); return st.position?.symbol === m.symbol || st.pending?.symbol === m.symbol })
        if (!held) { deselectSymbol(m.symbol, 'delisted / not trading'); syncUniverseToBots(); syncWorker() }
      }
    } else if (m.type === 'universeProgress') {
      setMeta('universe_progress', `${m.done}/${m.total}`)
    } else if (m.type === 'universeResult') {
      const rows = m.rows as UniverseRow[]
      const selected = m.selected as string[]
      const counts = m.counts as { total?: number; eligible?: number; volumeOk?: number } | undefined
      const prev = universeRows(true).length
      if (universeLooksBroken(prev, selected.length, m.maxAssets)) {
        // Never replace a healthy universe with an empty/collapsed scan: a partial kline or API failure
        // looks exactly like a legitimate small market, and wiping it would also drop the bots' candles.
        const why = selected.length === 0
          ? `scan returned no selected assets (${rows.length} candidates evaluated)`
          : `scan collapsed from ${prev} to ${selected.length} selected assets`
        setMeta('universe_progress', 'error')
        setMeta('universe_error', `${new Date().toISOString()} ${why}; previous universe kept`)
        // Back off like an ordinary scan request: otherwise the stale `universe_updated_bar` keeps this
        // "due" and every worker cycle would immediately retry the failing scan.
        universeRequestedAt = Date.now()
        console.error('[universe]', why)
        notifyApiFailure('universe', M.msgApiFailed('Universe scan', `${why}; previous universe kept`))
        void flushNotifications()
        return
      }
      saveUniverse(rows, selected)
      universeRequestedAt = 0
      setMeta('universe_slot', String(m.slot ?? universeSlotAt(m.at)))
      if (counts) {
        setMeta('universe_total_symbols', String(counts.total ?? 0))
        setMeta('universe_eligible_symbols', String(counts.eligible ?? 0))
      }
      markUniverseBar(Math.floor(m.at / BAR_MS) - 1)
      setMeta('universe_progress', 'done')
      db.query('DELETE FROM meta WHERE key=?').run('universe_error')
      syncUniverseToBots()
      syncWorker(true)
      console.log(`[universe] ${selected.length}/${getUniverseMax()} selected from ${rows.length} candidates in ${Math.round((m.at - m.startedAt) / 1000)}s`)
    } else if (m.type === 'universeError') {
      // A retryable error (the boundary bar is not published yet) must not burn the back-off window: clearing
      // the timestamp lets the next schedule tick retry as soon as the exchange catches up.
      universeRequestedAt = m.retryable ? 0 : Date.now()
      setMeta('universe_progress', 'error')
      setMeta('universe_error', `${new Date().toISOString()} ${m.message}`)
      console.error('[universe]', m.message)
      notifyApiFailure('universe', M.msgApiFailed('Universe scan', m.message))
      void flushNotifications()
    } else if (m.type === 'cycleDone') {
      setMeta('worker_last_cycle', String(m.at))
      if (m.ok) db.query('DELETE FROM meta WHERE key=?').run('worker_error') // a clean cycle supersedes any stale error
      try { processAll() } catch (err) { console.error('[processAll]', err) }
      checkWeeklyLoss() // the week-end bar is booked now; acts at most once per week
      refreshUniverse()
      syncWorker() // a bot that entered / exited a trade changes which assets must be pulled
      void flushNotifications()
      if (rt.live) void executeAll().catch((err) => console.error('[executeAll]', err)).finally(() => { syncWorker(); void flushNotifications() }) // real orders for the decisions just made
    }
  }
  globalThis.__tbWorker = w
  syncWorker()
}

/** Fresh free USDT of the account; the capital ledger cannot be enforced without it, so failure is a 503 (fail closed). */
async function freeOrFail(): Promise<number> {
  try { return await fetchFree() } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    notifyApiFailure('balances', M.msgApiFailed('Account balance', msg))
    void flushNotifications()
    throw new HttpError(503, `binance_unavailable: could not read the account balance (${msg})`)
  }
}
const lockedNow = (id: string) => { const { st } = loadState(id); return st.position?.symbol ?? st.pending?.symbol ?? null }

// ---- auth / HTTP hardening ----
const body = async (c: Ctx): Promise<any> => { try { return await c.req.json() } catch { return {} } }
app.use('*', securityHeaders)
app.use('*', httpsGuard)
app.use('/api/*', apiRateLimit)
// The session endpoint is the only API route reachable without a credential.
app.post('/api/session', async (c) => loginWithToken(c, (await body(c)).token))
app.delete('/api/session', (c) => logout(c))
app.use('/api/*', authMiddleware)
app.onError((err, c) => {
  if (err instanceof HttpError) return c.json(err.issues ? { error: err.message, issues: err.issues } : { error: err.message }, err.status)
  if (err instanceof SyntaxError) return c.json({ error: 'invalid JSON body' }, 400)
  console.error(err)
  return c.json({ error: 'internal_error' }, 500)
})

// ---- static dashboard (streamed from disk, not cached in memory) ----
const page = () => new Response(Bun.file(new URL('../public/index.html', import.meta.url)), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
app.get('/', (c) => c.redirect('/bot'))
app.get('/bot', page) // frontend root
app.get('/bot/', page)
app.get('/bot/dashboard', page)
app.get('/bot/icon.svg', () => new Response(Bun.file(new URL('../public/icon.svg', import.meta.url)), { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' } })) // dashboard route
app.get('/health', (c) => c.json({ ok: true }))

// ---- API ----
app.get('/api/status', (c) => {
  const last = (db.query('SELECT symbol, MAX(open_time) t, COUNT(*) n FROM candles GROUP BY symbol').all() as any[])
  const pulled = neededSymbols()
  const tracked = [...referencedSymbols()].sort()
  const uni = universeStatus()
  return c.json({
    now: Date.now(), nextBarAt: (Math.floor(Date.now() / BAR_MS) + 1) * BAR_MS, strategy: STRATEGY_VERSION,
    strategies: STRATEGY_NAME, bAvailable: config.mode === 'test', regimeAnchor: P.regimeAnchor, binanceBase: config.dataBase, binanceWs: config.binanceWs, executionBase: config.executionBase, mode: config.mode, exchange: getExchange().name, live: rt.live,
    feed: { symbols: currentPriceFeed()?.symbols() ?? [], health: currentPriceFeed()?.health() ?? 'down' },
    auth: c.auth, secure: isSecureRequest(c),
    universe: { shared: uni.shared, selected: uni.selected.length, max: uni.maxAssets, candidates: uni.candidates, updatedAt: uni.updatedAt, updatedBar: uni.updatedBar, progress: getMeta('universe_progress'), error: getMeta('universe_error') },
    symbolsTracked: tracked, symbolsPulled: pulled, symbolsPaused: tracked.filter((s) => !pulled.includes(s)),
    workerLastCycle: Number(getMeta('worker_last_cycle') ?? 0) || null, workerError: getMeta('worker_error'),
    lastProcessedAt: Number(getMeta('last_processed_at') ?? 0) || null, candles: last, telegram: !!(config.telegramToken && config.telegramChatId),
    tunnel: config.tunnel ? tunnelStatus() : null,
    schemaVersion: getMeta('schema_version'), botCount: listBots().length,
  })
})
/** Which engine this is. In MODE=dual the supervisor answers this route itself (src/dual.ts) with both engines. */
app.get('/api/mode', (c) => c.json({ dual: false, mode: config.mode }))
app.get('/api/universe', (c) => c.json(universeStatus()))
app.put('/api/universe/config', async (c) => {
  if (universeIsShared()) throw new HttpError(409, 'universe_is_shared: the paper engine copies the live universe, change the max assets in the live view')
  const { maxAssets } = parseUniverseConfig(await body(c))
  const max = setUniverseMax(maxAssets)
  syncUniverseToBots()
  syncWorker()
  return c.json({ maxAssets: max })
})
app.post('/api/universe/refresh', (c) => {
  // Shared universe: "refresh" re-copies the live snapshot (instant); a new scan can only be started in the live view.
  const started = refreshUniverse(true)
  return c.json({ started }, started ? 202 : 409)
})
app.get('/api/capital', async (c) => {
  try { return c.json(await snapshot(c.query('fresh') === '1')) }
  catch (e) { throw new HttpError(503, `binance_unavailable: ${e instanceof Error ? e.message : e}`) }
})
/** Paper mode only: credit fake USDT to the simulated account (dashboard "Add test capital"). */
app.post('/api/paper/capital', async (c) => {
  if (config.mode !== 'test') throw new HttpError(400, 'paper_capital_is_only_available_in_test_mode')
  const amount = Number((await body(c)).amount)
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1e9) throw new HttpError(400, 'amount must be a positive number (max 1e9)')
  const usdt = addPaperCapital(amount)
  resetCapitalCache()
  return c.json({ added: amount, usdt, mode: config.mode })
})
app.get('/api/market', (c) =>
  c.json((db.query('SELECT symbol, bar_time, features, updated_at FROM symbol_features ORDER BY symbol').all() as any[]).map((r) => ({ symbol: r.symbol, barTime: r.bar_time, updatedAt: r.updated_at, features: JSON.parse(r.features) }))))

app.get('/api/bots', (c) => c.json(listBots().map(botView)))
app.post('/api/bots', async (c) => {
  const input = parseCreate(await body(c))
  const free = rt.live ? await freeOrFail() : undefined // fresh balance, then check + insert synchronously: bots can never over-allocate
  const bot = createBot(input, free)
  syncWorker()
  return c.json(botView(bot), 201)
})
app.get('/api/bots/:id', (c) => c.json(botView(need(c.param('id')))))
app.patch('/api/bots/:id', async (c) => {
  const id = c.param('id')
  const cur = need(id)
  const input = parseUpdate(await body(c))
  const free = rt.live && input.capital != null && input.capital > cur.initial_capital ? await freeOrFail() : undefined
  const b = updateBot(id, input, free)
  gcMarketData()
  syncWorker()
  return c.json(botView(b))
})
app.delete('/api/bots/:id', async (c) => {
  const when = parseWhen(c.query('when'))
  if (rt.live && when === 'now') await closeBotNow(c.param('id'))
  const r = deleteBot(c.param('id'), when)
  if (r === 'deleted') { gcMarketData(); syncWorker(); void flushNotifications() }
  return c.json({ result: r }, r === 'deleted' ? 200 : 202)
})
app.post('/api/bots/:id/activate', async (c) => {
  const id = c.param('id')
  const free = rt.live && need(id).status === 'inactive' ? await freeOrFail() : undefined
  const b = activate(id, free); syncWorker(); void flushNotifications(); return c.json(botView(b))
})
app.post('/api/bots/:id/deactivate', async (c) => {
  const when = parseWhen(await body(c))
  if (rt.live && when === 'now') await closeBotNow(c.param('id'))
  const b = deactivate(c.param('id'), when)
  gcMarketData()
  syncWorker()
  void flushNotifications()
  return c.json(botView(b))
})
/** Exit the open trade now: market sell (reason MANUAL), cancel its resting stop, book the real fill. */
app.post('/api/bots/:id/exit', async (c) => {
  const id = c.param('id')
  await closeBotNow(id, 'MANUAL')
  syncWorker()
  void flushNotifications()
  return c.json(botView(need(id)))
})
app.delete('/api/bots/:id/pending/:type', (c) => c.json(botView(cancelPending(c.param('id'), c.param('type')))))
app.get('/api/bots/:id/transactions', (c) => {
  need(c.param('id'))
  const limit = Math.max(1, Math.min(Number(c.query('limit') ?? 200) || 200, 1000))
  const before = Number(c.query('before') ?? 0) || Number.MAX_SAFE_INTEGER
  return c.json(db.query('SELECT * FROM transactions WHERE bot_id=? AND id<? ORDER BY id DESC LIMIT ?').all(c.param('id'), before, limit))
})
app.get('/api/bots/:id/events', (c) => { need(c.param('id')); return c.json(db.query('SELECT * FROM events WHERE bot_id=? ORDER BY id DESC LIMIT 200').all(c.param('id'))) })
app.get('/api/bots/:id/export', (c) => {
  const id = c.param('id')
  return new Response(JSON.stringify(exportBot(id), null, 2), {
    headers: { 'content-type': 'application/json', 'content-disposition': `attachment; filename="bot-${id}.json"` },
  })
})

// ---- boot ----
let shuttingDown = false
function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  const hadTunnel = !!globalThis.__tbTunnel
  try {
    try { currentPriceFeed()?.close() } catch (e) { console.error('[shutdown] feed', e) }
    try { stopTunnel() } catch (e) { console.error('[shutdown] tunnel', e) }
    globalThis.__tbWorker?.terminate()
  } finally {
    // Give cloudflared time to act on SIGTERM. Exiting immediately can leave it orphaned, and the next
    // start then runs a second quick tunnel from the same IP (Cloudflare rate-limits that).
    if (hadTunnel) setTimeout(() => process.exit(0), 1500)
    else process.exit(0)
  }
}

if (!process.env.NO_WORKER) {
  rt.live = true // execution + capital enforcement (real in live mode, simulated in paper mode; pure-engine tests leave it off)
  // No catch-up replay: bars that closed while the process was down are skipped. There is no connectivity
  // heartbeat; failures surface only through real requests (worker errors / order failures).
  for (const b of listBots()) if (b.status === 'active') skipStaleBars(b.id)
  syncUniverseToBots()
  startPriceFeed() // 1s price feed for open positions (the 15s REST monitor stays the backstop)
  startWorker()
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  // MODE=dual: this engine is a child of the supervisor. If the supervisor dies without a chance to stop its children
  // (kill -9, out of memory), an orphaned live engine would keep trading unsupervised and hold its port and database.
  const supervisor = Number(process.env.TB_SUPERVISOR_PID) || 0
  if (supervisor) setInterval(() => { if (process.ppid !== supervisor) { console.error('[boot] the supervisor is gone, shutting down'); shutdown() } }, 2000)
  refreshUniverse(true)
  // Schedule tick: the 00:00 and 11:45 UTC slots are the only moments a new universe may be requested, and a
  // slot that fails stays due, so this also acts as the retry loop.
  setInterval(() => { try { refreshUniverse() } catch (e) { console.error('[universe]', e) } }, UNIVERSE_TICK_MS)
  // Weekly guard: independent of the worker cycle, so a delayed cycle still gets the check once processAll has run.
  setInterval(checkWeeklyLoss, WEEKLY_CHECK_MS)
  checkWeeklyLoss()
  void flushNotifications()
  setInterval(() => void monitorTick().then(() => { syncPriceFeed(); return flushNotifications() }).catch((e) => console.error('[monitor]', e)), config.stopPollMs)
  // 1s websocket triggers while a position is open; the 15s monitor above stays the reconciliation backstop.
  setInterval(() => void priceTick().then((hit) => { if (!hit) return; syncPriceFeed(); return flushNotifications() }).catch((e) => console.error('[priceTick]', e)), config.priceTickMs)
  void executeAll().catch((e) => console.error('[executeAll]', e)).finally(() => { syncPriceFeed(); void flushNotifications() })
  console.log(`[boot] MODE=${config.mode} exchange=${getExchange().name} execution=${config.executionBase} data=${config.dataBase} url=${config.baseUrl}`)
}

// TUNNEL=true: start the temporary Cloudflare tunnel with the app and announce its URL once connected.
// Not tied to the worker, so the dashboard/tunnel also work with NO_WORKER=1.
// `bun run start` enters through src/main.ts, which hands over to this module (or to the dual supervisor).
const isEntry = import.meta.main || Bun.main === new URL('./main.ts', import.meta.url).pathname
if (config.tunnel && isEntry) {
  startTunnel()
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  process.once('exit', stopTunnel)
}

export default { port: config.port, hostname: config.host, fetch: app.fetch, idleTimeout: 30 }
export { app, getBot }
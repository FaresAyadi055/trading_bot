/**
 * MODE=dual: the live engine and the paper engine run side by side, each as its own child process with its own
 * database (`data/` and `data-test/`). This module is the supervisor in front of them. It owns the public port and
 * does three things:
 *
 *  1. serves the dashboard and the session / token security (the engines are never exposed: loopback only);
 *  2. starts, watches and restarts the two engine processes (`bun src/index.ts` with MODE=live / MODE=test);
 *  3. routes the API: `/api/live/...` goes to the live engine and `/api/test/...` to the paper engine, both as the
 *     engine's normal `/api/...`. The dashboard's mode badge picks the prefix. A request without a prefix is
 *     refused, so a script can never act on the wrong engine by omission.
 *
 * Why processes: the engine keeps its state in module singletons (config, database, exchange, price feed). Two
 * processes make it impossible for a paper action to touch the live books or the other way round, and the trading
 * code runs exactly as it does in the single modes.
 *
 * The supervisor never opens a database and never trades. The one thing the engines share is the universe: only
 * the live engine scans the market, the paper engine copies the finished snapshot from the live database
 * (`UNIVERSE_SHARE_FROM`, see universe_store.ts).
 */
import { resolve } from 'node:path'
import type { Subprocess } from 'bun'
import { App, type Ctx } from './http'
import { config } from './config'
import { apiRateLimit, authMiddleware, httpsGuard, loginWithToken, logout, securityHeaders } from './security'
import { startTunnel, stopTunnel } from './tunnel'

export type View = 'live' | 'test'
export const VIEWS: readonly View[] = ['live', 'test']

/** Header names that must not be copied across a proxy hop (RFC 9110 §7.6.1) plus the ones the hop recomputes. */
const HOP_HEADERS = ['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-authorization', 'proxy-authenticate', 'te', 'trailer', 'host', 'content-length', 'content-encoding']
const UPSTREAM_TIMEOUT_MS = 25_000

export interface EngineState { view: View; port: number; up: boolean; pid: number | null; since: number | null; restarts: number }

/**
 * The gateway app. `ports` are the loopback ports of the engines; `state` says whether each engine is reachable
 * (the supervisor passes its health probe, a test passes a stub). Exported without side effects so it can be
 * tested against stub upstreams.
 */
export function createGateway(opts: { ports: Record<View, number>; state: () => Record<View, EngineState> }) {
  const app = new App()
  const body = async (c: Ctx): Promise<any> => { try { return await c.req.json() } catch { return {} } }

  async function forward(c: Ctx, view: View): Promise<Response> {
    const st = opts.state()[view]
    if (!st.up) return c.json({ error: 'engine_unavailable', mode: view, message: `the ${view} engine is not running (yet)` }, 503)
    // `/api/<view>/bots/1?x=y` -> `/api/bots/1?x=y`
    const path = '/api' + c.path.slice(`/api/${view}`.length)
    const headers = new Headers()
    const type = c.reqHeader('content-type')
    if (type) headers.set('content-type', type)
    // The supervisor has already authenticated the caller (cookie or token); the engine only knows the shared token.
    // Cookies, Origin and the caller's own Authorization header never reach it.
    headers.set('authorization', `Bearer ${config.accessToken}`)
    const hasBody = c.method !== 'GET' && c.method !== 'HEAD'
    try {
      const res = await fetch(`http://127.0.0.1:${opts.ports[view]}${path}${c.url.search}`, {
        method: c.method, headers, body: hasBody ? await c.req.arrayBuffer() : undefined,
        redirect: 'manual', signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      })
      const out = new Headers(res.headers)
      for (const h of HOP_HEADERS) out.delete(h)
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out })
    } catch (e) {
      const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')
      return c.json({ error: timeout ? 'engine_timeout' : 'engine_unreachable', mode: view, message: `the ${view} engine did not answer` }, timeout ? 504 : 502)
    }
  }

  app.use('*', securityHeaders)
  app.use('*', httpsGuard)
  app.use('/api/*', apiRateLimit)
  app.post('/api/session', async (c) => loginWithToken(c, (await body(c)).token))
  app.delete('/api/session', (c) => logout(c))
  app.use('/api/*', authMiddleware)

  app.get('/api/mode', (c) => c.json({ dual: true, default: 'live', views: opts.state() }))
  for (const view of VIEWS) app.use(`/api/${view}/*`, (c) => forward(c, view))
  // Unprefixed API calls are ambiguous in dual mode, so they are refused instead of guessing an engine.
  app.use('/api/*', (c) => c.json({ error: 'mode_required', message: 'MODE=dual runs two engines: use /api/live/... or /api/test/...' }, 400))

  const page = () => new Response(Bun.file(new URL('../public/index.html', import.meta.url)), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
  app.get('/', (c) => c.redirect('/bot'))
  app.get('/bot', page)
  app.get('/bot/', page)
  app.get('/bot/dashboard', page)
  app.get('/bot/icon.svg', () => new Response(Bun.file(new URL('../public/icon.svg', import.meta.url)), { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' } }))
  app.get('/health', (c) => c.json({ ok: true }))
  app.onError((err, c) => { console.error(err); return c.json({ error: 'internal_error' }, 500) })
  return app
}

// ---- engine supervision ---------------------------------------------------------------------------------------------

/** The environment of one engine process: same .env, but pinned mode, loopback port and no public-facing features. */
export function engineEnv(view: View, env: Record<string, string | undefined> = process.env): Record<string, string> {
  const e: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) if (v !== undefined) e[k] = v
  Object.assign(e, {
    MODE: view,
    PORT: String(view === 'live' ? config.dualLivePort : config.dualTestPort),
    HOST: '127.0.0.1',
    // Only the supervisor is public: it runs the tunnel and enforces HTTPS / rate limits. Behind it the engine sees
    // one trusted loopback client, so its own limiter must not throttle the dashboard.
    TUNNEL: '0', TRUST_PROXY: '0', FORCE_HTTPS: '0', API_RATE_LIMIT_MAX: '1000000',
    // The engine exits when this process disappears (see src/index.ts), so a killed supervisor cannot leave a live engine behind.
    TB_SUPERVISOR_PID: String(process.pid),
  })
  delete e.LIVE_PORT; delete e.TEST_PORT
  if (view === 'live') {
    delete e.TEST_DB_RESET; delete e.UNIVERSE_SHARE_FROM
  } else {
    // The paper engine never sees exchange credentials and takes the universe from the live database.
    delete e.BINANCE_API_KEY; delete e.BINANCE_API_SECRET
    e.UNIVERSE_SHARE_FROM = resolve(config.liveDbPath)
    // Both engines may report to one Telegram chat: tag the paper one.
    e.TELEGRAM_PREFIX = `${e.TELEGRAM_PREFIX ?? ''}[TEST] `
  }
  return e
}

async function pump(stream: ReadableStream<Uint8Array> | null | undefined, tag: string, log: (s: string) => void) {
  if (!stream) return
  const dec = new TextDecoder()
  let buf = ''
  try {
    for await (const chunk of stream) {
      buf += dec.decode(chunk, { stream: true })
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) { log(`[${tag}] ${buf.slice(0, i)}`); buf = buf.slice(i + 1) }
    }
  } catch { /* the process went away */ }
  if (buf) log(`[${tag}] ${buf}`)
}

declare global { var __tbDualStop: (() => void) | undefined }

function bootSupervisor() {
  globalThis.__tbDualStop?.() // hot-reload safe: never leave a second pair of engines behind
  const state: Record<View, EngineState> = {
    live: { view: 'live', port: config.dualLivePort, up: false, pid: null, since: null, restarts: 0 },
    test: { view: 'test', port: config.dualTestPort, up: false, pid: null, since: null, restarts: 0 },
  }
  const procs: Partial<Record<View, Subprocess>> = {}
  let stopping = false
  const entry = new URL('./index.ts', import.meta.url).pathname

  async function probe(view: View) {
    try {
      const r = await fetch(`http://127.0.0.1:${state[view].port}/health`, { signal: AbortSignal.timeout(1500) })
      state[view].up = r.ok
    } catch { state[view].up = false }
  }
  const probeTimer = setInterval(() => { for (const v of VIEWS) if (procs[v]) void probe(v) }, 2000)

  async function waitUp(view: View, ms: number) {
    const end = Date.now() + ms
    while (Date.now() < end && !stopping) { await probe(view); if (state[view].up) return true; await Bun.sleep(300) }
    return false
  }

  /** Run one engine for as long as the supervisor lives: restart it with a growing delay when it exits. */
  async function run(view: View) {
    let delay = 2000
    while (!stopping) {
      const started = Date.now()
      const proc = Bun.spawn({ cmd: [process.execPath, 'run', entry], cwd: process.cwd(), env: engineEnv(view), stdout: 'pipe', stderr: 'pipe' })
      procs[view] = proc
      state[view].pid = proc.pid; state[view].since = started
      void pump(proc.stdout as ReadableStream<Uint8Array>, view, console.log)
      void pump(proc.stderr as ReadableStream<Uint8Array>, view, console.error)
      const code = await proc.exited
      state[view].up = false; state[view].pid = null; delete procs[view]
      if (stopping) return
      delay = Date.now() - started > 60_000 ? 2000 : Math.min(delay * 2, 30_000) // a run that lasted a minute was healthy
      state[view].restarts++
      console.error(`[dual] ${view} engine exited (code ${code}); restarting in ${Math.round(delay / 1000)}s`)
      await Bun.sleep(delay)
    }
  }

  const stop = () => {
    if (stopping) return
    stopping = true
    clearInterval(probeTimer)
    for (const v of VIEWS) { try { procs[v]?.kill('SIGTERM') } catch { /* already gone */ } }
  }
  globalThis.__tbDualStop = stop

  // Live first: the paper engine seeds its database from the live one on its first boot and then reads its universe.
  void run('live')
  void waitUp('live', 60_000).then((ok) => {
    if (!ok && !stopping) console.error('[dual] the live engine is not answering after 60s; starting the test engine anyway')
    if (!stopping) void run('test')
  })

  const shutdown = () => {
    const hadTunnel = !!globalThis.__tbTunnel
    const exits = VIEWS.map((v) => procs[v]?.exited)
    stop()
    try { stopTunnel() } catch (e) { console.error('[shutdown] tunnel', e) }
    // Let the engines close their feeds and workers (they exit on SIGTERM), and cloudflared act on its own SIGTERM.
    void Promise.all(exits).then(() => setTimeout(() => process.exit(0), hadTunnel ? 1500 : 0))
    setTimeout(() => process.exit(0), 5000).unref()
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  process.once('exit', () => { for (const v of VIEWS) { try { procs[v]?.kill('SIGKILL') } catch { /* ignore */ } } })

  console.log(`[boot] MODE=dual url=${config.baseUrl} live=127.0.0.1:${config.dualLivePort} test=127.0.0.1:${config.dualTestPort} (paper universe shared from ${config.liveDbPath})`)
  return state
}

let state: Record<View, EngineState> | null = null
if (config.dual) {
  state = bootSupervisor()
  const isEntry = import.meta.main || Bun.main === new URL('./main.ts', import.meta.url).pathname
  if (config.tunnel && isEntry) {
    startTunnel()
    process.once('exit', stopTunnel)
  }
}

const idle = (view: View): EngineState => ({ view, port: view === 'live' ? config.dualLivePort : config.dualTestPort, up: false, pid: null, since: null, restarts: 0 })
const gateway = createGateway({
  ports: { live: config.dualLivePort, test: config.dualTestPort },
  state: () => state ?? { live: idle('live'), test: idle('test') },
})

export default { port: config.port, hostname: config.host, fetch: gateway.fetch, idleTimeout: 30 }

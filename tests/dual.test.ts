// MODE=dual: the gateway in front of the live / paper engines, the engines' environment, and the universe the paper
// engine copies out of the live database instead of scanning again.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

process.env.MODE = 'test'

const { createGateway, engineEnv } = await import('../src/dual')
type EngineState = import('../src/dual').EngineState
const { config } = await import('../src/config')
const { db, getMeta, setMeta } = await import('../src/db')
const { ensureSchema } = await import('../src/schema')
const { shareUniverseFromLive, universeRows, universeStatus } = await import('../src/universe_store')

// ---- gateway ---------------------------------------------------------------------------------------------------------

interface Seen { method: string; path: string; auth: string | null; cookie: string | null; origin: string | null; body: string }
const seen: Record<'live' | 'test', Seen[]> = { live: [], test: [] }
const servers: ReturnType<typeof Bun.serve>[] = []
const ports = { live: 0, test: 0 }
const up = { live: true, test: true }

const stub = (name: 'live' | 'test') => Bun.serve({
  port: 0, hostname: '127.0.0.1',
  async fetch(req) {
    const u = new URL(req.url)
    seen[name].push({ method: req.method, path: u.pathname + u.search, auth: req.headers.get('authorization'), cookie: req.headers.get('cookie'), origin: req.headers.get('origin'), body: await req.text() })
    if (u.pathname === '/api/status') return Response.json({ mode: name })
    if (u.pathname === '/api/slow') return new Response('teapot', { status: 418, headers: { 'x-engine': name, 'content-disposition': 'attachment; filename="x.json"' } })
    return Response.json({ engine: name, path: u.pathname })
  },
})

const state = (): Record<'live' | 'test', EngineState> => ({
  live: { view: 'live', port: ports.live, up: up.live, pid: 1, since: 1, restarts: 0 },
  test: { view: 'test', port: ports.test, up: up.test, pid: 2, since: 2, restarts: 1 },
})
let gw: ReturnType<typeof createGateway>
let n = 100
const call = (path: string, init: RequestInit = {}) =>
  gw.request('https://bot.example.com' + path, { ...init, headers: { authorization: 'Bearer test-token', 'cf-connecting-ip': `198.51.100.${n++}`, ...(init.headers as object) } })

beforeAll(() => {
  for (const v of ['live', 'test'] as const) { const s = stub(v); servers.push(s); ports[v] = s.port! }
  gw = createGateway({ ports, state })
})
afterAll(() => { for (const s of servers) s.stop(true) })

describe('gateway', () => {
  test('every API route needs a credential', async () => {
    const r = await gw.request('https://bot.example.com/api/live/status', { headers: { 'cf-connecting-ip': '198.51.100.1' } })
    expect(r.status).toBe(401)
    expect(seen.live.length).toBe(0)
  })

  test('/api/mode reports both engines', async () => {
    const j = (await (await call('/api/mode')).json()) as any
    expect(j.dual).toBe(true)
    expect(j.views.live.up).toBe(true)
    expect(j.views.test.restarts).toBe(1)
  })

  test('the prefix picks the engine and is stripped', async () => {
    expect(((await (await call('/api/live/status')).json()) as any).mode).toBe('live')
    expect(((await (await call('/api/test/status')).json()) as any).mode).toBe('test')
    expect(seen.live.at(-1)!.path).toBe('/api/status')
    expect(seen.test.at(-1)!.path).toBe('/api/status')
  })

  test('method, query string and body are forwarded; the engine only ever gets the shared token', async () => {
    const r = await call('/api/test/bots/7/activate?when=now', {
      method: 'POST', body: JSON.stringify({ a: 1 }),
      headers: { 'content-type': 'application/json', cookie: 'tb_session=junk', origin: 'https://bot.example.com' },
    })
    expect(r.status).toBe(200)
    const s = seen.test.at(-1)!
    expect(s.method).toBe('POST')
    expect(s.path).toBe('/api/bots/7/activate?when=now')
    expect(JSON.parse(s.body)).toEqual({ a: 1 })
    expect(s.auth).toBe('Bearer test-token')
    expect(s.cookie).toBeNull()
    expect(s.origin).toBeNull()
  })

  test('a live request never reaches the paper engine and the other way round', async () => {
    const before = { live: seen.live.length, test: seen.test.length }
    await call('/api/live/bots', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })
    expect(seen.live.length).toBe(before.live + 1)
    expect(seen.test.length).toBe(before.test)
    await call('/api/test/bots', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })
    expect(seen.live.length).toBe(before.live + 1)
    expect(seen.test.length).toBe(before.test + 1)
  })

  test('a caller token that is wrong is refused before any engine sees it', async () => {
    const before = seen.live.length
    const r = await call('/api/live/bots', { headers: { authorization: 'Bearer nope' } })
    expect(r.status).toBe(401)
    expect(seen.live.length).toBe(before)
  })

  test('status and headers of the engine answer pass through', async () => {
    const r = await call('/api/live/slow')
    expect(r.status).toBe(418)
    expect(r.headers.get('x-engine')).toBe('live')
    expect(r.headers.get('content-disposition')).toContain('attachment')
  })

  test('an API call without a prefix is refused instead of guessing an engine', async () => {
    const before = { live: seen.live.length, test: seen.test.length }
    const r = await call('/api/bots', { method: 'POST', body: '{}' })
    expect(r.status).toBe(400)
    expect(((await r.json()) as any).error).toBe('mode_required')
    expect(seen.live.length).toBe(before.live)
    expect(seen.test.length).toBe(before.test)
  })

  test('an engine that is down answers 503 and the other one keeps working', async () => {
    up.test = false
    try {
      const r = await call('/api/test/status')
      expect(r.status).toBe(503)
      expect(((await r.json()) as any).error).toBe('engine_unavailable')
      expect((await call('/api/live/status')).status).toBe(200)
    } finally { up.test = true }
  })

  test('an engine that stops answering is a 502, not a hang or a crash', async () => {
    const dead = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') })
    const port = dead.port!
    dead.stop(true)
    const g = createGateway({ ports: { live: port, test: ports.test }, state })
    const r = await g.request('https://bot.example.com/api/live/status', { headers: { authorization: 'Bearer test-token', 'cf-connecting-ip': '198.51.100.250' } })
    expect(r.status).toBe(502)
  })

  test('the dashboard page is served by the gateway', async () => {
    const r = await gw.request('https://bot.example.com/bot', { headers: { 'cf-connecting-ip': '198.51.100.251' } })
    expect(r.status).toBe(200)
    expect(await r.text()).toContain('switch-mode')
  })
})

// ---- engine environment ----------------------------------------------------------------------------------------------

describe('engine environment', () => {
  const base = { ACCESS_TOKEN: 'tok', BINANCE_API_KEY: 'k', BINANCE_API_SECRET: 's', TUNNEL: 'true', TEST_DB_RESET: '1', TELEGRAM_BOT_TOKEN: 't', MODE: 'dual', PORT: '3000' }

  test('the live engine is pinned to live, to loopback and never publishes a tunnel', () => {
    const e = engineEnv('live', base)
    expect(e.MODE).toBe('live')
    expect(e.HOST).toBe('127.0.0.1')
    expect(e.PORT).toBe(String(config.dualLivePort))
    expect(e.TUNNEL).toBe('0')
    expect(e.BINANCE_API_KEY).toBe('k')
    expect(e.UNIVERSE_SHARE_FROM).toBeUndefined()
    expect(e.TEST_DB_RESET).toBeUndefined() // a reset of the paper database must never be reachable from the live process
  })

  test('the paper engine gets no exchange credentials, reads the live universe and is tagged in Telegram', () => {
    const e = engineEnv('test', base)
    expect(e.MODE).toBe('test')
    expect(e.PORT).toBe(String(config.dualTestPort))
    expect(e.BINANCE_API_KEY).toBeUndefined()
    expect(e.BINANCE_API_SECRET).toBeUndefined()
    expect(e.UNIVERSE_SHARE_FROM).toBe(resolve(config.liveDbPath))
    expect(e.TELEGRAM_PREFIX).toContain('[TEST]')
    expect(e.TEST_DB_RESET).toBe('1')
  })
})

// ---- universe shared from the live database --------------------------------------------------------------------------

describe('shared universe', () => {
  let dir: string
  let livePath: string
  const row = (symbol: string, selected: number, rank: number | null) =>
    [symbol, selected, rank, JSON.stringify({ quoteVolume24h: 1e9, historyOk: true }), selected ? 'ok' : 'low volume', 1000, selected ? 500 : null] as const
  const writeLive = (rows: ReturnType<typeof row>[], meta: Record<string, string>) => {
    const live = new Database(livePath, { create: true })
    try {
      ensureSchema(live)
      live.run('DELETE FROM universe')
      const ins = live.query('INSERT INTO universe(symbol,selected,rank,metrics,reason,updated_at,added_at) VALUES(?,?,?,?,?,?,?)')
      for (const r of rows) ins.run(...r)
      for (const [k, v] of Object.entries(meta)) live.query('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, v)
    } finally { live.close() }
  }
  const keys = ['universe_updated_at', 'universe_updated_bar', 'universe_slot', 'universe_total_symbols', 'universe_eligible_symbols', 'universe_max_assets', 'universe_shared_stamp', 'universe_shared_at', 'universe_progress', 'universe_error']

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'tb-dual-'))
    livePath = join(dir, 'live.sqlite')
    db.run('DELETE FROM universe')
    for (const k of keys) db.query('DELETE FROM meta WHERE key=?').run(k)
  })
  afterAll(() => {
    db.run('DELETE FROM universe')
    for (const k of keys) db.query('DELETE FROM meta WHERE key=?').run(k)
    rmSync(dir, { recursive: true, force: true })
  })

  test('nothing to copy yet: no live database, then an empty one', () => {
    expect(shareUniverseFromLive(false, livePath)).toMatchObject({ synced: false, reason: 'no_source' })
    expect(shareUniverseFromLive(false, '')).toMatchObject({ synced: false, reason: 'no_source' })
    writeLive([], {})
    expect(shareUniverseFromLive(false, livePath)).toMatchObject({ synced: false, reason: 'source_empty' })
    expect(universeRows().length).toBe(0)
  })

  test('the live snapshot is copied into the paper database, rows and scan meta together', () => {
    writeLive([row('BTCUSDT', 1, 1), row('ETHUSDT', 1, 2), row('XYZUSDT', 0, null)], {
      universe_updated_at: '1700000000000', universe_updated_bar: '42', universe_slot: '1699999000000',
      universe_total_symbols: '600', universe_eligible_symbols: '400', universe_max_assets: '25',
    })
    const r = shareUniverseFromLive(false, livePath)
    expect(r).toEqual({ synced: true, selected: 2, candidates: 3 })
    expect(universeRows(true).map((x) => x.symbol)).toEqual(['BTCUSDT', 'ETHUSDT'])
    expect(universeRows().find((x) => x.symbol === 'XYZUSDT')!.selected).toBe(false)
    expect(getMeta('universe_updated_at')).toBe('1700000000000')
    expect(getMeta('universe_total_symbols')).toBe('600')
    expect(getMeta('universe_max_assets')).toBe('25')
    expect(getMeta('universe_progress')).toBe('done')
    expect(universeStatus().maxAssets).toBe(25)
  })

  test('an unchanged live snapshot is not copied again (every tick is a cheap no-op) unless forced', () => {
    expect(shareUniverseFromLive(false, livePath)).toMatchObject({ synced: false, reason: 'unchanged' })
    expect(shareUniverseFromLive(true, livePath)).toMatchObject({ synced: true })
  })

  test('a new live scan replaces the paper universe', () => {
    writeLive([row('SOLUSDT', 1, 1)], { universe_updated_at: '1700009999999' })
    expect(shareUniverseFromLive(false, livePath)).toMatchObject({ synced: true, selected: 1 })
    expect(universeRows().map((x) => x.symbol)).toEqual(['SOLUSDT'])
  })

  test('a stale scan error of the paper database is cleared by a successful copy', () => {
    setMeta('universe_error', 'old')
    writeLive([row('SOLUSDT', 1, 1)], { universe_updated_at: '1700019999999' })
    shareUniverseFromLive(false, livePath)
    expect(getMeta('universe_error')).toBeNull()
  })

  test('the live database is only read: its rows and meta stay as they were', () => {
    const live = new Database(livePath, { readonly: true })
    try {
      expect((live.query('SELECT COUNT(*) c FROM universe').get() as any).c).toBe(1)
      expect(live.query("SELECT value FROM meta WHERE key='universe_shared_stamp'").get()).toBeNull()
    } finally { live.close() }
  })

  test('a corrupt or locked source never throws and leaves the current universe alone', () => {
    const bad = join(dir, 'bad.sqlite')
    Bun.write(bad, 'not a database')
    const before = universeRows().length
    const r = shareUniverseFromLive(true, bad)
    expect(r.synced).toBe(false)
    expect(universeRows().length).toBe(before)
  })
})

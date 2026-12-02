import { afterEach, test, expect } from 'bun:test'
import { FeedManager } from '../src/feed'
import type { ClosedBar } from '../src/trail'
import type { FeedHealth } from '../src/feed_guard'

const STEP = 1_000
const BASE = 1_700_000_000_000

interface Harness {
  manager: FeedManager
  server: ReturnType<typeof Bun.serve>
  bars: Map<string, ClosedBar[]>
  bars1m: Map<string, ClosedBar[]>
  requests: URLSearchParams[]
  sockets: { close: () => void }[]
  clock: { t: number }
  got: { symbol: string; bars: ClosedBar[] }[]
  health: { symbol: string; health: FeedHealth }[]
  gaps: { symbol: string; low: number; high: number; lastClose: number }[]
  errors: string[]
  push(symbol: string, bar: ClosedBar): void
  add(symbol: string, bars: ClosedBar[]): void
  add1m(symbol: string, bars: ClosedBar[]): void
  url: string
  stop(): void
}

const cleanups: (() => void)[] = []
afterEach(() => { while (cleanups.length) cleanups.pop()!() })

async function waitFor(fn: () => boolean, ms = 3_000) {
  const until = Date.now() + ms
  while (Date.now() < until) { if (fn()) return; await new Promise((r) => setTimeout(r, 5)) }
  if (!fn()) throw new Error('waitFor timed out')
}

const px = (t: number, price = 100): ClosedBar => ({ t, o: price, h: price + 0.5, l: price - 0.5, c: price })

function harness(symbol = 'AAAUSDT', feedOpts: Partial<import('../src/feed').FeedOpts> = {}): Harness {
  const bars = new Map<string, ClosedBar[]>()
  const bars1m = new Map<string, ClosedBar[]>()
  const requests: URLSearchParams[] = []
  const sockets: { close: () => void }[] = []
  const clock = { t: BASE }
  const got: Harness['got'] = []
  const health: Harness['health'] = []
  const gaps: Harness['gaps'] = []
  const errors: string[] = []

  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      const u = new URL(req.url)
      if (u.pathname.includes('@kline_1s')) {
        if (srv.upgrade(req)) return
        return new Response('upgrade failed', { status: 400 })
      }
      if (u.pathname === '/api/v3/klines') {
        requests.push(u.searchParams)
        const sym = u.searchParams.get('symbol') ?? ''
        const start = Number(u.searchParams.get('startTime') ?? 0)
        const end = Number(u.searchParams.get('endTime') ?? Date.now())
        const source = u.searchParams.get('interval') === '1m' ? bars1m : bars
        const rows = (source.get(sym) ?? []).filter((b) => b.t >= start && b.t <= end).slice(0, Number(u.searchParams.get('limit') ?? 1000))
        return Response.json(rows.map((b) => [b.t, String(b.o), String(b.h), String(b.l), String(b.c), '1', b.t + STEP - 1]))
      }
      return new Response('nf', { status: 404 })
    },
    websocket: {
      open(ws) { sockets.push(ws) },
      close(ws) { const i = sockets.indexOf(ws); if (i >= 0) sockets.splice(i, 1) },
      message() { /* client never sends */ },
    },
  })

  const manager = new FeedManager({
    onBars: (s, b) => got.push({ symbol: s, bars: b }),
    onHealth: (s, h) => health.push({ symbol: s, health: h }),
    onGap: (s, g) => gaps.push({ symbol: s, ...g }),
    onError: (s, m) => errors.push(`${s}: ${m}`),
  }, {
    wsBase: `ws://localhost:${server.port}/ws`,
    restBase: `http://localhost:${server.port}`,
    now: () => clock.t,
    backoff: { baseMs: 10, capMs: 20, jitter: 0 },
    watchdogMs: 20,
    ...feedOpts,
  })

  const h: Harness = {
    manager,
    server,
    bars,
    bars1m,
    requests,
    sockets,
    clock,
    got,
    health,
    gaps,
    errors,
    url: `http://localhost:${server.port}`,
    push(sym, bar) {
      for (const ws of sockets) (ws as any).send(JSON.stringify({ e: 'kline', k: { t: bar.t, o: String(bar.o), h: String(bar.h), l: String(bar.l), c: String(bar.c), x: true } }))
    },
    add(sym, list) {
      const all = bars.get(sym) ?? []
      bars.set(sym, [...all, ...list].sort((a, b) => a.t - b.t))
    },
    add1m(sym, list) {
      const all = bars1m.get(sym) ?? []
      bars1m.set(sym, [...all, ...list].sort((a, b) => a.t - b.t))
    },
    stop() { manager.closeAll(); server.stop(true) },
  }
  cleanups.push(() => h.stop())
  return h
}

const allBars = (got: Harness['got']) => got.flatMap((g) => g.bars)

test('acquire seeds the pre-entry window, then applies live closed bars once', async () => {
  const h = harness()
  const seed = Array.from({ length: 61 }, (_, i) => px(BASE - (61 - i) * STEP))
  h.add('AAAUSDT', seed)
  h.manager.acquire('AAAUSDT')
  await waitFor(() => h.sockets.length === 1)
  await waitFor(() => h.manager.health('AAAUSDT') === 'healthy')
  expect(allBars(h.got).map((b) => b.t)).toEqual(seed.map((b) => b.t))

  h.push('AAAUSDT', px(BASE))
  await waitFor(() => allBars(h.got).length === 62)
  expect(allBars(h.got).at(-1)!.t).toBe(BASE)

  // the same second and an older one must not be applied twice
  h.push('AAAUSDT', px(BASE))
  h.push('AAAUSDT', px(BASE - STEP))
  await new Promise((r) => setTimeout(r, 50))
  expect(allBars(h.got).length).toBe(62)
  h.manager.release('AAAUSDT')
})

test('a large gap is filled from REST, in order and without duplicates', async () => {
  const h = harness('AAAUSDT', { carryMs: 3_000 })
  h.add('AAAUSDT', [px(BASE - STEP)])
  h.manager.acquire('AAAUSDT')
  await waitFor(() => h.manager.health('AAAUSDT') === 'healthy')

  const missed = [1, 2, 3, 4, 5].map((i) => px(BASE + i * STEP))
  h.add('AAAUSDT', [px(BASE), ...missed])
  h.clock.t = BASE + 5 * STEP
  h.push('AAAUSDT', missed.at(-1)!) // 4s ahead of the last accepted second

  await waitFor(() => allBars(h.got).length === 7)
  expect(allBars(h.got).map((b) => b.t)).toEqual([BASE - STEP, BASE, ...missed.map((b) => b.t)])
  expect(h.manager.health('AAAUSDT')).toBe('healthy')
  expect(h.requests.some((q) => Number(q.get('startTime')) === BASE)).toBe(true)
  h.manager.release('AAAUSDT')
})

test('reconnect replays the seconds missed while the socket was down', async () => {
  const h = harness()
  h.add('AAAUSDT', [px(BASE)])
  h.manager.acquire('AAAUSDT')
  await waitFor(() => h.manager.health('AAAUSDT') === 'healthy')

  const missed = [1, 2, 3].map((i) => px(BASE + i * STEP))
  h.add('AAAUSDT', missed)
  h.clock.t = BASE + 3 * STEP
  h.sockets[0]!.close()
  await waitFor(() => h.sockets.length === 0)
  await waitFor(() => h.sockets.length === 1, 3_000)
  await waitFor(() => allBars(h.got).length === 4)
  expect(allBars(h.got).map((b) => b.t)).toEqual([BASE, ...missed.map((b) => b.t)])
  expect(h.errors).toEqual([])
  h.manager.release('AAAUSDT')
})

test('ensureHealthy waits for the socket + seed window and reports false for an unknown symbol', async () => {
  const h = harness()
  h.add('AAAUSDT', [px(BASE - STEP)])
  h.manager.acquire('AAAUSDT')
  expect(await h.manager.ensureHealthy('AAAUSDT', 2_000)).toBe(true)
  expect(h.manager.health('AAAUSDT')).toBe('healthy')
  expect(await h.manager.ensureHealthy('NOPEUSDT', 50)).toBe(false)
  h.manager.release('AAAUSDT')
})

test('a resume older than the 1s window is covered by a 1m gap check, then the last hour', async () => {
  const h = harness()
  const boundary = BASE - 3_600_000
  const old = BASE - 2 * 3_600_000
  h.add1m('AAAUSDT', [px(old + 60_000)])
  h.add('AAAUSDT', Array.from({ length: 61 }, (_, i) => px(BASE - (61 - i) * STEP)))
  h.manager.acquire('AAAUSDT', old)
  await waitFor(() => h.gaps.length === 1)
  expect(h.gaps[0]!.symbol).toBe('AAAUSDT')
  expect(h.gaps[0]!.low).toBe(99.5)
  await waitFor(() => h.manager.health('AAAUSDT') === 'healthy')
  // The 1m check covers the old gap; the 1s replay then covers the last hour (boundary onward),
  // not the whole two hours and not just the final 61 seconds.
  expect(allBars(h.got).every((b) => b.t >= boundary)).toBe(true)
  expect(h.requests.some((r) => r.get('interval') === '1m')).toBe(true)
  const ones = h.requests.filter((r) => r.get('interval') === '1s')
  expect(Number(ones[0]!.get('startTime'))).toBeGreaterThanOrEqual(boundary)
  h.manager.release('AAAUSDT')
})

test('a reconnect after a 3h outage checks the old gap with 1m and replays the last hour in 1s', async () => {
  const h = harness()
  h.add('AAAUSDT', [px(BASE)])
  h.manager.acquire('AAAUSDT')
  await waitFor(() => h.manager.health('AAAUSDT') === 'healthy')

  const now = BASE + 3 * 3_600_000
  const boundary = now - 3_600_000
  h.clock.t = now
  const oneMin: ClosedBar[] = []
  for (let t = BASE + 60_000; t < boundary; t += 60_000) oneMin.push({ t, o: 100, h: 100.5, l: 99.5, c: 100 })
  h.add1m('AAAUSDT', oneMin)
  const lastHour: ClosedBar[] = []
  for (let t = boundary; t < now; t += 1_000) lastHour.push(px(t))
  h.add('AAAUSDT', lastHour)

  h.sockets[0]!.close()
  await waitFor(() => h.sockets.length === 0)
  await waitFor(() => h.sockets.length === 1, 5_000)
  await waitFor(() => h.manager.health('AAAUSDT') === 'healthy', 5_000)

  expect(h.gaps.length).toBe(1) // the 1m blind-breach check ran over the old gap
  // Only look at the replay after the outage: the first acquire also made a 1s seed request.
  const ones = h.requests.filter((r) => r.get('interval') === '1s' && Number(r.get('startTime')) >= boundary)
  expect(ones.length).toBeGreaterThan(0)
  // The 1s replay must start at the 1h boundary, not at the stale 3h-old seed; otherwise the
  // 59 minutes between the 1m check and the seed are never checked.
  expect(Number(ones[0]!.get('startTime'))).toBeGreaterThanOrEqual(boundary)
  expect(allBars(h.got).filter((b) => b.t >= boundary).length).toBeGreaterThanOrEqual(3_599)
  h.manager.release('AAAUSDT')
})

test('ref counting: two acquires share one socket, the last release closes it', async () => {
  const h = harness()
  h.add('AAAUSDT', [px(BASE)])
  h.manager.acquire('AAAUSDT')
  h.manager.acquire('AAAUSDT')
  await waitFor(() => h.sockets.length === 1)
  expect(h.manager.symbols()).toEqual(['AAAUSDT'])

  h.manager.release('AAAUSDT')
  await new Promise((r) => setTimeout(r, 50))
  expect(h.sockets.length).toBe(1)

  h.manager.release('AAAUSDT')
  await waitFor(() => h.sockets.length === 0)
  expect(h.manager.health('AAAUSDT')).toBe('down')
  expect(h.manager.symbols()).toEqual([])
})

test('health transitions are reported to the hook', async () => {
  const h = harness()
  h.add('AAAUSDT', [px(BASE)])
  h.manager.acquire('AAAUSDT')
  await waitFor(() => h.health.some((x) => x.health === 'healthy'))
  h.sockets[0]!.close()
  await waitFor(() => h.health.some((x) => x.health === 'down'))
  h.manager.release('AAAUSDT')
})

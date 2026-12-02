import { test, expect, beforeAll, beforeEach } from 'bun:test'
process.env.DB_PATH = ':memory:'
process.env.MODE = 'test'
process.env.NO_WORKER = '1'
process.env.ACCESS_TOKEN = 'test-token'

// The service is transport-agnostic: a fake FeedLike gives it prices/health and records subscriptions.
class FakeFeed {
  prices = new Map<string, number>()
  healths = new Map<string, any>()
  acquired = new Set<string>()
  released: string[] = []
  closed = false
  acquire(s: string) { this.acquired.add(s) }
  release(s: string) { this.acquired.delete(s); this.released.push(s) }
  health(s: string) { return this.healths.get(s) ?? (this.acquired.has(s) ? 'healthy' : 'down') }
  price(s: string) { return this.prices.get(s) ?? null }
  closes(_s: string, _n?: number) { return [] }
  async ensureHealthy(s: string) { return this.health(s) === 'healthy' }
  symbols() { return [...this.acquired].sort() }
  closeAll() { this.closed = true; this.acquired.clear() }
}

let m: any
beforeAll(async () => {
  m = {
    bots: await import('../src/bots'), svc: await import('../src/trail_service'),
    trail: await import('../src/trail'), time: await import('../src/time'), db: (await import('../src/db')).db,
  }
})
beforeEach(() => { m.db.query('DELETE FROM bots').run() })

function dynamicBot(price = 100, atr = 1) {
  const b = m.bots.createBot({ name: 'dyn', capital: 1000, trailMode: 'dynamic' })
  const { st, last } = m.bots.loadState(b.id)
  st.position = {
    symbol: 'BTCUSDT', strategy: 'A', entryTs: m.time.barOpen(Date.now()), entryFill: price, qty: 1,
    notional: price, initialStop: price - 2 * atr, stop: price - 2 * atr, hardStop: price - 2 * atr,
    restingStop: price - 2 * atr, highestClose: price, highestHigh: price, ratcheted: false, barsHeld: 1,
    riskUsdt: 2 * atr, maxUnrealizedR: 0, slip: 0.001, atrAtEntry: atr,
    trail: m.trail.newTrail(price, atr),
  }
  m.bots.saveState(b.id, st, last)
  return b
}

test('trail service: a new high raises S, persists it and arms the resting stop', () => {
  const bot = dynamicBot()
  const feed = new FakeFeed(); feed.acquire('BTCUSDT'); feed.prices.set('BTCUSDT', 101.5)
  const runs: string[] = []
  const svc = new m.svc.TrailService(feed, async (id: string) => { runs.push(id) })

  svc.onBars('BTCUSDT', [{ t: 1_000, o: 100.5, h: 102, l: 100.4, c: 101.5 }])

  const { st } = m.bots.loadState(bot.id)
  expect(st.position.stop).toBeCloseTo(99.5, 10)   // 101.5 - 2 ATR band
  expect(st.position.restingStop).toBeCloseTo(99.5, 10)
  expect(st.position.trail.s).toBeCloseTo(99.5, 10)
  expect(st.position.trail.peak).toBe(101.5)
  expect(st.position.ratcheted).toBe(true)
  expect(st.exitNow).toBeUndefined()
  expect(runs).toEqual([])
})

test('trail service: a closed bar through S writes the exit intent and calls the executor once', () => {
  const bot = dynamicBot()
  const feed = new FakeFeed(); feed.acquire('BTCUSDT'); feed.prices.set('BTCUSDT', 99.4)
  const runs: string[] = []
  const waits: (number | undefined)[] = []
  const svc = new m.svc.TrailService(feed, async (id: string, _now?: number, waitMs?: number) => { runs.push(id); waits.push(waitMs) })

  svc.onBars('BTCUSDT', [{ t: 1_000, o: 98.5, h: 99.6, l: 97.8, c: 99.4 }])

  const { st } = m.bots.loadState(bot.id)
  expect(st.exitNow?.reason).toBe('HARD_STOP')
  expect(st.position.stop).toBeCloseTo(98, 10) // the exit does not move the stop
  expect(runs).toEqual([bot.id])
  expect(waits).toEqual([5_000]) // wait for an in-flight order instead of deferring to the 15s tick
  // a second batch must not produce a second exit intent
  svc.onBars('BTCUSDT', [{ t: 2_000, o: 99.4, h: 99.5, l: 99.0, c: 99.1 }])
  expect(runs.length).toBe(1)
})

test('trail service: a live price through S exits before any stale gap bar is replayed', () => {
  const bot = dynamicBot()
  const feed = new FakeFeed(); feed.acquire('BTCUSDT'); feed.prices.set('BTCUSDT', 97)
  const runs: string[] = []
  const svc = new m.svc.TrailService(feed, async (id: string) => { runs.push(id) })

  // The buffered bar would itself prove the breach; the live price must win and S must not be advanced.
  svc.onBars('BTCUSDT', [{ t: 1_000, o: 100, h: 101, l: 99, c: 100.5 }])

  const { st } = m.bots.loadState(bot.id)
  expect(st.exitNow?.reason).toBe('HARD_STOP')
  expect(st.position.trail.peak).toBe(100) // no replay
  expect(runs).toEqual([bot.id])
})

test('trail service: health recovery re-checks the live price', () => {
  const bot = dynamicBot()
  const feed = new FakeFeed(); feed.acquire('BTCUSDT'); feed.prices.set('BTCUSDT', 97.9)
  const runs: string[] = []
  const svc = new m.svc.TrailService(feed, async (id: string) => { runs.push(id) })

  svc.onHealth('BTCUSDT', 'stale') // no action while still unhealthy
  expect(m.bots.loadState(bot.id).st.exitNow).toBeUndefined()
  svc.onHealth('BTCUSDT', 'healthy')
  expect(m.bots.loadState(bot.id).st.exitNow?.reason).toBe('HARD_STOP')
  expect(runs).toEqual([bot.id])
})

test('trail service: a restart gap whose 1m low pierced S exits at the live price', () => {
  const bot = dynamicBot()
  const feed = new FakeFeed(); feed.acquire('BTCUSDT'); feed.prices.set('BTCUSDT', 99.6)
  const runs: string[] = []
  const svc = new m.svc.TrailService(feed, async (id: string) => { runs.push(id) })

  svc.onGap('BTCUSDT', { from: 1_000, to: 2_000, low: 99.7, high: 101, lastClose: 100 })
  expect(m.bots.loadState(bot.id).st.exitNow).toBeUndefined()
  svc.onGap('BTCUSDT', { from: 1_000, to: 2_000, low: 97.9, high: 101, lastClose: 100 })
  expect(m.bots.loadState(bot.id).st.exitNow?.reason).toBe('HARD_STOP')
  expect(runs).toEqual([bot.id])
})

test('trail service: sync acquires held/pending dynamic symbols and releases them when done', () => {
  const bot = dynamicBot()
  const feed = new FakeFeed()
  const svc = new m.svc.TrailService(feed, async () => {})
  svc.sync()
  expect([...feed.acquired]).toEqual(['BTCUSDT'])

  const { st, last } = m.bots.loadState(bot.id)
  st.position = null
  m.bots.saveState(bot.id, st, last)
  svc.sync()
  expect([...feed.acquired]).toEqual([])
  expect(feed.released).toEqual(['BTCUSDT'])
})

import { test, expect } from 'bun:test'
import { PriceFeed } from '../src/feed'

// Minimal stand-in for the browser/Bun WebSocket: the feed only uses the constructor and the four handlers.
class FakeWS {
  static last: FakeWS | null = null
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null
  constructor(public url: string) { FakeWS.last = this }
  close() { this.onclose?.() }
  open() { this.onopen?.() }
  send(data: string) { this.onmessage?.({ data }) }
}

test('feed: one combined 1s stream, parsed frames, stale ticks ignored', () => {
  const real = (globalThis as any).WebSocket
  ;(globalThis as any).WebSocket = FakeWS
  let now = 1_000_000
  const feed = new PriceFeed('wss://stream.test', 1_000, () => now)
  try {
    feed.sync(['ETHUSDT', 'BTCUSDT'])
    expect(FakeWS.last!.url).toBe('wss://stream.test/stream?streams=btcusdt@kline_1s/ethusdt@kline_1s')
    FakeWS.last!.open()
    expect(feed.health()).toBe('healthy')

    FakeWS.last!.send(JSON.stringify({ stream: 'btcusdt@kline_1s', data: { k: { s: 'BTCUSDT', c: '100.5', h: '101', l: '99', x: false } } }))
    expect(feed.price('BTCUSDT')).toBe(100.5)
    expect(feed.tick('BTCUSDT')).toMatchObject({ price: 100.5, high: 101, low: 99 })

    now += 1_500
    expect(feed.price('BTCUSDT')).toBeNull() // older than staleMs: the REST monitor takes over
    expect(feed.health()).toBe('stale')

    feed.sync([])
    expect(feed.symbols()).toEqual([])
  } finally {
    feed.close()
    ;(globalThis as any).WebSocket = real
  }
})

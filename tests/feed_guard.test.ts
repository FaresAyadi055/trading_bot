import { test, expect } from 'bun:test'
import { ConnectionGuard, KlineGuard, type KlineMsg } from '../src/feed_guard'
import type { ClosedBar } from '../src/trail'

const BASE = 1_700_000_000_000
const msg = (t: number, over: Partial<KlineMsg> = {}): KlineMsg =>
  ({ t, o: 100, h: 101, l: 99, c: 100, closed: true, ...over })
const bar = (t: number, c = 100): ClosedBar => ({ t, o: c, h: c + 0.5, l: c - 0.5, c })

test('first closed bar is accepted and makes the feed healthy', () => {
  const g = new KlineGuard()
  expect(g.health(BASE)).toBe('down')
  g.markOpen()
  const r = g.process(msg(BASE), BASE)
  expect(r).toEqual({ event: 'accepted', accepted: [{ t: BASE, o: 100, h: 101, l: 99, c: 100 }] })
  expect(g.lastOpen).toBe(BASE)
  expect(g.lastClosedAt).toBe(BASE)
  expect(g.health(BASE)).toBe('healthy')
})

test('partial messages refresh lastSeenAt but never count as a closed bar', () => {
  const g = new KlineGuard()
  g.markOpen()
  const r = g.process(msg(BASE, { closed: false }), BASE + 500)
  expect(r).toEqual({ event: 'partial', accepted: [] })
  expect(g.lastSeenAt).toBe(BASE + 500)
  expect(g.lastOpen).toBeNull()
  expect(g.health(BASE + 500)).toBe('down') // no closed bar yet
})

test('duplicate and out-of-order bars are ignored', () => {
  const g = new KlineGuard()
  g.markOpen()
  g.process(msg(BASE), BASE)
  expect(g.process(msg(BASE, { c: 100.5 }), BASE + 1000)).toEqual({ event: 'duplicate', accepted: [] })
  expect(g.process(msg(BASE - 1000), BASE + 2000)).toEqual({ event: 'duplicate', accepted: [] })
  expect(g.dupes).toBe(2)
  expect(g.lastOpen).toBe(BASE)
})

test('a 1-2 second hole is tolerated and applied', () => {
  const g = new KlineGuard()
  g.markOpen()
  g.process(msg(BASE), BASE)
  const r = g.process(msg(BASE + 2000), BASE + 2000)
  expect(r.event).toBe('accepted')
  expect(g.gaps).toBe(1)
  expect(g.lastGapMs).toBe(1000)
  expect(g.lastOpen).toBe(BASE + 2000)
})

test('a large gap is refused and asks for the missing range', () => {
  const g = new KlineGuard()
  g.markOpen()
  g.process(msg(BASE), BASE)
  const r = g.process(msg(BASE + 5000), BASE + 5000)
  expect(r).toEqual({ event: 'gap', accepted: [], missingFrom: BASE + 1000, missingTo: BASE + 5000 })
  expect(g.health(BASE + 5000)).toBe('gap')
})

test('resync replays the contiguous suffix and clears the gap', () => {
  const g = new KlineGuard()
  g.markOpen()
  g.process(msg(BASE), BASE)
  g.process(msg(BASE + 5000), BASE + 5000)
  const bars = [BASE + 1000, BASE + 2000, BASE + 3000, BASE + 4000, BASE + 5000].map((t) => bar(t))
  const accepted = g.resync(bars, BASE + 6000)
  expect(accepted.map((b) => b.t)).toEqual(bars.map((b) => b.t))
  expect(g.lastOpen).toBe(BASE + 5000)
  expect(g.missingFrom).toBeNull()
  expect(g.health(BASE + 6000)).toBe('healthy')
})

test('resync sorts, de-duplicates, and ignores bars already applied', () => {
  const g = new KlineGuard()
  g.markOpen()
  g.process(msg(BASE), BASE)
  const accepted = g.resync([bar(BASE + 3000), bar(BASE + 1000), bar(BASE + 2000), bar(BASE + 1000), bar(BASE)], BASE + 4000)
  expect(accepted.map((b) => b.t)).toEqual([BASE + 1000, BASE + 2000, BASE + 3000])
  expect(g.lastOpen).toBe(BASE + 3000)
})

test('resync stops at a hole instead of skipping it', () => {
  const g = new KlineGuard()
  g.markOpen()
  g.process(msg(BASE), BASE)
  g.process(msg(BASE + 5000), BASE + 5000)
  const accepted = g.resync([bar(BASE + 2000), bar(BASE + 3000)], BASE + 6000)
  expect(accepted).toEqual([])
  expect(g.missingFrom).toBe(BASE + 1000)
  expect(g.health(BASE + 6000)).toBe('gap')
})

test('stale exactly at the boundary, unhealthy one millisecond later', () => {
  const g = new KlineGuard()
  g.markOpen()
  g.process(msg(BASE), BASE)
  expect(g.health(BASE + 3000)).toBe('healthy')
  expect(g.health(BASE + 3001)).toBe('stale')
})

test('too many malformed messages take the feed down; one valid bar restores it', () => {
  const g = new KlineGuard()
  g.markOpen()
  g.process(msg(BASE), BASE)
  const bad = { t: NaN, o: 100, h: 101, l: 99, c: 100, closed: true }
  for (let i = 0; i < 6; i++) expect(g.process(bad, BASE + i).event).toBe('malformed')
  expect(g.health(BASE + 10)).toBe('down')
  g.process(msg(BASE + 1000), BASE + 1000)
  expect(g.health(BASE + 1000)).toBe('healthy')
  expect(g.malformed).toBe(6)
})

test('malformed includes impossible OHLC shapes', () => {
  const g = new KlineGuard()
  g.markOpen()
  expect(g.process(msg(BASE, { h: 90, l: 95 }), BASE).event).toBe('malformed')
  expect(g.process(msg(BASE, { c: 0 }), BASE).event).toBe('malformed')
  expect(g.malformed).toBe(2)
})

test('markDown forces down until the socket is open again', () => {
  const g = new KlineGuard()
  g.markOpen()
  g.process(msg(BASE), BASE)
  g.markDown()
  expect(g.health(BASE)).toBe('down')
  g.markOpen()
  expect(g.health(BASE)).toBe('healthy')
})

test('backoff doubles from 500ms to the 30s cap and resets on open', () => {
  const c = new ConnectionGuard(() => 0.5)
  expect(Array.from({ length: 8 }, () => c.nextDelay())).toEqual([500, 1000, 2000, 4000, 8000, 16000, 30000, 30000])
  expect(c.attempts).toBe(8)
  c.open()
  expect(c.attempts).toBe(0)
  expect(c.nextDelay()).toBe(500)
})

test('backoff jitter stays inside +/-20%', () => {
  expect(new ConnectionGuard(() => 0).nextDelay()).toBe(400)
  expect(new ConnectionGuard(() => 1).nextDelay()).toBe(600)
})

test('connection state machine', () => {
  const c = new ConnectionGuard(() => 0.5)
  expect(c.state).toBe('down')
  c.connecting()
  expect(c.state).toBe('connecting')
  c.open()
  expect(c.state).toBe('open')
  c.down()
  expect(c.state).toBe('down')
})

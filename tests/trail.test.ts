import { test, expect } from 'bun:test'
import { applyFloor, cloneTrail, intensity, newTrail, onClosedBar, trailScale, type ClosedBar } from '../src/trail'
import { P } from '../src/params'

const W = P.trail.windowTicks
const flatSeed = (px = 100) => Array(W + 1).fill(px) as number[]
const bar = (t: number, o: number, c: number, over: Partial<ClosedBar> = {}): ClosedBar =>
  ({ t, o, h: Math.max(o, c), l: Math.min(o, c), c, ...over })

test('newTrail: initial stop is 2 ATR below the fill, peak/prevClose at the fill', () => {
  const st = newTrail(100, 2)
  expect(st.b0).toBeCloseTo(4, 12)
  expect(st.s).toBeCloseTo(96, 12)
  expect(st.peak).toBe(100)
  expect(st.prevClose).toBe(100)
  expect(st.closes).toEqual([])
  expect(st.lastBarTs).toBeNull()
})

test('newTrail: seeds at most W+1 closes, oldest first, dropping unusable prices', () => {
  const seed = [0, -1, NaN, Infinity, ...Array.from({ length: 80 }, (_, i) => 90 + i)]
  const st = newTrail(100, 2, seed)
  expect(st.closes.length).toBe(W + 1)
  expect(st.closes[st.closes.length - 1]).toBe(169)
  expect(st.closes.every((c) => Number.isFinite(c) && c > 0)).toBe(true)
})

test('newTrail: rejects a non-positive fill or ATR', () => {
  expect(() => newTrail(0, 2)).toThrow()
  expect(() => newTrail(-1, 2)).toThrow()
  expect(() => newTrail(100, 0)).toThrow()
  expect(() => newTrail(100, NaN)).toThrow()
  expect(() => newTrail(Infinity, 2)).toThrow()
  expect(() => newTrail(100, Infinity)).toThrow()
})

test('stop uses the level set on the previous bar, and a gap fills at the open', () => {
  const st = newTrail(100, 2)
  expect(onClosedBar(st, bar(1_000, 100, 99, { l: 95.9 }))).toEqual({ kind: 'exit', level: 96, why: 'stop' })

  const gap = newTrail(100, 2)
  expect(onClosedBar(gap, bar(1_000, 94, 94, { l: 93.9, h: 94.1 }))).toEqual({ kind: 'exit', level: 94, why: 'stop' })

  // a bar that only tightens the stop leaves it for the NEXT bar's low to hit
  const ratchet = newTrail(100, 2, flatSeed())
  expect(onClosedBar(ratchet, bar(1_000, 100, 99, { l: 98.5 }))).toEqual({ kind: 'hold' })
  const tightened = 96 + P.trail.kDown * 1 * (1 + P.trail.gDown * 2) // 1 below entry, I_down capped
  expect(ratchet.s).toBeCloseTo(tightened, 10)
  expect(onClosedBar(ratchet, bar(2_000, 99, 97.6, { l: 97.4 }))).toEqual({ kind: 'exit', level: tightened, why: 'stop' })
})

test('new close high: the lag cap makes a clean uptrend a 2 ATR chandelier', () => {
  const st = newTrail(100, 2, flatSeed())
  expect(onClosedBar(st, bar(1_000, 100, 105))).toEqual({ kind: 'hold' })
  expect(st.peak).toBe(105)
  // step 3 alone would raise S by a small ratio*gain; step 5 sets it to close - B0
  expect(st.s).toBeCloseTo(101, 10)
  expect(st.s).toBeCloseTo(105 - 2 * 2, 10)
})

test('down-tick tightening only applies below entry, and is monotonic', () => {
  const st = newTrail(100, 2)
  expect(onClosedBar(st, bar(1_000, 100, 101))).toEqual({ kind: 'hold' })
  expect(st.s).toBeCloseTo(97, 10) // chandelier on the new high

  // lower close but still above entry: no tightening
  expect(onClosedBar(st, bar(2_000, 101, 100.2))).toEqual({ kind: 'hold' })
  expect(st.s).toBeCloseTo(97, 10)

  // below entry now: S rises by kDown * drawdown * (1 + gDown * min(I_down, cap))
  expect(onClosedBar(st, bar(3_000, 100.2, 99, { l: 98.9 }))).toEqual({ kind: 'hold' })
  const tight = P.trail.kDown * 1 * (1 + P.trail.gDown * 2) // 1 below entry, I_down capped at 2
  expect(st.s).toBeCloseTo(96 + tight, 10)
  expect(st.s).toBeGreaterThan(97)
})

test('intensity: normalises squared one-sided returns by the ATR-implied per-tick variance', () => {
  const st = newTrail(100, 2)
  st.closes = [100, 101]
  const scale = trailScale(st)
  expect(scale).toBeCloseTo((0.02 ** 2) / 3600, 15)
  expect(intensity(st, 'up')).toBeCloseTo(Math.log(1.01) ** 2 / scale, 8)
  expect(intensity(st, 'down')).toBe(0)

  const flat = newTrail(100, 2, flatSeed())
  expect(intensity(flat, 'up')).toBe(0)
  expect(intensity(flat, 'down')).toBe(0)

  const one = newTrail(100, 2)
  one.closes = [100]
  expect(intensity(one, 'up')).toBe(0)
})

test('lag exit: tightening can lift S to the close, which exits at the close', () => {
  const st = newTrail(100, 2, flatSeed())
  const a = onClosedBar(st, bar(1_000, 97.5, 97, { l: 97, h: 97.5 }))
  // S is lifted above entry by the capped tightening, the lag cap cannot lower it, so exit at c
  expect(a).toEqual({ kind: 'exit', level: 97, why: 'lag' })
  expect(st.s).toBeGreaterThan(100)
})

test('a flat window at entry never moves the stop', () => {
  const st = newTrail(100, 2, flatSeed())
  for (let i = 0; i < 500; i++) {
    expect(onClosedBar(st, bar(i * 1_000, 100, 100))).toEqual({ kind: 'hold' })
  }
  expect(st.s).toBeCloseTo(96, 12)
  expect(st.peak).toBe(100)
})

test('a sharp drop is caught immediately; a slow bleed is tightened into at a better price', () => {
  const run = (barFor: (i: number, prev: number) => ClosedBar, n: number) => {
    const st = newTrail(100, 2, flatSeed())
    let prev = 100
    for (let i = 0; i < n; i++) {
      const b = barFor(i, prev)
      const a = onClosedBar(st, b)
      if (a.kind === 'exit') return { i, level: a.level, why: a.why }
      prev = b.c
    }
    return null
  }

  const sharp = run((i, prev) => (i === 0 ? bar(0, prev, 97, { h: prev, l: 97 }) : bar(i * 1_000, prev, 97)), 10)
  // 0.01% per bar: slow enough that I_down stays near zero
  const slow = run((i, prev) => bar(i * 1_000, prev, prev - 0.01), 1_000)

  expect(sharp).not.toBeNull()
  expect(slow).not.toBeNull()
  expect(sharp!.i).toBe(0)
  expect(slow!.i).toBeGreaterThan(200)
  expect(slow!.level).toBeGreaterThan(sharp!.level)
  // With kDown = 0.65 the ratchet reaches the close before the next low can pierce it.
  expect(slow!.why).toBe('lag')
})

test('duplicate or out-of-order bars are ignored', () => {
  const st = newTrail(100, 2)
  onClosedBar(st, bar(1_000, 100, 101))
  const before = cloneTrail(st)
  expect(onClosedBar(st, bar(1_000, 101, 101))).toEqual({ kind: 'hold' })
  expect(onClosedBar(st, bar(500, 101, 101))).toEqual({ kind: 'hold' })
  expect(st).toEqual(before)
})

test('applyFloor raises the stop and never lowers it', () => {
  const st = newTrail(100, 2)
  expect(applyFloor(st, 99)).toBe(99)
  expect(applyFloor(st, 95)).toBe(99)
  expect(applyFloor(st, NaN)).toBe(99)
})

test('random walk: S is monotonic, never below entry - B0, and always below the close while holding', () => {
  // deterministic LCG so the test is reproducible
  let x = 123456789
  const rand = () => { x = (1664525 * x + 1013904223) % 4294967296; return x / 4294967296 }
  const st = newTrail(100, 2, flatSeed())
  const s0 = st.s
  let prevS = st.s
  let prevPeak = st.peak
  let c = 100
  let held = 0
  for (let i = 0; i < 5_000; i++) {
    const n = (rand() - 0.5) * 2
    c = Math.max(1, c * (1 + 0.0004 * n))
    const b = bar(i * 1_000, c, c, { h: c, l: c })
    const a = onClosedBar(st, b)
    expect(st.s).toBeGreaterThanOrEqual(s0 - 1e-9)
    expect(st.s).toBeGreaterThanOrEqual(prevS - 1e-9)
    expect(st.peak).toBeGreaterThanOrEqual(prevPeak)
    expect(st.peak).toBeGreaterThanOrEqual(100)
    if (a.kind === 'exit') break
    expect(st.s).toBeLessThan(b.c)
    expect(st.s).toBeGreaterThanOrEqual(b.c - st.b0 - 1e-9)
    expect(st.s).toBeGreaterThanOrEqual(96 - 1e-9)
    held++
    prevS = st.s
    prevPeak = st.peak
  }
  expect(held).toBeGreaterThan(10)
})

test('replay is deterministic', () => {
  const seed = flatSeed()
  const bars = Array.from({ length: 800 }, (_, i) => {
    const px = 100 + Math.sin(i / 7) * 1.5 + i * 0.002
    return bar(i * 1_000, 100 + Math.sin((i - 1) / 7) * 1.5 + (i - 1) * 0.002, px)
  })
  const run = () => {
    const st = newTrail(100, 2, seed)
    const actions: string[] = []
    for (const b of bars) {
      const a = onClosedBar(st, b)
      actions.push(a.kind === 'exit' ? `exit:${a.why}:${a.level}` : 'hold')
      if (a.kind === 'exit') break
    }
    return { st, actions }
  }
  const a = run()
  const b = run()
  expect(a.actions).toEqual(b.actions)
  expect(a.st).toEqual(b.st)
})

test('a +7% run then a 6% giveback exits below the peak but above entry', () => {
  const st = newTrail(100, 2, flatSeed())
  let c = 100
  let peak = 100
  let exit: { level: number; why: string } | null = null
  for (let i = 0; i < 2_000; i++) {
    c = i < 1_000 ? 100 + 7 * (i / 1_000) : 107 - 6.5 * ((i - 1_000) / 1_000)
    const b = bar(i * 1_000, i === 0 ? 100 : 100 + 7 * ((i - 1) / 1_000), c)
    const a = onClosedBar(st, b)
    peak = Math.max(peak, st.peak)
    if (a.kind === 'exit') { exit = a; break }
  }
  expect(exit).not.toBeNull()
  expect(peak).toBeGreaterThan(106)
  expect(exit!.level).toBeGreaterThan(100)
  expect(exit!.level).toBeLessThan(peak)
})

test('cloneTrail does not share the closes array', () => {
  const st = newTrail(100, 2, flatSeed())
  const copy = cloneTrail(st)
  copy.closes.push(1)
  expect(st.closes.length).toBe(W + 1)
})

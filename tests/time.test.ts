import { test, expect } from 'bun:test'
import { BARS_PER_DAY, BAR_INTERVAL, BAR_LABEL, BAR_MS, DAY_MS, barIndex, barOpen, isDayEndBar, lastClosedBar } from '../src/time'

const at = (iso: string) => Date.parse(iso)

test('timeframe is 1h and every constant agrees with it', () => {
  expect(BAR_MS).toBe(3_600_000)
  expect(BAR_INTERVAL).toBe('1h')
  expect(BAR_LABEL).toBe('1h')
  expect(BARS_PER_DAY).toBe(24)
  expect(BARS_PER_DAY * BAR_MS).toBe(DAY_MS)
})

test('bar clock: open, last closed bar and absolute index', () => {
  const now = at('2026-11-29T10:30:00Z')
  expect(barOpen(now)).toBe(at('2026-11-29T10:00:00Z'))
  expect(lastClosedBar(now)).toBe(at('2026-11-29T09:00:00Z'))
  expect(lastClosedBar(at('2026-11-29T10:00:00Z'))).toBe(at('2026-11-29T09:00:00Z')) // a bar that just opened is not closed
  expect(barIndex(at('2026-11-29T11:00:00Z')) - barIndex(at('2026-11-29T10:00:00Z'))).toBe(1)
})

test('day-end bar: only the 23:00 UTC bar (closes at 00:00), once per day', () => {
  expect(isDayEndBar(at('2026-11-28T23:00:00Z'))).toBe(true)
  expect(isDayEndBar(at('2026-11-28T20:00:00Z'))).toBe(false) // the old 4h day-end bar
  expect(isDayEndBar(at('2026-11-29T00:00:00Z'))).toBe(false)
  let n = 0
  for (let t = at('2026-11-29T00:00:00Z'); t < at('2026-11-30T00:00:00Z'); t += BAR_MS) if (isDayEndBar(t)) n++
  expect(n).toBe(1)
})

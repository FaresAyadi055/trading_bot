// Replay the dynamic range trailing stop (src/trail.ts) over cached 1s klines.
//
//   bun run scripts/replay_trail.ts [cases.json] [dataDir]
//
// `cases.json` defaults to scripts/replay/trail_cases.json; `dataDir` to $TRAIL_DATA_DIR or
// /tmp/opencode/tickstudy. Each case needs `<sym>-1s.json` (Binance kline arrays) in the data dir.
// This is a development tool, not part of `bun test`: the 1s fixtures are fetched, not committed.
import { P } from '../src/params'
import { newTrail, onClosedBar, type ClosedBar, type TrailState } from '../src/trail'

interface Case { label?: string; sym: string; entry: number; fill: number; atr: number; slip: number }
interface Result { exit: { t: number; level: number; px: number; why: string } | null; last: ClosedBar; st: TrailState; bars: number; peak: number; minS: number; maxS: number; monotone: boolean; bandOk: boolean }

const casesPath = process.argv[2] ?? new URL('./replay/trail_cases.json', import.meta.url).pathname
const dataDir = process.argv[3] ?? process.env.TRAIL_DATA_DIR ?? '/tmp/opencode/tickstudy'

async function loadBars(file: string): Promise<ClosedBar[]> {
  const raw = JSON.parse(await Bun.file(file).text()) as unknown[]
  return raw
    .map((r) => {
      const a = r as (string | number)[]
      return { t: Number(a[0]), o: Number(a[1]), h: Number(a[2]), l: Number(a[3]), c: Number(a[4]) }
    })
    .filter((b) => Number.isFinite(b.t) && b.c > 0)
    .sort((a, b) => a.t - b.t)
}

function replay(c: Case, bars: ClosedBar[]): Result {
  const seed = bars.filter((b) => b.t < c.entry).slice(-P.trail.seedBars).map((b) => b.c)
  const st = newTrail(c.fill, c.atr, seed)
  const start = st.s
  let minS = start
  let maxS = start
  let peak = st.peak
  let exit: Result['exit'] = null
  let applied = 0
  let prevS = st.s
  let monotone = true
  let bandOk = true
  for (const b of bars) {
    if (b.t < c.entry) continue
    const a = onClosedBar(st, b)
    applied++
    if (st.s < prevS - 1e-12) monotone = false
    prevS = st.s
    if (a.kind === 'hold' && st.s >= b.c) bandOk = false
    if (a.kind === 'hold' && st.s < b.c - st.b0 - 1e-9) bandOk = false
    minS = Math.min(minS, st.s)
    maxS = Math.max(maxS, st.s)
    peak = Math.max(peak, st.peak)
    if (a.kind === 'exit') {
      const px = a.why === 'stop' ? a.level * (1 - c.slip * P.stopSlipMult) : a.level * (1 - c.slip)
      exit = { t: b.t, level: a.level, px, why: a.why }
      break
    }
  }
  return { exit, last: bars[bars.length - 1]!, st, bars: applied, peak, minS, maxS, monotone, bandOk }
}

const fee = P.fee
const pnlPct = (c: Case, px: number) => {
  const qty = (1000 * (1 - fee)) / c.fill
  return ((qty * px * (1 - fee) - 1000) / 1000) * 100
}
const sgn = (n: number, d = 2) => `${n >= 0 ? '+' : ''}${n.toFixed(d)}`

const spec = JSON.parse(await Bun.file(casesPath).text()) as { cases: Case[] }
const rows: string[] = []
let sum = 0
let failures = 0

for (const c of spec.cases) {
  const file = `${dataDir}/${c.sym}-1s.json`
  if (!(await Bun.file(file).exists())) {
    console.error(`missing ${file}`)
    failures++
    continue
  }
  const r = replay(c, await loadBars(file))
  const px = r.exit ? r.exit.px : r.last.c
  const p = pnlPct(c, px)
  sum += p
  const label = (c.label ?? c.sym.replace('USDT', '')).padEnd(6)
  const when = r.exit ? `${r.exit.why.toUpperCase()} ${new Date(r.exit.t).toISOString().slice(11, 19)}` : 'MARK'
  const sPct = (v: number) => (v / c.fill - 1) * 100

  // invariants 1-5 from bot/TRAIL_PLAN.md §4.5
  const b0 = P.trail.stopAtr * c.atr
  const bad: string[] = []
  if (r.minS < c.fill - b0 - 1e-9) bad.push('S < entry-B0')
  if (r.peak < c.fill) bad.push('peak < entry')
  if (!r.monotone) bad.push('S not monotonic')
  if (!r.bandOk) bad.push('lag band broken')
  if (bad.length) failures++

  rows.push(
    `${label} ${when.padEnd(13)} ${sgn(p).padStart(7)}% | B0 ${P.trail.stopAtr.toFixed(1)}ATR ` +
    `| S ${sgn(sPct(r.minS))}%..${sgn(sPct(r.maxS))}% | peak ${sgn((r.peak / c.fill - 1) * 100)}% ` +
    `| bars ${r.bars}${bad.length ? ` | FAIL ${bad.join(', ')}` : ''}`,
  )
}

console.log(rows.join('\n'))
console.log(`\nsum ${sgn(sum)}% over ${spec.cases.length - failures}/${spec.cases.length} cases, config ` +
  `W=${P.trail.windowTicks} kUp=${P.trail.kUp} kDown=${P.trail.kDown} gDown=${P.trail.gDown} downCap=${P.trail.downCap} stopAtr=${P.trail.stopAtr}`)
if (failures) process.exitCode = 1

import { readFileSync } from 'fs'
import { buildSeries } from './src/features'
import type { Candle } from './src/types'

const FEE = 0.001, SLIP = 0.002, SLIP_MULT = 5

interface Bar15 { t: number; o: number; h: number; l: number; c: number }

function agg15(rows: any[]): Bar15[] {
  const out: Bar15[] = []
  let cur: Bar15 | null = null
  for (const k of rows) {
    const t = +k[0]
    const bucket = Math.floor(t / 15000) * 15000
    if (!cur || cur.t !== bucket) {
      if (cur) out.push(cur)
      cur = { t: bucket, o: +k[1], h: +k[2], l: +k[3], c: +k[4] }
    } else {
      cur.h = Math.max(cur.h, +k[2]); cur.l = Math.min(cur.l, +k[3]); cur.c = +k[4]
    }
  }
  if (cur) out.push(cur)
  return out
}

interface Case { sym: string; entryT: number; fill: number; qty: number; notional: number; actualTp: number; s1: string }

const cases: Case[] = [
  { sym: 'TRUMPUSDT', entryT: 1796137224000, fill: 0.8687357357357357, qty: 25.677605262903192, notional: 22.307053300000003, actualTp: 2.5, s1: '/tmp/opencode/s1/TRUMPUSDT.json' },
  { sym: 'MARSCOINUSDT', entryT: 1796230823000, fill: 0.04008008008008008, qty: 574.7997966876411, notional: 23.0380218812544, actualTp: 3, s1: '/tmp/opencode/s1/MARSCOINUSDT.json' },
]

function run(c: Case, name: string, tp: number | null, be: boolean, trace = false) {
  const raw1h = JSON.parse(readFileSync(`/tmp/opencode/bt/${c.sym}.json`, 'utf8'))
  const cs: Candle[] = raw1h.map((k: any) => ({ t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }))
  const S = buildSeries(cs)
  const iE = cs.findIndex((x) => x.t === Math.floor(c.entryT / 3600000) * 3600000)
  const atr0 = S.atr14[iE - 1]!
  const bars15 = agg15(JSON.parse(readFileSync(c.s1, 'utf8')))

  const profitFrac = tp == null ? Infinity : (tp / 100) / (1 - FEE)
  const stressFrac = SLIP * SLIP_MULT
  const room = (profitFrac - stressFrac) * c.fill
  const atrHard = 2 * atr0
  const hardDist = Math.min(atrHard, room)
  const initialDist = Math.min(2 * atr0, hardDist)
  const initialStop = c.fill - initialDist
  const hardStop = c.fill - hardDist
  const risk = c.qty * (hardDist + c.fill * stressFrac)
  const tpPrice = tp == null ? null : (c.notional * (1 + tp / 100)) / (c.qty * (1 - FEE) * (1 - SLIP))
  const bePrice = c.notional / (c.qty * (1 - SLIP) * (1 - FEE)) + 0.15 * atr0

  const pos = { stop: initialStop, hard: hardStop, resting: hardStop, highestClose: c.fill, highestHigh: c.fill, maxR: 0, bars: 1, ratcheted: false }
  let pendingExit = false
  let exit: { t: number; px: number; reason: string } | null = null
  const log: string[] = []

  for (let i = iE; i < cs.length && !exit; i++) {
    const hb = cs[i]!
    const hourStart = hb.t
    const hourBars = bars15.filter((b) => b.t >= hourStart && b.t < hourStart + 3600000)
    if (!hourBars.length) break
    if (pendingExit) {
      const b = hourBars[0]!
      exit = { t: b.t, px: b.o * (1 - SLIP), reason: 'TRAIL' }
      break
    }
    for (const b of hourBars) {
      if (b.t + 15000 <= c.entryT) continue
      if (b.l <= pos.resting) {
        const lv = b.o <= pos.resting ? b.o : pos.resting
        exit = { t: b.t, px: lv * (1 - SLIP * SLIP_MULT), reason: pos.ratcheted ? 'STOP' : 'HARD_STOP' }
        break
      }
      if (tpPrice != null && b.h >= tpPrice) {
        const lv = b.o >= tpPrice ? b.o : tpPrice
        exit = { t: b.t, px: lv * (1 - SLIP), reason: 'TAKE_PROFIT' }
        break
      }
      pos.highestHigh = Math.max(pos.highestHigh, b.h)
    }
    if (exit) break

    const atr = S.atr14[i]!
    const pctl = S.atrPctPctl[i]!
    const close = hb.c
    pos.highestClose = Math.max(pos.highestClose, close)
    const rNow = (close - c.fill) / (c.fill - initialStop)
    const rHigh = (pos.highestHigh - c.fill) / (c.fill - initialStop)
    pos.maxR = Math.max(pos.maxR, rHigh)
    const beArmed = be && (tpPrice != null ? pos.highestHigh >= c.fill + 0.5 * (tpPrice - c.fill) : pos.maxR >= 0.5)
    const beFloor = beArmed ? bePrice : null
    const trail = pos.highestClose - 2 * atr
    if (Number.isFinite(trail)) pos.stop = Math.max(pos.stop, trail)
    if (beFloor != null) pos.stop = Math.max(pos.stop, beFloor)
    const resting = Math.max(pos.hard, pos.stop - 0.75 * atr, beFloor ?? -Infinity)
    if (Number.isFinite(resting) && resting > pos.resting) { pos.resting = resting; pos.ratcheted = pos.resting > pos.hard }
    if (trace) log.push(`${new Date(hourStart).toISOString().slice(5, 16)} c${close} atr${atr.toFixed(6)} pctl${pctl.toFixed(2)} stop${pos.stop.toFixed(6)} rest${pos.resting.toFixed(6)} maxR${pos.maxR.toFixed(2)}`)

    if (Number.isFinite(pctl) && pctl > 0.99) {
      if (rNow < 0.5) { exit = { t: hourStart + 3600000 - 1, px: close * (1 - SLIP), reason: 'KILL' }; break }
      const ks = close - 1.5 * atr
      if (Number.isFinite(ks) && ks > pos.stop) { pos.stop = ks; pos.ratcheted = pos.stop > initialStop }
    }
    if (pos.bars >= 48) { exit = { t: hourStart + 3600000 - 1, px: close * (1 - SLIP), reason: 'TIME' }; break }
    if (pos.bars >= 24 && pos.maxR < 1) { exit = { t: hourStart + 3600000 - 1, px: close * (1 - SLIP), reason: 'STAGNATION' }; break }
    if (close < pos.stop) pendingExit = true
    pos.bars++
  }

  const pnl = exit ? c.qty * exit.px * (1 - FEE) - c.notional : 0
  console.log(`\n=== ${c.sym} | ${name} ===`)
  console.log(`  fill ${c.fill.toFixed(8)}  ATR ${atr0.toFixed(8)}  hardDist ${hardDist.toFixed(8)}  risk ${risk.toFixed(4)} (${(risk / c.notional * 100).toFixed(2)}%)  TP ${tpPrice ? tpPrice.toFixed(8) : '-'}  BEfloor ${bePrice.toFixed(8)}`)
  if (trace) for (const l of log) console.log('   ' + l)
  if (exit) console.log(`  EXIT ${exit.reason} ${new Date(exit.t).toISOString()} @ ${exit.px.toFixed(8)}  pnl ${pnl.toFixed(4)} (${(pnl / c.notional * 100).toFixed(2)}%)  ${(pnl / risk).toFixed(3)}R`)
  else console.log('  STILL OPEN')
}

for (const c of cases) {
  console.log(`\n\n################ ${c.sym} 15s replay ################`)
  run(c, `ACTUAL at the time (TP ${c.actualTp}%)`, c.actualTp, false)
  run(c, 'no TP, no BE', null, false)
  run(c, 'no TP + BE', null, true)
  run(c, 'TP 15.5%, no BE', 15.5, false)
  run(c, 'TP 15.5% + BE', 15.5, true)
}
console.log('\n\n######## TRACE ########')
run(cases[0]!, 'trace no TP + BE', null, true, true)
run(cases[1]!, 'trace no TP + BE', null, true, true)

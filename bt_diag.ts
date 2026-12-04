import { readFileSync, readdirSync } from 'fs'
import { buildSeries, rowAt, type Series } from './src/features'
import { stepBot, newBotState } from './src/engine'
import { barIndex } from './src/time'
import { newFx } from './src/types'
import type { BotRow, Candle } from './src/types'
const DIR = '/tmp/opencode/bt'
const syms = readdirSync(DIR).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort()
const S = new Map<string, Series>()
for (const s of syms) { const raw = JSON.parse(readFileSync(`${DIR}/${s}.json`, 'utf8')); S.set(s, buildSeries(raw.map((k: any) => ({ t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] })))) }
const grid = S.get('BTCUSDT')!.t
const START = 400
// market context
const btc = S.get('BTCUSDT')!
console.log(`window ${new Date(grid[START]!).toISOString().slice(0,10)} -> ${new Date(grid.at(-1)!).toISOString().slice(0,10)}`)
console.log(`BTC ${btc.c[START]!.toFixed(2)} -> ${btc.c.at(-1)!.toFixed(2)}  ${((btc.c.at(-1)! / btc.c[START]! - 1) * 100).toFixed(2)}%`)
let ew = 0, n = 0
for (const s of syms) { const ser = S.get(s)!; const i0 = ser.idx.get(grid[START]!); if (i0 === undefined) continue; const r = ser.c.at(-1)! / ser.c[i0]! - 1; ew += r; n++ }
console.log(`equal-weight ${n} symbols: ${(ew / n * 100).toFixed(2)}%`)

function run(name: string, tp: number | null, be: boolean) {
  const CAP = 1000
  const bot: BotRow = { id: 'bt', name: 'bt', assets: syms, initial_capital: CAP, cash: CAP, tp_pct: tp, breakeven: be, no_cooldown: true, status: 'active', pending_action: [], created_at: 0, updated_at: 0 }
  const st = newBotState(CAP, barIndex(grid[START]!))
  const trades: any[] = []
  const entryBar = new Map<string, number>()
  let sameBar = 0
  for (let gi = START; gi < grid.length; gi++) {
    const t = grid[gi]!
    const rows = new Map()
    for (const s of syms) { const ser = S.get(s)!; const i = ser.idx.get(t); if (i !== undefined) rows.set(s, rowAt(s, ser, i)) }
    const fx = newFx()
    stepBot(bot, st, rows, t, fx, { now: t + 60_000, fresh: true })
    for (const tx of fx.tx) {
      if (tx.action === 'BUY') entryBar.set(tx.symbol, gi)
      else if (tx.action === 'SELL') {
        const eb = entryBar.get(tx.symbol)
        if (eb === gi) sameBar++
        trades.push({ sym: tx.symbol, bar: gi, eb, pnl: tx.pnl, pct: tx.pnl_pct, r: tx.r_multiple, reason: tx.exit_reason })
        entryBar.delete(tx.symbol)
      }
    }
  }
  const wins = trades.filter((x) => x.pnl > 0)
  const sumR = trades.reduce((a, x) => a + x.r, 0)
  const gw = wins.reduce((a, x) => a + x.pnl, 0)
  const gl = Math.abs(trades.filter((x) => x.pnl <= 0).reduce((a, x) => a + x.pnl, 0))
  console.log(`\n${name}: trades ${trades.length} sameBarExits ${sameBar} (${(sameBar / trades.length * 100).toFixed(0)}%) win ${(wins.length / trades.length * 100).toFixed(1)}% sumR ${sumR.toFixed(2)} PF ${(gw / gl).toFixed(2)}`)
  const sorted = [...trades].sort((a, b) => a.pnl - b.pnl)
  console.log('  worst:', sorted.slice(0, 5).map((x) => `${x.sym} ${x.reason} ${x.pct.toFixed(1)}% ${x.r.toFixed(2)}R`).join(' | '))
  console.log('  best :', sorted.slice(-5).reverse().map((x) => `${x.sym} ${x.reason} ${x.pct.toFixed(1)}% ${x.r.toFixed(2)}R`).join(' | '))
  const reasons: Record<string, number> = {}
  for (const x of trades) reasons[x.reason] = (reasons[x.reason] ?? 0) + 1
  console.log('  reasons:', JSON.stringify(reasons))
}
run('no TP, no BE', null, false)
run('no TP + BE', null, true)
run('TP 15.5%, no BE', 15.5, false)
run('TP 15.5% + BE', 15.5, true)

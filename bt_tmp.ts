import { readFileSync, readdirSync } from 'fs'
import { buildSeries, rowAt, type Series } from './src/features'
import { stepBot, newBotState } from './src/engine'
import { P } from './src/params'
import { barIndex } from './src/time'
import { newFx } from './src/types'
import type { BotRow, Candle, Fx } from './src/types'

const DIR = '/tmp/opencode/bt'
const files = readdirSync(DIR).filter((f) => f.endsWith('.json'))
const syms = files.map((f) => f.slice(0, -5)).sort()

const S = new Map<string, Series>()
for (const s of syms) {
  const raw = JSON.parse(readFileSync(`${DIR}/${s}.json`, 'utf8'))
  const cs: Candle[] = raw.map((k: any) => ({ t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }))
  S.set(s, buildSeries(cs))
}
const anchor = S.get('BTCUSDT')!
const grid = anchor.t
const START = 400 // BTC warmup
const END = grid.length

interface Scenario { name: string; tp: number | null; be: boolean }
const scenarios: Scenario[] = [
  { name: 'no TP, no BE', tp: null, be: false },
  { name: 'no TP + BE', tp: null, be: true },
  { name: 'TP 15.5%, no BE', tp: 15.5, be: false },
  { name: 'TP 15.5% + BE', tp: 15.5, be: true },
]

interface Trade { symbol: string; entryTs: number; exitTs: number; pnl: number; pnlPct: number; r: number; reason: string; bars: number }

function run(sc: Scenario) {
  const CAP = 1000
  const bot: BotRow = {
    id: 'bt', name: 'bt', assets: syms, initial_capital: CAP, cash: CAP,
    tp_pct: sc.tp, breakeven: sc.be, no_cooldown: true, status: 'active',
    pending_action: [], created_at: 0, updated_at: 0,
  }
  const st = newBotState(CAP, barIndex(grid[START]!))
  const trades: Trade[] = []
  let peak = CAP, maxDD = 0
  const entryOf = new Map<string, { ts: number; bar: number }>()

  for (let gi = START; gi < END; gi++) {
    const t = grid[gi]!
    const rows = new Map()
    for (const s of syms) {
      const ser = S.get(s)!
      const i = ser.idx.get(t)
      if (i === undefined) continue
      rows.set(s, rowAt(s, ser, i))
    }
    const fx: Fx = newFx()
    stepBot(bot, st, rows, t, fx, { now: t + 60_000, fresh: true })
    for (const tx of fx.tx) {
      if (tx.action === 'BUY') entryOf.set(tx.symbol, { ts: tx.ts, bar: gi })
      else if (tx.action === 'SELL') {
        const e = entryOf.get(tx.symbol)
        trades.push({
          symbol: tx.symbol, entryTs: e?.ts ?? 0, exitTs: tx.ts,
          pnl: tx.pnl ?? 0, pnlPct: tx.pnl_pct ?? 0, r: tx.r_multiple ?? 0,
          reason: tx.exit_reason ?? '?', bars: e ? gi - e.bar : 0,
        })
        entryOf.delete(tx.symbol)
      }
    }
    // equity mark
    let eq = bot.cash
    if (st.position) {
      const ser = S.get(st.position.symbol)!
      const i = ser.idx.get(t)
      if (i !== undefined) eq += st.position.qty * ser.c[i]!
    }
    peak = Math.max(peak, eq)
    maxDD = Math.max(maxDD, (peak - eq) / peak)
  }
  // mark open position
  let openPnl = 0, openSym = ''
  if (st.position) {
    const p = st.position
    const ser = S.get(p.symbol)!
    const last = ser.c[ser.c.length - 1]!
    openPnl = p.qty * last * (1 - p.slip) * (1 - P.fee) - p.notional
    openSym = p.symbol
  }
  const equity = bot.cash + (st.position ? st.position.qty * S.get(st.position.symbol)!.c.at(-1)! : 0)
  const retPct = (equity / CAP - 1) * 100
  const wins = trades.filter((x) => x.pnl > 0)
  const losses = trades.filter((x) => x.pnl <= 0)
  const sumR = trades.reduce((a, x) => a + x.r, 0)
  const grossWin = wins.reduce((a, x) => a + x.pnl, 0)
  const grossLoss = Math.abs(losses.reduce((a, x) => a + x.pnl, 0))
  const reasons: Record<string, number> = {}
  for (const x of trades) reasons[x.reason] = (reasons[x.reason] ?? 0) + 1
  console.log(`\n=== ${sc.name} ===`)
  console.log(`  trades ${trades.length}  win ${wins.length} (${(wins.length / Math.max(1, trades.length) * 100).toFixed(1)}%)  sumR ${sumR.toFixed(2)}  avgR ${(sumR / Math.max(1, trades.length)).toFixed(3)}`)
  console.log(`  return ${retPct.toFixed(2)}%  maxDD ${(maxDD * 100).toFixed(2)}%  profitFactor ${grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : 'inf'}`)
  console.log(`  exits ${JSON.stringify(reasons)}`)
  if (st.position) console.log(`  OPEN ${openSym} unreal ${openPnl.toFixed(2)} (${(openPnl / st.position.notional * 100).toFixed(2)}%)`)
  const bySym: Record<string, number> = {}
  for (const x of trades) bySym[x.symbol] = (bySym[x.symbol] ?? 0) + 1
  console.log(`  symbols ${Object.keys(bySym).length}`)
  return { sc, trades, retPct, maxDD, sumR }
}

const results = scenarios.map(run)
console.log('\n\n######## SUMMARY ########')
console.log('scenario'.padEnd(20), 'trades', 'win%', 'ret%', 'maxDD%', 'sumR', 'PF')
for (const r of results) {
  const wins = r.trades.filter((x) => x.pnl > 0).length
  const gw = r.trades.filter((x) => x.pnl > 0).reduce((a, x) => a + x.pnl, 0)
  const gl = Math.abs(r.trades.filter((x) => x.pnl <= 0).reduce((a, x) => a + x.pnl, 0))
  console.log(r.sc.name.padEnd(20), String(r.trades.length).padStart(6), ((wins / Math.max(1, r.trades.length)) * 100).toFixed(1).padStart(5), r.retPct.toFixed(2).padStart(6), (r.maxDD * 100).toFixed(2).padStart(6), r.sumR.toFixed(2).padStart(6), (gl > 0 ? gw / gl : Infinity).toFixed(2).padStart(5))
}
// exit reason breakdown
console.log('\nexit reasons:')
for (const r of results) {
  const m: Record<string, number> = {}
  for (const x of r.trades) m[x.reason] = (m[x.reason] ?? 0) + 1
  console.log(' ', r.sc.name.padEnd(20), JSON.stringify(m))
}

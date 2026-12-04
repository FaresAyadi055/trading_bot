import { readFileSync, readdirSync } from 'fs'
import { buildSeries, rowAt, type Series } from './src/features'
import { stepBot, newBotState } from './src/engine'
import { barIndex } from './src/time'
import { newFx } from './src/types'
import type { BotRow, Candle } from './src/types'

const DIR = '/tmp/opencode/bt'
const syms = readdirSync(DIR).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort()
const S = new Map<string, Series>()
for (const s of syms) {
  const raw = JSON.parse(readFileSync(`${DIR}/${s}.json`, 'utf8'))
  const cs: Candle[] = raw.map((k: any) => ({ t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }))
  S.set(s, buildSeries(cs))
}
const grid = S.get('BTCUSDT')!.t
const findT = (iso: string) => grid.findIndex((t) => new Date(t).toISOString().startsWith(iso))

function run(name: string, tp: number | null, be: boolean, startIso: string, logFromIso: string) {
  const CAP = 1000
  const bot: BotRow = { id: 'bt', name: 'bt', assets: syms, initial_capital: CAP, cash: CAP, tp_pct: tp, breakeven: be, no_cooldown: true, status: 'active', pending_action: [], created_at: 0, updated_at: 0 }
  const st = newBotState(CAP, barIndex(grid[400]!))
  const from = findT(logFromIso)
  console.log(`\n=== ${name} (log from ${logFromIso}) ===`)
  for (let gi = 400; gi < grid.length; gi++) {
    const t = grid[gi]!
    const rows = new Map()
    for (const s of syms) { const ser = S.get(s)!; const i = ser.idx.get(t); if (i !== undefined) rows.set(s, rowAt(s, ser, i)) }
    const fx = newFx()
    stepBot(bot, st, rows, t, fx, { now: t + 60_000, fresh: true })
    if (gi >= from) for (const tx of fx.tx) {
      const d = new Date(tx.ts).toISOString().slice(5, 16)
      if (tx.action === 'BUY') console.log(`  ${d} BUY  ${tx.symbol} @ ${tx.price.toFixed(6)} qty ${tx.qty.toFixed(2)} notional ${tx.notional.toFixed(2)}`)
      else console.log(`  ${d} SELL ${tx.symbol} @ ${tx.price.toFixed(6)} ${tx.exit_reason} pnl ${tx.pnl!.toFixed(2)} (${tx.pnl_pct!.toFixed(2)}%) ${tx.r_multiple!.toFixed(2)}R`)
    }
  }
  console.log(`  final cash ${bot.cash.toFixed(2)}  open ${st.position ? st.position.symbol : '-'}`)
}

run('TP 3% + BE (actual bot config)', 3, true, '2026-11-25', '2026-12-01')
run('no TP, no BE', null, false, '2026-11-25', '2026-12-01')
run('TP 15.5%, no BE', 15.5, false, '2026-11-25', '2026-12-01')

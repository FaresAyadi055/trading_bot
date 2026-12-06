// Weekly realized-PnL guard (UTC calendar week, Monday 00:00 -> Monday 00:00).
//
// After the last bar of a UTC week has been processed, sum the net PnL of every SELL booked in that
// week (all bots combined). If the week is a net loss, every active bot is deactivated:
//   - flat bots stop immediately (a queued entry is dropped by the normal deactivate path);
//   - bots holding a position are stopped after that position exits, so their resting stop / take-profit
//     keeps working and nothing is force-sold at market.
// One Telegram summary is queued for the losing week. The meta key `weekly_checked_week` stores the
// boundary that was checked, so the check runs exactly once per week (retries only after a crash).
import { db, getMeta, setMeta } from './db'
import { WEEK_MS, weekStart } from './time'
import { deactivate, listBots, loadState } from './bots'
import { config } from './config'
import * as M from './messages'

export type WeeklySkip = 'disabled' | 'already_checked' | 'week_not_processed'

export interface WeeklyCheck {
  /** Monday 00:00 UTC that opened the week that was checked. */
  start: number
  /** Monday 00:00 UTC that closed it (the current week's start). */
  end: number
  /** Net realized PnL of SELL transactions in [start, end). */
  pnl: number
  trades: number
  triggered: boolean
  /** Bots that were flat and are now inactive. */
  deactivated: number
  /** Bots holding a position, scheduled to deactivate when it exits. */
  afterExit: number
  skipped?: WeeklySkip
}

/** Net realized PnL (fees included) of every SELL whose decision bar falls in [start, end). */
export function realizedWeekPnL(start: number, end: number): { pnl: number; trades: number } {
  return db.query(
    `SELECT COALESCE(SUM(pnl),0) AS pnl, COUNT(*) AS trades
       FROM transactions
      WHERE action='SELL' AND bar_time IS NOT NULL AND bar_time >= ? AND bar_time < ?`,
  ).get(start, end) as { pnl: number; trades: number }
}

/**
 * Evaluate the most recently completed UTC week and apply the loss rule. Idempotent: the week is
 * recorded in `meta.weekly_checked_week` once handled, so repeated calls (timer, worker cycle, restart)
 * do nothing. `force` bypasses the config switch and the "week-end bar processed" wait (tests only).
 */
export function runWeeklyLossCheck(now = Date.now(), opts: { force?: boolean } = {}): WeeklyCheck {
  const end = weekStart(now)
  const start = end - WEEK_MS
  const base: WeeklyCheck = { start, end, pnl: 0, trades: 0, triggered: false, deactivated: 0, afterExit: 0 }

  if (!opts.force && !config.weeklyLossDeactivate) return { ...base, skipped: 'disabled' }
  if (Number(getMeta('weekly_checked_week') ?? 0) >= end) return { ...base, skipped: 'already_checked' }

  // Wait until a pass has run after the boundary: the Sunday 23:00 bar closes at Monday 00:00 and is
  // booked a few seconds later, so checking earlier could miss the last trades of the week.
  if (!opts.force && Number(getMeta('last_processed_at') ?? 0) < end) {
    return { ...base, skipped: 'week_not_processed' }
  }

  const { pnl, trades } = realizedWeekPnL(start, end)
  const week = { ...base, pnl, trades }

  // A break-even or winning week leaves every bot untouched.
  if (!(pnl < 0)) {
    setMeta('weekly_checked_week', String(end))
    return week
  }

  const active = listBots().filter((b) => b.status === 'active')
  let deactivated = 0
  let afterExit = 0
  for (const bot of active) {
    if (loadState(bot.id).st.position) {
      deactivate(bot.id, 'after_exit')
      afterExit++
    } else {
      deactivate(bot.id, 'now')
      deactivated++
    }
  }

  // Queue the summary unconditionally: flushNotifications delivers it when Telegram is configured and
  // drops it otherwise, the same lifecycle as every other outbox row. No active bots -> nothing to report.
  if (active.length) {
    db.query('INSERT INTO notifications(ts,bot_id,kind,strategy,text) VALUES(?,?,?,?,?)')
      .run(now, null, 'weekly', null, M.msgWeeklyLoss(start, end, pnl, trades, deactivated, afterExit))
  }
  setMeta('weekly_checked_week', String(end))
  return { ...week, triggered: true, deactivated, afterExit }
}

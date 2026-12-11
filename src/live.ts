// Live execution. The engine (src/engine.ts, `live` mode) only DECIDES: it queues a pending entry/exit or sets `exitNow`.
// This module turns those decisions into real spot orders right at the bar open and books the ACTUAL fill
// (price, quantity, order reference) into the bot's cash / position.
//
// Safety rules
//  * BUYs are never retried: a failed or ambiguous buy drops the entry (a missed trade is cheap, a double buy is not).
//  * SELLs are retried with back-off until they succeed (a position must never stay open by accident).
//  * Every open position has a RESTING stop-loss order on Binance (STOP_LOSS, or STOP_LOSS_LIMIT when the symbol
//    rejects it), refreshed whenever the trail ratchets. monitorTick() reconciles the order and keeps a market-sell
//    backstop in case the exchange stop could not be placed or did not fill.
//  * Before every buy the real balances are fetched and compared with the bots' claims (capital guard).
import { barIndex, barOpen, BAR_MS, LIVE_BAR_MAX_AGE_MS } from './time'
import { tx } from './db'
import { config } from './config'
import { applyLiveEntry, closePosition, rejectEntry, sizeEntry, takeProfitPrice } from './engine'
import type { BlockReason } from './strategies/types'
import { applyPending, getBot, listBots, loadState, need, saveBot, saveState, writeFx } from './bots'
import { fetchBalances, ledger, snapshot } from './capital'
import { getExchange, baseAsset, ExchangeError, type Fill, type OrderState } from './exchange'
import { currentPriceFeed } from './feed'
import * as M from './messages'
import { notifyApiFailure } from './notify'
import { P } from './params'
import { killCheck } from './runner'
import { newFx } from './types'
import { HttpError } from './validate'

const busy = new Set<string>()
const retryAt = new Map<string, number>()
const alertedAt = new Map<string, number>()
const ALERT_EVERY_MS = 30 * 60_000
const STOP_TERMINAL = ['CANCELED', 'EXPIRED', 'EXPIRED_IN_MATCH', 'REJECTED']
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Record a failed order: event + (rate-limited) Telegram alert with the Binance error reason. Back-off applies to sells only. */
function failure(botId: string, what: 'BUY' | 'SELL' | 'STOP', symbol: string, e: unknown, now: number, backoffMs = 0) {
  const bot = getBot(botId)
  if (!bot) return
  if (backoffMs) retryAt.set(botId, now + backoffMs)
  const key = `${botId}:${what}`
  const fx = newFx()
  fx.events.push({ ts: now, kind: 'exec_failed', symbol, detail: `${what} ${symbol}: ${errText(e)}`.slice(0, 500) })
  if (now - (alertedAt.get(key) ?? 0) > ALERT_EVERY_MS) {
    alertedAt.set(key, now)
    fx.notes.push({ kind: 'lifecycle', text: M.msgOrderFailed(bot, what === 'STOP' ? 'SELL' : what, symbol, errText(e), backoffMs > 0) })
  }
  tx(() => writeFx(botId, fx))
  console.error(`[live] bot ${botId} ${what} ${symbol} failed:`, errText(e))
}

/** Execute whatever the bot is waiting for (one order at a time per bot). */
export async function executeBot(botId: string, now = Date.now()): Promise<void> {
  if (busy.has(botId)) return
  busy.add(botId)
  try {
    const { st } = loadState(botId)
    if (st.position && (st.exitNow || st.pending?.kind === 'exit')) await sellOut(botId, now)
    else if (!st.position && st.pending?.kind === 'entry') await buyIn(botId, now)
    else if (!st.position && st.pending?.kind === 'exit') { st.pending = null; const { last } = loadState(botId); saveState(botId, st, last) } // nothing to sell
    else if (st.position) await ensureStop(botId, st, now) // reconcile the resting stop and apply the latest ratchet
  } finally { busy.delete(botId) }
}

/** Book a sell that the exchange's resting stop order executed. */
async function bookStopFill(botId: string, now: number, fill: Fill): Promise<boolean> {
  const bot = getBot(botId)
  if (!bot) return false
  const { st, last } = loadState(botId)
  const pos = st.position
  if (!pos) return false
  pos.stopOrderId = null
  const fx = newFx()
  const t = barOpen(now)
  closePosition(bot, st, fx, { now, fresh: true, live: true }, barIndex(t), t, fill.price, pos.ratcheted ? 'STOP' : 'HARD_STOP',
    { qty: fill.qty, usdt: fill.usdt, feeUsdt: fill.feeUsdt, orderRef: fill.orderRef })
  st.pending = null
  tx(() => { saveBot(bot); saveState(botId, st, last); writeFx(botId, fx) })
  retryAt.delete(botId)
  await fetchBalances().catch(() => {}) // fresh balance for a capital increase that was queued behind this trade
  applyPending(botId, now)
  killCheck(botId)
  return true
}

/**
 * Cancel the resting stop before a market sell. Returns true when the stop had ALREADY filled (and was booked),
 * in which case the caller must not sell again. Throws when the order state cannot be resolved, so the sell is
 * retried later instead of risking a double sell (which could take another bot's coins on a shared symbol).
 */
async function releaseStop(botId: string, st: NonNullable<ReturnType<typeof loadState>['st']>, now: number): Promise<boolean> {
  const pos = st.position
  if (!pos?.stopOrderId) return false
  const ex = getExchange()
  try { await ex.cancelOrder(pos.symbol, pos.stopOrderId) }
  catch (e) {
    let s: OrderState | null = null
    try { s = await ex.orderStatus(pos.symbol, pos.stopOrderId) }
    catch {
      // The order cannot be found at all (e.g. a copied database). Only sell when the account still backs
      // every bot's position on this asset; otherwise the stop may have filled and a market sell could take
      // another bot's coins on the same symbol.
      const snap = await snapshot(true).catch(() => null)
      const h = snap?.holdings.find((x) => x.asset === baseAsset(pos.symbol))
      if (!h || !h.ok) throw e
      pos.stopOrderId = null
      pos.stopOrderPlaced = undefined
      return false
    }
    if (s.status === 'FILLED') {
      if (s.fill) { await bookStopFill(botId, now, s.fill); return true }
      throw e // filled but without fill details: never sell a second time
    }
    if (!STOP_TERMINAL.includes(s.status)) throw e
    // already cancelled / expired / rejected: nothing left to release, a market sell is safe
  }
  pos.stopOrderId = null
  pos.stopOrderPlaced = undefined
  return false
}

async function sellOut(botId: string, now: number) {
  if ((retryAt.get(botId) ?? 0) > now) return
  const { st } = loadState(botId)
  const pos = st.position!
  const reason = st.exitNow?.reason ?? 'TRAIL'
  let released = false
  try { if (await releaseStop(botId, st, now)) return; released = true } // the resting stop filled first
  catch (e) { return failure(botId, 'SELL', pos.symbol, e, now, 60_000) }
  let fill: Fill
  try { fill = await getExchange().sell(pos.symbol, pos.qty, { clientId: `tb${botId}x${now.toString(36)}` }) }
  catch (e) {
    failure(botId, 'SELL', pos.symbol, e, now, /reconcile manually/i.test(errText(e)) ? 10 * 60_000 : 60_000)
    // The stop was cancelled so the market sell could use the coins. If the sell failed, put protection
    // back immediately instead of leaving the position naked until the next monitor tick.
    if (released) {
      const { st: cur } = loadState(botId)
      if (cur.position) await ensureStop(botId, cur, now).catch((err) => failure(botId, 'STOP', pos.symbol, err, now))
    }
    return
  }
  // state may have moved while we awaited: re-read before booking
  const bot = getBot(botId)
  if (!bot) { console.error(`[live] bot ${botId} vanished while selling ${pos.symbol}; ${fill.qty} sold for ${fill.usdt} USDT is now unallocated`); return }
  const { st: s2, last } = loadState(botId)
  if (!s2.position) return
  const t = barOpen(now)
  const fx = newFx()
  closePosition(bot, s2, fx, { now, fresh: true, live: true }, barIndex(t), t, fill.price, reason, { qty: fill.qty, usdt: fill.usdt, feeUsdt: fill.feeUsdt, orderRef: fill.orderRef })
  s2.pending = null
  tx(() => { saveBot(bot); saveState(botId, s2, last); writeFx(botId, fx) })
  retryAt.delete(botId)
  await fetchBalances().catch(() => {}) // fresh balance for a capital increase that was queued behind this trade
  applyPending(botId, now)
  killCheck(botId)
}

/**
 * Make the exchange-side stop match the position: reconcile a fill/cancel, then place the resting stop at
 * `pos.restingStop` (initial hard stop, then the ratcheted level). Small improvements are ignored to avoid churn.
 */
async function ensureStop(botId: string, st: NonNullable<ReturnType<typeof loadState>['st']>, now: number) {
  const pos = st.position
  if (!pos) return
  const ex = getExchange()
  const symbol = pos.symbol
  const entryTs = pos.entryTs
  // Work on locals and write back only the stop fields at the end: exchange calls await, and the
  // runner may commit a new bar in the meantime. Saving this stale `st` would erase that bar's work.
  let stopOrderId = pos.stopOrderId ?? null
  let stopOrderPlaced = pos.stopOrderPlaced

  if (stopOrderId) {
    let s: OrderState | null = null
    try { s = await ex.orderStatus(symbol, stopOrderId) }
    catch (e) {
      // Only "order does not exist" (-2013) / "unknown order" (-2011) means the resting stop is gone.
      // A timeout, 5xx or 429 must never make us forget a live order: retry on the next monitor tick.
      const code = e instanceof ExchangeError ? e.code : null
      if (code !== -2013 && code !== -2011) throw e
      stopOrderId = null; stopOrderPlaced = undefined
    }
    if (s) {
      if (s.status === 'FILLED') { if (s.fill) await bookStopFill(botId, now, s.fill); return }
      if (STOP_TERMINAL.includes(s.status)) { stopOrderId = null; stopOrderPlaced = undefined }
    }
  }

  const desired = pos.restingStop
  if (!(desired > 0)) return
  if (stopOrderId && stopOrderPlaced != null && desired <= stopOrderPlaced * 1.0005) return // already at (or above) the level
  if (stopOrderId) {
    try { await ex.cancelOrder(symbol, stopOrderId) }
    catch (e) {
      const s = await ex.orderStatus(symbol, stopOrderId).catch(() => null)
      if (s?.status === 'FILLED') {
        if (s.fill) { await bookStopFill(botId, now, s.fill); return }
        throw e // filled but without fill details: do not place a second stop
      }
      if (!s || !STOP_TERMINAL.includes(s.status)) throw e
      // already cancelled / expired / rejected: just place the current stop
    }
    stopOrderId = null
    stopOrderPlaced = undefined
  }

  let failed: unknown = null
  try {
    const o = await ex.placeStop(symbol, pos.qty, desired, { clientId: `tb${botId}s${now.toString(36)}` })
    stopOrderId = o.orderRef
    stopOrderPlaced = o.stopPrice
    const fx = newFx()
    fx.events.push({ ts: now, kind: 'stop_placed', symbol, detail: `${o.type} @ ${o.stopPrice} qty ${o.qty}` })
    tx(() => writeFx(botId, fx))
  } catch (e) {
    // keep the position: the monitor sells at market if price reaches the stop
    stopOrderId = null
    stopOrderPlaced = undefined
    failed = e
  }

  const { st: cur, last } = loadState(botId)
  const p = cur.position
  if (!p || p.symbol !== symbol || p.entryTs !== entryTs) {
    // The position was closed / replaced while the order was in flight: never resurrect it, and do
    // not leave a stop that would sell an asset the bot no longer holds.
    if (stopOrderId) await ex.cancelOrder(symbol, stopOrderId).catch(() => {})
  } else {
    p.stopOrderId = stopOrderId
    p.stopOrderPlaced = stopOrderPlaced
    tx(() => saveState(botId, cur, last))
  }
  if (failed) failure(botId, 'STOP', symbol, failed, now)
}

async function buyIn(botId: string, now: number) {
  const first = loadState(botId)
  const pend = first.st.pending!
  const t = barOpen(now)
  const drop = (reason: BlockReason, why: string) => {
    const bot = getBot(botId)
    if (!bot) return
    const { st, last } = loadState(botId)
    if (!st.pending) return
    const fx = newFx()
    st.pending = null
    rejectEntry(bot, st, fx, { now, fresh: true, live: true }, t, pend, why, reason)
    tx(() => { saveState(botId, st, last); writeFx(botId, fx) })
  }
  const curBar = barIndex(t)
  if (pend.trigger != null) {
    // Stop-entry: stay pending until the trigger is crossed, then buy at market. It expires after its valid bars.
    if (pend.expiresBar != null && curBar > pend.expiresBar) return drop('entry_expired', 'trigger not reached before expiry; entry dropped')
  } else if (now - (pend.queuedBar + 1) * BAR_MS > LIVE_BAR_MAX_AGE_MS) {
    return drop('entry_expired', 'entry is older than the live window; dropped')
  }
  const ex = getExchange()
  let ref: number
  try { ref = (await ex.prices([pend.symbol]))[pend.symbol]! } catch (e) { failure(botId, 'BUY', pend.symbol, e, now); return drop('exec_failed', `no price: ${errText(e)}`) }
  if (!(ref > 0)) return drop('exec_failed', `no price for ${pend.symbol}`)
  if (pend.trigger != null && ref < pend.trigger) return // wait for the buy-stop level

  // capital guard on FRESH balances: the bots' cash must be fully backed by the account, and this order must fit
  let free: number
  try { free = (await fetchBalances()).free.USDT ?? 0 } catch (e) { failure(botId, 'BUY', pend.symbol, e, now); return drop('exec_failed', `balances unavailable: ${errText(e)}`) }
  const bot = getBot(botId)
  if (!bot) return
  const { st: s1 } = loadState(botId)
  if (!s1.pending || s1.position) return
  const z = sizeEntry(bot, pend, ref * (1 + (pend.slip ?? P.slip.mid)))
  if (!z.ok) return drop('min_notional', z.why)
  const L = ledger(free)
  if (L.shortfall > 0 || free + 1e-9 < z.notional) return drop('capital_guard', `account has ${free.toFixed(2)} USDT free, bots claim ${L.botCash.toFixed(2)}, order needs ${z.notional.toFixed(2)}`)

  let fill: Fill
  try { fill = await ex.buy(pend.symbol, z.notional, { clientId: `tb${botId}b${now.toString(36)}`, refPrice: ref, maxSlipPct: config.maxEntrySlipPct }) }
  catch (e) { failure(botId, 'BUY', pend.symbol, e, now); return drop('exec_failed', errText(e).slice(0, 200)) }

  const b2 = getBot(botId)
  if (!b2) { console.error(`[live] bot ${botId} vanished while buying ${pend.symbol}: ${fill.qty} bought for ${fill.usdt} USDT is unallocated`); return }
  const { st: s2, last } = loadState(botId)
  s2.pending = pend // the order is real whatever happened to the intent meanwhile
  const fx = newFx()
  applyLiveEntry(b2, s2, fx, { now, fresh: true, live: true }, t, { qty: fill.qty, usdt: fill.usdt, feeUsdt: fill.feeUsdt, orderRef: fill.orderRef })
  tx(() => { saveBot(b2); saveState(botId, s2, last); writeFx(botId, fx) })
  // protect the position immediately: the resting stop goes in right after the buy
  const { st: s3 } = loadState(botId)
  if (s3.position) await ensureStop(botId, s3, now).catch((e) => failure(botId, 'STOP', pend.symbol, e, now))
}

/** Execute the decisions of every bot (called right after a bar was processed, and on boot). */
export async function executeAll(now = Date.now()) {
  for (const b of listBots()) {
    const { st } = loadState(b.id)
    if (st.exitNow || st.pending || st.position) await executeBot(b.id, now).catch((e) => console.error('[live] execute', b.id, e))
  }
}

/** Prices from the 1s feed when it is fresh for every symbol; null means fall back to REST. */
function feedPrices(symbols: string[]): Record<string, number> | null {
  const feed = currentPriceFeed()
  if (!feed) return null
  const out: Record<string, number> = {}
  for (const s of symbols) {
    const px = feed.price(s)
    if (px == null || !(px > 0)) return null
    out[s] = px
  }
  return out
}

type HeldPosition = NonNullable<ReturnType<typeof loadState>['st']['position']>

/**
 * Queue the stop / take-profit exit when `px` crossed a level. Re-reads the state right before writing, so a
 * bar committed (or another trigger fired) while the price was fetched can never be overwritten. The stop wins
 * when both levels are crossed. Returns true when an exit was queued.
 */
async function exitIfCrossed(id: string, seen: HeldPosition, px: number, now: number, source: string): Promise<boolean> {
  if (busy.has(id)) return false
  const bot = getBot(id)
  if (!bot) return false
  const stopCrossed = px <= seen.restingStop
  const tp = takeProfitPrice(bot, seen)
  const tpCrossed = tp != null && px >= tp
  if (!stopCrossed && !tpCrossed) return false

  const { st: cur, last } = loadState(id)
  const pos = cur.position
  if (!pos || pos.symbol !== seen.symbol || pos.entryTs !== seen.entryTs || cur.exitNow) return false
  const tpNow = takeProfitPrice(bot, pos)
  if (stopCrossed ? !(px <= pos.restingStop) : !(tpNow != null && px >= tpNow)) return false

  const reason = stopCrossed ? (pos.ratcheted ? 'STOP' : 'HARD_STOP') : 'TAKE_PROFIT'
  const t = barOpen(now)
  cur.exitNow = { reason, bar: barIndex(t), t }
  const fx = newFx()
  fx.events.push({
    ts: now, kind: 'exit_triggered', symbol: pos.symbol,
    detail: stopCrossed ? `${source} price ${px} <= resting stop ${pos.restingStop}` : `${source} price ${px} >= take-profit ${tpNow}`,
  })
  tx(() => { saveState(id, cur, last); writeFx(id, fx) }) // persist the intent BEFORE the order: a crash cannot lose it
  await executeBot(id, now).catch((e) => console.error(`[live] ${reason} sell`, id, e))
  return true
}

let monitoring = false
/**
 * Slow stop monitor (`STOP_POLL_SECONDS`). The resting order on Binance is the primary protection; this tick
 * reconciles it (fill / cancel / placement failure) and keeps a market-sell backstop. Prices come from the 1s
 * feed when it is healthy and from REST otherwise. It also retries sells that failed earlier.
 */
export async function monitorTick(now = Date.now()) {
  if (monitoring) return
  monitoring = true
  try {
    const held = listBots().map((b) => ({ b, st: loadState(b.id).st })).filter((x) => x.st.position)
    for (const x of held) if (x.st.exitNow || x.st.pending?.kind === 'exit') await executeBot(x.b.id, now).catch((e) => console.error('[live] retry', x.b.id, e))
    // Stop-entry orders wait for their trigger; a flat bot has no resting order, so poll them on this tick too.
    const waiting = listBots().map((b) => ({ b, st: loadState(b.id).st }))
      .filter((x) => x.b.status === 'active' && !x.st.position && x.st.pending?.kind === 'entry' && x.st.pending.trigger != null && !busy.has(x.b.id))
    for (const x of waiting) await executeBot(x.b.id, now).catch((e) => console.error('[live] entry', x.b.id, e))
    const open = held.map((x) => x.b.id).filter((id) => !busy.has(id))
    if (!open.length) return

    // reconcile + ratchet every resting stop first (this may book a fill)
    for (const id of open) await executeBot(id, now).catch((e) => console.error('[live] stop', id, e))

    const live = open.map((id) => ({ id, st: loadState(id).st })).filter((x) => x.st.position && !x.st.exitNow && !busy.has(x.id))
    if (!live.length) return
    const symbols = [...new Set(live.map((x) => x.st.position!.symbol))]
    let prices = feedPrices(symbols)
    if (!prices) {
      try { prices = await getExchange().prices(symbols) } catch (e) {
        notifyApiFailure('prices', M.msgApiFailed('Stop-monitor prices', errText(e)))
        return
      }
    }
    for (const { id, st } of live) {
      const px = prices[st.position!.symbol]
      if (!(px > 0)) continue
      await exitIfCrossed(id, st.position!, px, now, 'stop monitor')
    }
  } finally { monitoring = false }
}

let pricing = false
/**
 * Fast (1s) trigger check while a position is open: stop and take-profit fire on the websocket price, so the
 * exit is queued a few seconds after the level is crossed instead of at the next 15s REST poll. Reconciliation
 * stays on monitorTick; this path only reads the feed and asks the executor to sell when a level is crossed.
 */
export async function priceTick(now = Date.now()): Promise<boolean> {
  if (pricing) return false
  const feed = currentPriceFeed()
  if (!feed || !feed.symbols().length) return false
  pricing = true
  let triggered = false
  try {
    for (const b of listBots()) {
      if (b.status !== 'active') continue
      const st = loadState(b.id).st
      const pos = st.position
      if (busy.has(b.id)) continue
      if (!pos) {
        const pend = st.pending
        if (pend?.kind === 'entry' && pend.trigger != null) {
          const px = feed.price(pend.symbol)
          if (px != null && px >= pend.trigger) { await executeBot(b.id, now).catch((e) => console.error('[live] trigger buy', b.id, e)); triggered = true }
        }
        continue
      }
      if (st.exitNow) continue
      const px = feed.price(pos.symbol)
      if (px == null || !(px > 0)) continue
      if (await exitIfCrossed(b.id, pos, px, now, '1s feed')) triggered = true
    }
  } finally { pricing = false }
  return triggered
}

/** API helper: sell the bot's position now (or drop its pending entry). Throws when the sell did not go through. */
export async function closeBotNow(botId: string, reason = 'MANUAL') {
  need(botId)
  const { st, last } = loadState(botId)
  if (!st.position) {
    if (st.pending) { st.pending = null; saveState(botId, st, last) }
    return
  }
  if (busy.has(botId)) throw new HttpError(409, 'an order for this bot is in flight, try again in a moment')
  if (!st.exitNow) { const t = barOpen(Date.now()); st.exitNow = { reason, bar: barIndex(t), t } }
  st.pending = null
  saveState(botId, st, last)
  retryAt.delete(botId)
  await executeBot(botId)
  if (loadState(botId).st.position) throw new HttpError(502, 'the sell order failed; the position is still open and will be retried automatically (see events)')
}

export const _test = { busy, retryAt, alertedAt }

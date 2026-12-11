// Hand-written request validation (replaces zod). Every failure is an HTTP 400 `validation_failed` with `issues`.
export interface Issue { path: string; message: string }
export class HttpError extends Error {
  constructor(public status: number, msg: string, public issues?: Issue[]) { super(msg) }
}
const invalid = (issues: Issue[]): never => { throw new HttpError(400, 'validation_failed', issues) }
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Binance spot USDT pair: 2-20 alphanumerics followed by USDT (e.g. BTCUSDT, 1000SATSUSDT). */
export const SYMBOL_RE = /^[A-Z0-9]{2,20}USDT$/
export const normSymbol = (s: string) => s.trim().toUpperCase()

function name(v: unknown, issues: Issue[]): string | undefined {
  if (typeof v !== 'string') { issues.push({ path: 'name', message: 'must be a string' }); return }
  const s = v.trim()
  if (s.length < 1 || s.length > 60) issues.push({ path: 'name', message: 'must be 1-60 characters' })
  return s
}
function capital(v: unknown, issues: Issue[]): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) { issues.push({ path: 'capital', message: 'must be a positive finite number (USDT)' }); return }
  return v
}
export const WHEN = ['now', 'after_exit'] as const
export type When = (typeof WHEN)[number]
function when(v: unknown, issues: Issue[]): When | undefined {
  if (!WHEN.includes(v as When)) { issues.push({ path: 'when', message: 'must be "now" or "after_exit"' }); return }
  return v as When
}

/** Take-profit percentage of entry capital, 0..200; every fill overwrites it with the global tpAtr equivalent. */
const TAKE_PROFIT_MAX_PCT = 200
function takeProfitPct(v: unknown, issues: Issue[], path = 'takeProfitPct'): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > TAKE_PROFIT_MAX_PCT) {
    issues.push({ path, message: `must be a number between 0 and ${TAKE_PROFIT_MAX_PCT} (percent of entry capital)` })
    return
  }
  return v
}

/** Registered strategy id; the registry membership is checked by the bot layer. */
function strategyId(v: unknown, issues: Issue[]): string | undefined {
  if (typeof v !== 'string' || !v.trim() || v.trim().length > 64) {
    issues.push({ path: 'strategy', message: 'must be a registered strategy id' })
    return
  }
  return v.trim()
}

export interface CreateInput { name?: string; capital: number; strategy?: string; active?: boolean; takeProfitPct?: number; breakeven?: boolean; noTrailing?: boolean; noCooldown?: boolean }
export function parseCreate(b: unknown): CreateInput {
  const issues: Issue[] = []
  if (!isObj(b)) return invalid([{ path: '', message: 'body must be a JSON object' }])
  const out: Partial<CreateInput> = {}
  if (b.name !== undefined) out.name = name(b.name, issues)
  if (b.capital === undefined) issues.push({ path: 'capital', message: 'required' }); else out.capital = capital(b.capital, issues)
  if (b.strategy !== undefined) out.strategy = strategyId(b.strategy, issues)
  if (b.active !== undefined) { if (typeof b.active !== 'boolean') issues.push({ path: 'active', message: 'must be a boolean' }); else out.active = b.active }
  if (b.breakeven !== undefined) { if (typeof b.breakeven !== 'boolean') issues.push({ path: 'breakeven', message: 'must be a boolean' }); else out.breakeven = b.breakeven }
  if (b.noTrailing !== undefined) { if (typeof b.noTrailing !== 'boolean') issues.push({ path: 'noTrailing', message: 'must be a boolean' }); else out.noTrailing = b.noTrailing }
  if (b.noCooldown !== undefined) { if (typeof b.noCooldown !== 'boolean') issues.push({ path: 'noCooldown', message: 'must be a boolean' }); else out.noCooldown = b.noCooldown }
  if (b.takeProfitPct !== undefined) out.takeProfitPct = takeProfitPct(b.takeProfitPct, issues)
  if (issues.length) invalid(issues)
  return out as CreateInput
}

export interface UpdateInput { name?: string; capital?: number; strategy?: string; takeProfitPct?: number | null; breakeven?: boolean; noTrailing?: boolean; noCooldown?: boolean }
export function parseUpdate(b: unknown): UpdateInput {
  const issues: Issue[] = []
  if (!isObj(b)) return invalid([{ path: '', message: 'body must be a JSON object' }])
  const out: UpdateInput = {}
  if (b.name !== undefined) out.name = name(b.name, issues)
  if (b.capital !== undefined) out.capital = capital(b.capital, issues)
  if (b.strategy !== undefined) out.strategy = strategyId(b.strategy, issues)
  if (b.breakeven !== undefined) { if (typeof b.breakeven !== 'boolean') issues.push({ path: 'breakeven', message: 'must be a boolean' }); else out.breakeven = b.breakeven }
  if (b.noTrailing !== undefined) { if (typeof b.noTrailing !== 'boolean') issues.push({ path: 'noTrailing', message: 'must be a boolean' }); else out.noTrailing = b.noTrailing }
  if (b.noCooldown !== undefined) { if (typeof b.noCooldown !== 'boolean') issues.push({ path: 'noCooldown', message: 'must be a boolean' }); else out.noCooldown = b.noCooldown }
  if (b.takeProfitPct !== undefined) {
    if (b.takeProfitPct === null) out.takeProfitPct = null
    else out.takeProfitPct = takeProfitPct(b.takeProfitPct, issues)
  }
  if (issues.length) invalid(issues)
  return out
}

/** Body `{ when }` / query `?when=` with a default of `after_exit`. */
export function parseWhen(v: unknown): When {
  if (v === undefined || v === null || v === '') return 'after_exit'
  const issues: Issue[] = []
  const w = when(isObj(v) ? v.when ?? 'after_exit' : v, issues)
  if (issues.length) invalid(issues)
  return w!
}

/** `{ maxAssets }` for the dynamic universe configuration. */
export function parseUniverseConfig(b: unknown): { maxAssets: number } {
  if (!isObj(b)) return invalid([{ path: '', message: 'body must be a JSON object' }])
  const n = b.maxAssets
  if (typeof n !== 'number' || !Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 500)
    return invalid([{ path: 'maxAssets', message: 'must be an integer between 1 and 500' }])
  return { maxAssets: n }
}

/** Global risk settings: ATR multiples on a 0.5 grid. Partial bodies are allowed (the route merges them). */
const RISK_MIN = 0.5
const RISK_MAX = 20
const RISK_STEP = 0.5
function atrMultiple(v: unknown, path: string, issues: Issue[]): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v)) { issues.push({ path, message: 'must be a finite number of ATRs' }); return }
  if (v < RISK_MIN || v > RISK_MAX) { issues.push({ path, message: `must be between ${RISK_MIN} and ${RISK_MAX} ATR` }); return }
  const steps = v / RISK_STEP
  if (Math.abs(steps - Math.round(steps)) > 1e-9) { issues.push({ path, message: `must be a multiple of ${RISK_STEP} ATR` }); return }
  return v
}
export interface RiskConfigInput { stopAtr?: number; tpAtr?: number }
export function parseRiskConfig(b: unknown): RiskConfigInput {
  if (!isObj(b)) return invalid([{ path: '', message: 'body must be a JSON object' }])
  const issues: Issue[] = []
  const out: RiskConfigInput = {}
  if (b.stopAtr !== undefined) out.stopAtr = atrMultiple(b.stopAtr, 'stopAtr', issues)
  if (b.tpAtr !== undefined) out.tpAtr = atrMultiple(b.tpAtr, 'tpAtr', issues)
  if (b.stopAtr === undefined && b.tpAtr === undefined) issues.push({ path: '', message: 'stopAtr or tpAtr is required' })
  if (issues.length) invalid(issues)
  return out
}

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

/** Take-profit threshold: percentage of entry capital, 0..200 (0 = disabled). */
const TAKE_PROFIT_MAX_PCT = 200
function takeProfitPct(v: unknown, issues: Issue[], path = 'takeProfitPct'): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > TAKE_PROFIT_MAX_PCT) {
    issues.push({ path, message: `must be a number between 0 and ${TAKE_PROFIT_MAX_PCT} (percent of entry capital; 0 disables it)` })
    return
  }
  return v
}

/** Score tolerance: percentage points a signal may score below the regime minimum, 0..50 (0 = disabled). */
const SCORE_TOLERANCE_MAX_PCT = 50
function scoreTolerancePct(v: unknown, issues: Issue[], path = 'scoreTolerancePct'): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > SCORE_TOLERANCE_MAX_PCT) {
    issues.push({ path, message: `must be a number between 0 and ${SCORE_TOLERANCE_MAX_PCT} (percentage points below the regime minimum; 0 disables it)` })
    return
  }
  return v
}

export interface CreateInput { name?: string; capital: number; active?: boolean; takeProfitPct?: number; scoreTolerancePct?: number; breakeven?: boolean; noTrailing?: boolean; noCooldown?: boolean }
export function parseCreate(b: unknown): CreateInput {
  const issues: Issue[] = []
  if (!isObj(b)) return invalid([{ path: '', message: 'body must be a JSON object' }])
  const out: Partial<CreateInput> = {}
  if (b.name !== undefined) out.name = name(b.name, issues)
  if (b.capital === undefined) issues.push({ path: 'capital', message: 'required' }); else out.capital = capital(b.capital, issues)
  if (b.active !== undefined) { if (typeof b.active !== 'boolean') issues.push({ path: 'active', message: 'must be a boolean' }); else out.active = b.active }
  if (b.breakeven !== undefined) { if (typeof b.breakeven !== 'boolean') issues.push({ path: 'breakeven', message: 'must be a boolean' }); else out.breakeven = b.breakeven }
  if (b.noTrailing !== undefined) { if (typeof b.noTrailing !== 'boolean') issues.push({ path: 'noTrailing', message: 'must be a boolean' }); else out.noTrailing = b.noTrailing }
  if (b.noCooldown !== undefined) { if (typeof b.noCooldown !== 'boolean') issues.push({ path: 'noCooldown', message: 'must be a boolean' }); else out.noCooldown = b.noCooldown }
  if (b.takeProfitPct !== undefined) out.takeProfitPct = takeProfitPct(b.takeProfitPct, issues)
  if (b.scoreTolerancePct !== undefined) out.scoreTolerancePct = scoreTolerancePct(b.scoreTolerancePct, issues)
  if (issues.length) invalid(issues)
  return out as CreateInput
}

export interface UpdateInput { name?: string; capital?: number; takeProfitPct?: number | null; scoreTolerancePct?: number | null; breakeven?: boolean; noTrailing?: boolean; noCooldown?: boolean }
export function parseUpdate(b: unknown): UpdateInput {
  const issues: Issue[] = []
  if (!isObj(b)) return invalid([{ path: '', message: 'body must be a JSON object' }])
  const out: UpdateInput = {}
  if (b.name !== undefined) out.name = name(b.name, issues)
  if (b.capital !== undefined) out.capital = capital(b.capital, issues)
  if (b.breakeven !== undefined) { if (typeof b.breakeven !== 'boolean') issues.push({ path: 'breakeven', message: 'must be a boolean' }); else out.breakeven = b.breakeven }
  if (b.noTrailing !== undefined) { if (typeof b.noTrailing !== 'boolean') issues.push({ path: 'noTrailing', message: 'must be a boolean' }); else out.noTrailing = b.noTrailing }
  if (b.noCooldown !== undefined) { if (typeof b.noCooldown !== 'boolean') issues.push({ path: 'noCooldown', message: 'must be a boolean' }); else out.noCooldown = b.noCooldown }
  if (b.takeProfitPct !== undefined) {
    if (b.takeProfitPct === null) out.takeProfitPct = null
    else out.takeProfitPct = takeProfitPct(b.takeProfitPct, issues)
  }
  if (b.scoreTolerancePct !== undefined) {
    if (b.scoreTolerancePct === null) out.scoreTolerancePct = null
    else out.scoreTolerancePct = scoreTolerancePct(b.scoreTolerancePct, issues)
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

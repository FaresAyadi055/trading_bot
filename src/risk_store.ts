// Global risk settings shared by every bot. Persisted in `meta` and applied to `P.risk` at boot / on save.
// The stop is a single ATR multiple for both the initial and the resting hard stop (they must match, otherwise
// the resting stop silently stays at the old distance); the take-profit is a single ATR multiple above each fill.
import { getMeta, setMeta } from './db'
import { P } from './params'

/** Every value is on a 0.5 ATR grid. */
export const RISK_STEP = 0.5
export const RISK_MIN = 0.5
export const RISK_MAX = 20

export interface RiskConfig { stopAtr: number; tpAtr: number }

const STOP_KEY = 'risk_stop_atr'
const TP_KEY = 'risk_tp_atr'

/** Round to the 0.5 ATR grid, then clamp. */
export function quantizeAtr(v: number): number {
  return Math.max(RISK_MIN, Math.min(RISK_MAX, Math.round(v / RISK_STEP) * RISK_STEP))
}

function stored(key: string, fallback: number): number {
  const raw = Number(getMeta(key))
  return Number.isFinite(raw) && raw > 0 ? quantizeAtr(raw) : quantizeAtr(fallback)
}

/** Load the persisted settings into `P.risk` (called once at boot). Returns the applied values. */
export function applyRiskSettings(): RiskConfig {
  const stopAtr = stored(STOP_KEY, P.risk.stopAtr)
  const tpAtr = stored(TP_KEY, P.risk.tpAtr)
  P.risk.stopAtr = stopAtr
  P.risk.hardStopAtr = stopAtr
  P.risk.tpAtr = tpAtr
  return { stopAtr, tpAtr }
}

/** Current values (already applied to `P.risk`). */
export function riskConfig(): RiskConfig {
  return { stopAtr: P.risk.stopAtr, tpAtr: P.risk.tpAtr }
}

/** Persist and apply new values. Both are quantized to the 0.5 ATR grid. */
export function setRiskConfig(stopAtr: number, tpAtr: number): RiskConfig {
  const stop = quantizeAtr(stopAtr)
  const tp = quantizeAtr(tpAtr)
  setMeta(STOP_KEY, String(stop))
  setMeta(TP_KEY, String(tp))
  P.risk.stopAtr = stop
  P.risk.hardStopAtr = stop
  P.risk.tpAtr = tp
  return { stopAtr: stop, tpAtr: tp }
}

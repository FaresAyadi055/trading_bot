// Runtime-editable settings that are NOT part of the locked strategy constants (src/params.ts).
// Everything here is gated to MODE=test: live mode keeps the compiled-in configuration.
import { config } from './config'
import { db, getMeta, setMeta } from './db'
import { HttpError } from './validate'

const GLOBAL_MIN_SCORE = 'score_min_test'

/**
 * MODE=test only: one minimum score applied to every bot and asset, replacing the per-regime value of
 * `effectiveMinScore()`. `null` means "not set" (regime table applies) or live mode (the knob does not exist there).
 */
export function getGlobalMinScore(): number | null {
  if (config.mode !== 'test') return null
  const raw = getMeta(GLOBAL_MIN_SCORE)
  if (raw == null || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : null
}

/** Store (or clear with `null`) the test-only global minimum score. Returns the value now in effect. */
export function setGlobalMinScore(v: number | null): number | null {
  if (config.mode !== 'test') throw new HttpError(400, 'global_score_threshold_is_test_mode_only')
  if (v == null) {
    db.query('DELETE FROM meta WHERE key=?').run(GLOBAL_MIN_SCORE)
    return null
  }
  const n = Math.max(0, Math.min(1, v))
  setMeta(GLOBAL_MIN_SCORE, String(n))
  return n
}

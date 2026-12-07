/**
 * Process entry point (`bun run start` / `bun run dev`). MODE=dual hands over to the supervisor (src/dual.ts, which
 * starts a live and a paper engine as child processes); MODE=live / MODE=test run the engine itself (src/index.ts).
 * The branch has to happen before either module loads: the engine opens its database as soon as it is imported.
 */
const mode = (process.env.MODE ?? '').trim().toLowerCase()
const entry = mode === 'dual' ? await import('./dual') : await import('./index')
export default entry.default

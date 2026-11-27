// Bun evaluates src/config.ts once per `bun test` process, so the environment must be identical no matter
// which test file imports it first. Set the shared test flags here, before any test file runs.
process.env.DB_PATH = ':memory:'
process.env.ACCESS_TOKEN = 'test-token'
process.env.MODE = 'test'
process.env.NO_EXCHANGE = '1'
process.env.NO_WORKER = '1'

// The security suite relies on these exact values; another suite importing config first must not win.
process.env.TRUST_PROXY = '1'
process.env.FORCE_HTTPS = '1'
process.env.AUTH_RATE_LIMIT_MAX = '3'
process.env.AUTH_RATE_LIMIT_WINDOW_SECONDS = '60'
process.env.AUTH_RATE_LIMIT_BLOCK_SECONDS = '60'
process.env.API_RATE_LIMIT_MAX = '1000'
process.env.API_RATE_LIMIT_WINDOW_SECONDS = '60'

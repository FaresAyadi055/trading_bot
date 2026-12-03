// Cloudflare Tunnel supervisor.
//
// TUNNEL=true is the only setting needed: the app starts a temporary quick tunnel on boot and
// sends its public URL to Telegram once it is up. `bun run tunnel` runs the same thing standalone.
//
// The tunnel is supervised: when cloudflared exits (crash, network change, edge eviction) it is
// restarted with exponential back-off. A quick tunnel gets a NEW random hostname on every start,
// so the previous link dies with the process; the Telegram message therefore names the new URL and
// the dead one. A named tunnel keeps its stable hostname, so a restart is logged but not re-sent.
import { existsSync, readFileSync } from 'node:fs'
import { config } from './config'

export type TunnelState = 'starting' | 'up' | 'down' | 'stopped'

export interface TunnelStatus {
  state: TunnelState
  /** Public URL of the current cloudflared process, once it has printed one. */
  url: string | null
  /** Automatic restarts since the supervisor started. */
  restarts: number
  /** Exit code of the most recently exited cloudflared process. */
  lastExitCode: number | null
  /** Last ERR/FTL line cloudflared printed (why the tunnel went down). */
  lastError: string | null
}

export interface Tunnel extends TunnelStatus {
  /** The current child process (null while waiting for a restart, or after stop()). */
  readonly child: ReturnType<typeof Bun.spawn> | null
  /** Resolves when the supervisor stops; the value is the last cloudflared exit code. */
  readonly done: Promise<number>
  stop(): void
}

declare global { var __tbTunnel: Tunnel | undefined }

/** Extract the quick-tunnel hostname cloudflared prints on startup. */
export function quickTunnelUrl(text: string): string | null {
  return /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.exec(text)?.[0] ?? null
}

/**
 * Exponential back-off: 1s, 2s, 4s, … capped at one minute after a stable run. While the tunnel keeps
 * failing before it has been up for `STABLE_MS`, the cap is five minutes: quick tunnels are rate-limited
 * per IP, so a 1-minute crash loop creates links faster than Cloudflare will hand them out.
 */
export function restartDelay(attempt: number, stable = true): number {
  const base = Math.min(60_000, 1000 * 2 ** Math.max(0, Math.min(attempt - 1, 6)))
  return stable ? base : Math.min(5 * 60_000, base * 5)
}
/** A run this long resets the back-off; shorter runs are treated as an unstable tunnel. */
const STABLE_MS = 10 * 60_000

async function sendTelegram(text: string) {
  if (!config.tunnelNotify) {
    console.log('[tunnel] TUNNEL_NOTIFY=false: message not sent')
    return
  }
  if (!config.telegramToken || !config.telegramChatId) {
    console.log('[tunnel] Telegram not configured (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID): message not sent')
    return
  }
  try {
    const r = await fetch(`https://api.telegram.org/bot${config.telegramToken}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: config.telegramChatId, text: text.slice(0, 4000), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(10_000),
    })
    if (r.ok) console.log('[tunnel] Telegram message sent')
    else console.warn(`[tunnel] Telegram rejected the message (HTTP ${r.status})`)
  } catch (e) {
    console.warn(`[tunnel] Telegram send failed: ${e instanceof Error ? e.message : e}`)
  }
}

/** The URL changed (or this is the first one): tell the user, and name the dead link when there is one. */
export function tunnelUrlMessage(url: string, previous: string | null): string {
  return previous
    ? `🛰️ Tunnel restarted — new URL\n${url}\n\nThe previous link no longer works:\n${previous}\n\nlocal: ${config.baseUrl}`
    : `🛰️ Tunnel active\n${url}\nlocal: ${config.baseUrl}`
}

function sendUrl(url: string, previous: string | null) {
  return sendTelegram(tunnelUrlMessage(url, previous))
}

class Supervisor implements Tunnel {
  private current: ReturnType<typeof Bun.spawn> | null = null
  private currentUrl: string | null = null
  private currentState: TunnelState = 'starting'
  private restartCount = 0
  private exitCode: number | null = null
  /** Last ERR/FTL line from the running (or most recently exited) cloudflared. */
  private errorText: string | null = null
  /** Last URL we announced in this process; used to tell a new link from a reconnect. */
  private lastSentUrl: string | null = null
  /** When the current process first printed its URL (used to reset the back-off only after a stable run). */
  private upAt: number | null = null
  private downAlerted = false
  private stopped = false
  private wake: (() => void) | null = null
  private resolveDone!: (code: number) => void
  readonly done: Promise<number>

  constructor(
    private readonly opts: {
      echo: boolean
      quick: boolean
      namedUrl: string | null
      args: string[]
    },
  ) {
    this.done = new Promise((resolve) => { this.resolveDone = resolve })
  }

  get child() { return this.current }
  get url() { return this.currentUrl }
  get state() { return this.currentState }
  get restarts() { return this.restartCount }
  get lastExitCode() { return this.exitCode }
  get lastError() { return this.errorText }

  start() { void this.run() }

  stop() {
    if (this.stopped) return
    this.stopped = true
    try { this.current?.kill('SIGTERM') } catch { /* already exited */ }
    this.wake?.() // interrupt the restart back-off
  }

  /** Interruptible sleep: stop() must not wait out a 60s back-off. */
  private wait(ms: number) {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => { this.wake = null; resolve() }, ms)
      this.wake = () => { clearTimeout(timer); this.wake = null; resolve() }
    })
  }

  private async run() {
    let attempt = 0
    while (!this.stopped) {
      const code = await this.runOnce((url) => {
        this.currentUrl = url
        this.currentState = 'up'
        this.upAt = Date.now()
        const wasDown = this.downAlerted
        this.downAlerted = false

        const previous = this.lastSentUrl
        if (previous === url) {
          // Named tunnel, or the same quick URL after a reconnect: the old link still works.
          console.log(`[tunnel] reconnected with the same URL: ${url}`)
          if (wasDown) void sendTelegram(`🛰️ Tunnel back up\n${url}\nlocal: ${config.baseUrl}`)
          return
        }
        this.lastSentUrl = url
        console.log(`[tunnel] public URL: ${url}`)
        void sendUrl(url, previous)
      })

      // A tunnel that dies within 10 minutes is a crash loop: keep backing off instead of resetting
      // to 1s and asking Cloudflare for a new quick-tunnel hostname every minute.
      const stable = this.upAt !== null && Date.now() - this.upAt >= STABLE_MS
      this.upAt = null
      if (stable) attempt = 0

      this.exitCode = code
      this.current = null
      this.currentUrl = null
      if (this.stopped) break

      this.currentState = 'down'
      this.restartCount++
      attempt++
      if (attempt >= 3 && !this.downAlerted) {
        this.downAlerted = true
        const why = this.errorText ? `\nLast error: ${this.errorText}` : ''
        void sendTelegram(`❗ Tunnel down\ncloudflared exited (code ${code}) and could not be reached again.${why}\nThe app keeps retrying and will announce the URL when it reconnects.`)
      }
      const delay = restartDelay(attempt, stable)
      console.warn(`[tunnel] cloudflared exited (code ${code}); restarting in ${Math.round(delay / 1000)}s (attempt ${attempt})`)
      if (this.errorText) console.warn(`[tunnel] last error: ${this.errorText}`)
      await this.wait(delay)
    }

    this.currentState = 'stopped'
    if (globalThis.__tbTunnel === this) globalThis.__tbTunnel = undefined
    this.resolveDone(this.exitCode ?? 0)
  }

  /** Run one cloudflared process to completion; `onUrl` fires once when its public URL is known. */
  private async runOnce(onUrl: (url: string) => void): Promise<number> {
    this.errorText = null
    let child: ReturnType<typeof Bun.spawn>
    try {
      child = Bun.spawn([config.cloudflaredBin, ...this.opts.args], { stdin: 'inherit', stdout: 'pipe', stderr: 'pipe' })
    } catch (e) {
      this.errorText = `could not start ${config.cloudflaredBin}: ${e instanceof Error ? e.message : e}`
      console.error(`[tunnel] ${this.errorText}`)
      console.error('[tunnel] install cloudflared: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/')
      this.stopped = true // a missing binary will not fix itself: do not spin
      return 1
    }

    this.current = child
    this.currentState = 'starting'

    let seen = false
    let scan = ''
    const onOutput = (text: string) => {
      scan = (scan + text).slice(-4000)
      // Keep the reason for a failure, so the restart log / Telegram / status can show it.
      for (const line of text.split('\n')) {
        if (/\b(ERR|FTL)\b/.test(line)) this.errorText = line.trim().slice(0, 400)
      }
      if (seen) return
      let url: string | null = null
      if (this.opts.quick) url = quickTunnelUrl(scan)
      else if (this.opts.namedUrl && /Registered tunnel connection/i.test(scan)) url = this.opts.namedUrl
      if (url) { seen = true; onUrl(url) }
    }

    const pump = async (stream: ReadableStream<Uint8Array> | undefined, out: { write(s: string): unknown }) => {
      if (!stream) return
      const dec = new TextDecoder()
      const reader = stream.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          const text = dec.decode(value, { stream: true })
          if (this.opts.echo) out.write(text)
          else if (/\b(ERR|FTL)\b/.test(text)) process.stderr.write(text)
          onOutput(text)
        }
      } catch { /* stream closed */ }
    }

    const pumps = [
      pump(child.stdout as ReadableStream<Uint8Array>, process.stdout),
      pump(child.stderr as ReadableStream<Uint8Array>, process.stderr),
    ]
    const code = await child.exited
    await Promise.allSettled(pumps)
    return code ?? 0
  }
}

/**
 * Start the supervisor (or return the one that survived a `bun --hot` reload). Returns null when
 * the tunnel is disabled or a named tunnel is requested without its config file.
 */
export function startTunnel(opts: { echo?: boolean } = {}): Tunnel | null {
  if (!config.tunnel) return null
  if (globalThis.__tbTunnel) return globalThis.__tbTunnel // survives `bun --hot` reloads

  const localUrl = `http://${config.host === '0.0.0.0' || config.host === '::' || config.host === '[::]' ? '127.0.0.1' : config.host}:${config.port}`
  let args: string[]
  let namedUrl: string | null = null
  if (config.tunnelQuick) {
    args = ['tunnel', '--no-autoupdate', '--url', localUrl]
  } else {
    if (!existsSync(config.tunnelConfig)) {
      console.error(`[tunnel] ${config.tunnelConfig} not found; remove TUNNEL_QUICK=false to use the temporary URL.`)
      return null
    }
    // The first ingress hostname is the public dashboard URL (the last rule is the 404 catch-all).
    const hostname = /^\s*-\s*hostname:\s*(\S+)/m.exec(readFileSync(config.tunnelConfig, 'utf8'))?.[1]
    namedUrl = hostname ? `https://${hostname}` : null
    args = ['tunnel', '--no-autoupdate', '--config', config.tunnelConfig, 'run']
  }

  console.log(`[tunnel] starting ${config.tunnelQuick ? 'quick tunnel' : 'named tunnel'} → ${localUrl}`)
  const supervisor = new Supervisor({ echo: !!opts.echo, quick: config.tunnelQuick, namedUrl, args })
  globalThis.__tbTunnel = supervisor
  supervisor.start()
  return supervisor
}

/** Current supervisor state, for `/api/status` (null when the tunnel is not running). */
export function tunnelStatus(): TunnelStatus | null {
  const t = globalThis.__tbTunnel
  if (!t) return null
  return { state: t.state, url: t.url, restarts: t.restarts, lastExitCode: t.lastExitCode, lastError: t.lastError }
}

/** Stop the running tunnel (used on shutdown). Safe to call when none is running. */
export function stopTunnel() {
  const t = globalThis.__tbTunnel
  globalThis.__tbTunnel = undefined
  t?.stop()
}

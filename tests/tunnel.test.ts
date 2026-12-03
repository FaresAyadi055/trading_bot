// Tunnel supervisor helpers (no cloudflared process is spawned here).
import { describe, expect, test } from 'bun:test'
import { quickTunnelUrl, restartDelay, startTunnel, tunnelStatus, tunnelUrlMessage } from '../src/tunnel'

describe('tunnel supervisor', () => {
  test('parses the quick-tunnel URL cloudflared prints', () => {
    expect(quickTunnelUrl('INF |  https://funny-words-here.trycloudflare.com  |')).toBe('https://funny-words-here.trycloudflare.com')
    expect(quickTunnelUrl('ERR Failed to dial a quic connection')).toBeNull()
  })

  test('restart back-off grows and is capped at a minute', () => {
    expect(restartDelay(1)).toBe(1_000)
    expect(restartDelay(2)).toBe(2_000)
    expect(restartDelay(3)).toBe(4_000)
    expect(restartDelay(4)).toBe(8_000)
    expect(restartDelay(10)).toBe(60_000)
    expect(restartDelay(100)).toBe(60_000)
    // Unstable tunnel (never reached the 10-minute stability window): back off to 5 minutes.
    expect(restartDelay(1, false)).toBe(5_000)
    expect(restartDelay(4, false)).toBe(40_000)
    expect(restartDelay(10, false)).toBe(300_000)
    expect(restartDelay(100, false)).toBe(300_000)
  })

  test('nothing is started when TUNNEL is disabled', () => {
    expect(startTunnel()).toBeNull()
    expect(tunnelStatus()).toBeNull()
  })

  test('a restart message names the new URL and the dead one', () => {
    const first = tunnelUrlMessage('https://new.trycloudflare.com', null)
    expect(first).toContain('Tunnel active')
    expect(first).toContain('https://new.trycloudflare.com')

    const restarted = tunnelUrlMessage('https://new.trycloudflare.com', 'https://old.trycloudflare.com')
    expect(restarted).toContain('Tunnel restarted — new URL')
    expect(restarted).toContain('https://new.trycloudflare.com')
    expect(restarted).toContain('no longer works')
    expect(restarted).toContain('https://old.trycloudflare.com')
  })
})

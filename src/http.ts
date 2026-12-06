/**
 * Minimal HTTP layer on top of Bun's native `Bun.serve` contract (`fetch(req, server) => Response`).
 * Replaces Hono: an ordered stack of middleware and routes, a request context, cookies and error handling.
 *
 * Semantics are deliberately the same as the Hono app this replaced:
 *  - layers run in registration order; a route handler ends the chain, so a route registered before a
 *    `use()` is not covered by that middleware (the session endpoint relies on this);
 *  - a middleware wraps everything after it: `await next()` yields the downstream Response (errors included,
 *    they are turned into responses at the layer that threw), and headers set with `c.setHeader` are applied to
 *    the final response whatever produced it (handler, middleware short-circuit, 404 or error);
 *  - HEAD is served by the GET route without a body; an unknown path or method is a 404.
 */

/** The part of Bun's `Server` this app uses: the peer address of a request. */
export interface PeerLookup { requestIP(req: Request): { address: string } | null }

export type Next = () => Promise<Response>
export type Handler = (c: Ctx) => Response | Promise<Response>
export type Middleware = (c: Ctx, next: Next) => Response | Promise<Response>
export type ErrorHandler = (err: unknown, c: Ctx) => Response | Promise<Response>

export interface CookieOptions {
  path?: string
  httpOnly?: boolean
  secure?: boolean
  sameSite?: 'Strict' | 'Lax' | 'None'
  maxAge?: number
  expires?: Date
}

const safeDecode = (s: string): string => { try { return decodeURIComponent(s) } catch { return s } }

function parseCookies(header: string | null): Map<string, string> {
  const out = new Map<string, string>()
  if (!header) return out
  for (const part of header.split(';')) {
    const i = part.indexOf('=')
    if (i <= 0) continue
    const name = part.slice(0, i).trim()
    let value = part.slice(i + 1).trim()
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1)
    if (name && !out.has(name)) out.set(name, safeDecode(value))
  }
  return out
}

function serializeCookie(name: string, value: string, o: CookieOptions): string {
  let s = `${name}=${encodeURIComponent(value)}`
  if (o.maxAge != null) s += `; Max-Age=${Math.floor(o.maxAge)}`
  if (o.path) s += `; Path=${o.path}`
  if (o.expires) s += `; Expires=${o.expires.toUTCString()}`
  if (o.httpOnly) s += '; HttpOnly'
  if (o.secure) s += '; Secure'
  if (o.sameSite) s += `; SameSite=${o.sameSite}`
  return s
}

/** Per-request context: the native Request plus helpers for params, headers, cookies and responses. */
export class Ctx {
  readonly url: URL
  params: Record<string, string> = {}
  /** Set by the auth middleware; read by the routes. */
  auth?: 'bearer' | 'session'
  private cookies?: Map<string, string>
  /** Headers (and cookies) to stamp on whatever response this request ends up with. */
  readonly outHeaders = new Headers()

  constructor(readonly req: Request, private readonly server?: PeerLookup) {
    this.url = new URL(req.url)
  }

  get method(): string { return this.req.method }
  get path(): string { return this.url.pathname }

  /** Peer address, or null for in-process requests (tests) where there is no socket. */
  get remoteAddress(): string | null {
    try { return this.server?.requestIP(this.req)?.address ?? null } catch { return null }
  }

  param(name: string): string { return this.params[name] ?? '' }
  query(name: string): string | undefined { return this.url.searchParams.get(name) ?? undefined }
  /** Request header (case-insensitive). */
  reqHeader(name: string): string | undefined { return this.req.headers.get(name) ?? undefined }
  /** Response header applied to the final response, replacing any value the handler set. */
  setHeader(name: string, value: string) { this.outHeaders.set(name, value) }

  cookie(name: string): string | undefined {
    this.cookies ??= parseCookies(this.req.headers.get('cookie'))
    return this.cookies.get(name)
  }
  setCookie(name: string, value: string, o: CookieOptions = {}) {
    this.outHeaders.append('set-cookie', serializeCookie(name, value, o))
  }
  deleteCookie(name: string, o: Pick<CookieOptions, 'path'> = {}) {
    this.outHeaders.append('set-cookie', serializeCookie(name, '', { maxAge: 0, path: o.path }))
  }

  json(data: unknown, status = 200): Response {
    return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
  }
  redirect(location: string, status = 302): Response {
    return new Response(null, { status, headers: { location } })
  }
  text(body: string, status = 200): Response {
    return new Response(body, { status, headers: { 'content-type': 'text/plain; charset=UTF-8' } })
  }
}

// ---- routing ----------------------------------------------------------------------------------

type Matcher = (path: string) => Record<string, string> | null

/** `*` matches everything, `/x/*` the prefix, `/a/:id/b` exact segments with named params. */
function compile(pattern: string): Matcher {
  if (pattern === '*' || pattern === '/*') return () => ({})
  if (pattern.endsWith('/*')) {
    const base = pattern.slice(0, -2)
    return (p) => (p === base || p.startsWith(base + '/') ? {} : null)
  }
  const want = pattern.split('/')
  const dynamic = want.some((s) => s.startsWith(':'))
  if (!dynamic) return (p) => (p === pattern ? {} : null)
  return (p) => {
    const got = p.split('/')
    if (got.length !== want.length) return null
    const params: Record<string, string> = {}
    for (let i = 0; i < want.length; i++) {
      if (want[i].startsWith(':')) {
        if (!got[i]) return null
        params[want[i].slice(1)] = safeDecode(got[i])
      } else if (want[i] !== got[i]) return null
    }
    return params
  }
}

type Layer =
  | { kind: 'use'; match: Matcher; mw: Middleware }
  | { kind: 'route'; method: string; match: Matcher; handler: Handler }

export class App {
  private readonly layers: Layer[] = []
  private errorHandler: ErrorHandler = (err) => {
    console.error(err)
    return new Response('Internal Server Error', { status: 500, headers: { 'content-type': 'text/plain; charset=UTF-8' } })
  }

  use(pattern: string, mw: Middleware): this { this.layers.push({ kind: 'use', match: compile(pattern), mw }); return this }
  onError(h: ErrorHandler): this { this.errorHandler = h; return this }

  private route(method: string, pattern: string, handler: Handler): this {
    this.layers.push({ kind: 'route', method, match: compile(pattern), handler })
    return this
  }
  get(pattern: string, h: Handler) { return this.route('GET', pattern, h) }
  post(pattern: string, h: Handler) { return this.route('POST', pattern, h) }
  put(pattern: string, h: Handler) { return this.route('PUT', pattern, h) }
  patch(pattern: string, h: Handler) { return this.route('PATCH', pattern, h) }
  delete(pattern: string, h: Handler) { return this.route('DELETE', pattern, h) }

  private async guard(c: Ctx, fn: () => Response | Promise<Response>): Promise<Response> {
    try { return await fn() } catch (err) {
      try { return await this.errorHandler(err, c) } catch (e2) {
        console.error(e2)
        return new Response('Internal Server Error', { status: 500 })
      }
    }
  }

  private dispatch(c: Ctx, from: number): Promise<Response> {
    const path = c.path
    const lookup = c.method === 'HEAD' ? 'GET' : c.method
    for (let i = from; i < this.layers.length; i++) {
      const l = this.layers[i]
      if (l.kind === 'route' && l.method !== lookup) continue
      const params = l.match(path)
      if (!params) continue
      if (l.kind === 'route') {
        c.params = params
        return this.guard(c, () => l.handler(c))
      }
      let called = false
      return this.guard(c, () => l.mw(c, () => {
        if (called) throw new Error('next() called more than once')
        called = true
        return this.dispatch(c, i + 1)
      }))
    }
    return Promise.resolve(c.text('404 Not Found', 404))
  }

  /** `Bun.serve` entry point. Bound as a property so it can be passed around (`export default { fetch: app.fetch }`). */
  fetch = async (req: Request, server?: PeerLookup): Promise<Response> => {
    const c = new Ctx(req, server)
    let res = await this.dispatch(c, 0)
    // Stamp the context headers on the response. A response from `Response.redirect()`-style factories has
    // immutable headers; those are rebuilt, everything else is updated in place (keeps Bun.file streaming).
    const apply = (r: Response) => {
      for (const [k, v] of c.outHeaders) {
        if (k === 'set-cookie') continue
        r.headers.set(k, v)
      }
      for (const v of c.outHeaders.getSetCookie()) r.headers.append('set-cookie', v)
    }
    try { apply(res) } catch {
      res = new Response(res.body, { status: res.status, statusText: res.statusText, headers: new Headers(res.headers) })
      apply(res)
    }
    if (req.method === 'HEAD') return new Response(null, { status: res.status, statusText: res.statusText, headers: res.headers })
    return res
  }

  /** In-process request without a socket (tests, smoke script). Relative paths resolve against http://localhost. */
  request = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (input instanceof Request) return this.fetch(input)
    const url = typeof input === 'string' && input.startsWith('/') ? `http://localhost${input}` : String(input)
    return this.fetch(new Request(url, init))
  }
}

import { blankSecretsIn, holdSecret } from '../blank'
import type { Env } from '../types'

export const USER_AGENT = 'tasty-desk/0.1.0'

export const HOSTS: Record<Exclude<Env, 'mock'>, { api: string; streamer: string }> = {
  production: { api: 'https://api.tastyworks.com', streamer: 'wss://streamer.tastyworks.com' },
  sandbox: { api: 'https://api.cert.tastyworks.com', streamer: 'wss://streamer.cert.tastyworks.com' }
}

export type Query = Record<string, string | number | boolean | (string | number)[] | undefined>

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly errors: { code: string; message: string }[] = [],
    /** true when we cannot know whether a mutating request took effect */
    readonly uncertain = false,
    readonly body?: unknown
  ) {
    super(message)
  }
}

export interface RequestOptions {
  query?: Query
  body?: unknown
  /**
   * The caller made sure a fresh token exists (prepareMutation): use it as is,
   * never await a refresh. Without one the request fails as definitely not
   * sent (`token_not_ready`), so nothing async sits between an order's
   * dispatch claim and the network send (H5).
   */
  prepared?: boolean
}

export interface Transport {
  request<T = any>(method: string, path: string, opts?: RequestOptions): Promise<T>
  /** Fresh OAuth access token (used by the account streamer). */
  accessToken(): Promise<string>
  /** Make sure the next mutation can go out without refreshing the token. */
  prepareMutation?(): Promise<void>
  /** A refusal of the shared login invalidates even accounts that already loaded. */
  readonly loginError?: ApiError | null
  /** Until then tastytrade asked to be left alone (Retry-After of a 429; ms since 1970). */
  readonly retryAt?: number
  close(): void
}

export function buildQuery(q?: Query): string {
  if (!q) return ''
  const parts: string[] = []
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined) continue
    if (Array.isArray(v)) for (const item of v) parts.push(`${encodeURIComponent(k)}[]=${encodeURIComponent(String(item))}`)
    else parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
  }
  return parts.length ? `?${parts.join('&')}` : ''
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** What a Retry-After header asks for, in seconds or as a date; 0 for none. */
function retryAfter(res: Response): number {
  const value = res.headers.get('retry-after')?.trim()
  if (!value) return 0
  return (/^\d+$/.test(value) ? Date.now() + Number(value) * 1000 : Date.parse(value)) || 0
}
const MAX_BACKOFF_MS = 8000
const backoff = (attempt: number) => Math.min(MAX_BACKOFF_MS, 300 * 2 ** attempt) * (0.5 + Math.random())

function parseError(status: number, body: any): ApiError {
  const err = body?.error ?? body
  const errors = Array.isArray(err?.errors)
    ? err.errors.map((e: any) => ({ code: String(e.code ?? ''), message: String(e.message ?? '') }))
    : []
  const message =
    (typeof err?.message === 'string' && err.message) ||
    errors.map((e: { message: string }) => e.message).join('; ') ||
    (typeof body === 'string' && body.trim() ? `HTTP ${status}: ${body.trim().slice(0, 200)}` : `HTTP ${status}`)
  return new ApiError(message, status, typeof err?.code === 'string' ? err.code : undefined, errors, false, body)
}

/** Requests that only read. Everything else is a mutation and is never repeated. */
export const isIdempotent = (method: string) => method === 'GET' || method === 'HEAD'

/** Refresh the access token before a mutation when it has less than this left. */
const MUTATION_TOKEN_MARGIN_MS = 5 * 60_000

/** A read without an answer for this long is asked again on a new connection, and for a while so is every other. */
const QUIET_MS = 3000
const NEW_CONNECTIONS_MS = 60_000

type FetchLike = (input: string, init: RequestInit) => Promise<Response>

/**
 * Real tastytrade HTTP transport with OAuth2 refresh-token handling.
 *
 * Reads (GET) are retried on network errors, 401 (once, with a fresh token),
 * 429 and 5xx. Mutations (POST/PUT/DELETE) are sent exactly once:
 * - the access token is refreshed *before* sending when it is close to expiry,
 *   instead of retrying after a 401;
 * - redirects are not followed (`redirect: 'manual'`), so a 307/308 can never
 *   re-send the body to another URL; a 3xx is reported as an uncertain outcome;
 * - they never use a pooled socket (`keepalive: false`), because Bun's fetch
 *   silently repeats a PUT or DELETE when one closes before an answer;
 * - a network error, a timeout, a 5xx, a 3xx or an unreadable/malformed 2xx
 *   body is flagged `uncertain` so callers reconcile instead of resending.
 *
 * Pooled connections can be dead without being closed (a Wi-Fi or VPN switch):
 * see `read`.
 */
export class HttpTransport implements Transport {
  private token: { value: string; expiresAt: number } | null = null
  private refreshing: Promise<string> | null = null
  private refusal: ApiError | null = null
  retryAt = 0
  private closed = false
  /** Until then reads don't trust pooled connections. */
  private newConnectionsUntil = 0
  private fetchImpl: FetchLike

  constructor(
    private env: Exclude<Env, 'mock'>,
    private creds: { clientSecret: string; refreshToken: string },
    private onLoginRefused: (e: ApiError) => void,
    opts: { fetch?: FetchLike; base?: string } = {}
  ) {
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init))
    // An error can repeat the request it answers: see `hide` and blank.ts.
    holdSecret('client secret', creds.clientSecret)
    holdSecret('refresh token', creds.refreshToken)
    if (opts.base) this.baseOverride = opts.base
  }

  private baseOverride?: string

  get base() {
    return this.baseOverride ?? HOSTS[this.env].api
  }

  /**
   * Wait before asking again after a 429 or 5xx. False when tastytrade asked
   * for a longer wait than that: asking sooner would only make it longer.
   */
  private async pause(status: number, attempt: number): Promise<boolean> {
    const asked = status === 429 ? this.retryAt - Date.now() : 0
    if (asked > MAX_BACKOFF_MS) return false
    await sleep(Math.max(asked, backoff(attempt)))
    return true
  }

  close() {
    this.closed = true
  }

  get loginError() {
    return this.refusal
  }

  async accessToken(force = false, marginMs = 60_000): Promise<string> {
    if (this.refusal) throw this.refusal
    if (!force && this.token && this.token.expiresAt - Date.now() > marginMs) return this.token.value
    if (!this.refreshing) {
      this.refreshing = this.refresh().finally(() => {
        this.refreshing = null
      })
    }
    return this.refreshing
  }

  async prepareMutation(): Promise<void> {
    await this.accessToken(false, MUTATION_TOKEN_MARGIN_MS)
  }

  /** The current token if it has at least `marginMs` left, synchronously. */
  private readyToken(marginMs: number): string | undefined {
    return this.token && this.token.expiresAt - Date.now() > marginMs ? this.token.value : undefined
  }

  /**
   * What an error answer said, without the secrets this transport sends: the
   * login, its current token and the token of that very request. tastytrade
   * words its errors itself and one can repeat the request, and an error's
   * text is saved with the order and shown later, when nothing remembers the
   * token any more. Only the place of a secret changes: the rest of the text,
   * the status and the code stay as they came.
   */
  private hide<T>(said: T, token?: string): T {
    holdSecret('client secret', this.creds.clientSecret)
    holdSecret('refresh token', this.creds.refreshToken)
    holdSecret('access token', this.token?.value)
    holdSecret('access token', token)
    return blankSecretsIn(said)
  }

  private onAuthError(err: ApiError) {
    // Temporary failures belong to the request. The next read or heartbeat
    // can refresh again. Only a refused login needs a new set of credentials.
    if (err.status !== 400 && err.status !== 401) return
    this.token = null
    this.refusal = err
    this.onLoginRefused(err)
  }

  /**
   * One read. A connection that says nothing may be dead, or tastytrade is
   * slow: ask again on a new connection, and still take the slow answer if it
   * comes first. Answered means with the whole body.
   */
  private async read(url: string, init: RequestInit): Promise<{ res: Response; text: string }> {
    const over = new AbortController()
    const ask = async (more: RequestInit = {}) => {
      const res = await this.fetchImpl(url, { ...init, ...more, signal: AbortSignal.any([over.signal, AbortSignal.timeout(15_000)]) })
      // Reading the body can fail too (connection reset mid-response), or never end.
      return { res, text: await res.text() }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      if (Date.now() < this.newConnectionsUntil) return await ask({ keepalive: false })
      const first = ask()
      const quick = await Promise.race([first, new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), QUIET_MS)))])
      if (quick) return quick
      this.newConnectionsUntil = Date.now() + NEW_CONNECTIONS_MS
      // The first request decides, whatever comes of it, as if it were the only
      // one. The others count only with an answer, not with a "try again".
      return await Promise.race([first, this.askAgain(ask, init, over.signal).then((x) => x ?? first)])
    } finally {
      clearTimeout(timer)
      over.abort()
    }
  }

  /** The extra read of `read`: up to three tries on new connections, until one is answered. Undefined if none was. */
  private async askAgain(ask: (more: RequestInit) => Promise<{ res: Response; text: string }>, init: RequestInit, over: AbortSignal) {
    let headers = init.headers
    let renewed = false
    for (let attempt = 0; attempt < 3 && !over.aborted && !this.closed; attempt++) {
      const x = await ask({ keepalive: false, headers }).catch(() => undefined)
      const status = x?.res.status ?? 0
      if (x && status !== 401 && status !== 429 && status < 500) return x
      if (x && status === 429) this.retryAt = Math.max(this.retryAt, retryAfter(x.res))
      if (over.aborted) return
      if (status === 401) {
        if (renewed) return
        renewed = true
        const token = await this.accessToken(true).catch(() => undefined)
        if (!token) return
        headers = { ...(headers as Record<string, string>), Authorization: `Bearer ${token}` }
      } else if (attempt === 2 || !(await this.pause(status, attempt))) return
    }
  }

  private async refresh(): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      let res: Response
      let body: any
      try {
        res = await this.fetchImpl(`${this.base}/oauth/token`, {
          method: 'POST',
          headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            grant_type: 'refresh_token',
            refresh_token: this.creds.refreshToken,
            client_secret: this.creds.clientSecret
          }),
          redirect: 'manual',
          // Rare, and every request waits for it: never on a connection that may be dead.
          keepalive: false,
          signal: AbortSignal.timeout(15_000)
        })
        if (res.status === 429) this.retryAt = Math.max(this.retryAt, retryAfter(res))
        body = await res.json().catch(() => ({}))
      } catch (e) {
        if (attempt < 3 && !this.closed) {
          await sleep(backoff(attempt))
          continue
        }
        throw new ApiError(`Token refresh failed: ${this.hide((e as Error).message)}`, 0)
      }
      if (res.ok && typeof body?.access_token === 'string' && body.access_token) {
        holdSecret('access token', body.access_token)
        const ttl = Number(body.expires_in ?? 900) * 1000
        this.token = { value: body.access_token, expiresAt: Date.now() + (Number.isFinite(ttl) && ttl > 0 ? ttl : 900_000) }
        return body.access_token
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 3 && !this.closed && (await this.pause(res.status, attempt))) continue
      body = this.hide(body)
      // 400/401 here means the refresh token or secret is bad. Do not loop:
      // repeated failed logins get the IP blocked for hours.
      let err = parseError(res.status, body)
      if (res.status === 400 || res.status === 401) {
        const said = err
        const description = body?.error_description
        if (typeof description === 'string' && description.trim()) said.message = description.trim()
        err = new ApiError(`tastytrade refused the stored login (${said.message}). Run \`tdsrv login\` on the server.`, said.status, said.code, said.errors, false, said.body)
        err.cause = said
      }
      this.onAuthError(err)
      throw err
    }
  }

  async request<T = any>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const idempotent = isIdempotent(method)
    let authRetried = false
    for (let attempt = 0; ; attempt++) {
      // A mutation never gets a second chance after a 401, so make sure the
      // token it carries has minutes to live rather than seconds. A prepared
      // mutation never waits for one: it has it, or it is not sent.
      let token: string
      if (opts.prepared) {
        const ready = this.readyToken(60_000)
        if (!ready) throw new ApiError('The tastytrade session token was not ready, so nothing was sent', 0, 'token_not_ready', [], false)
        token = ready
      } else token = await this.accessToken(false, idempotent ? 60_000 : MUTATION_TOKEN_MARGIN_MS)
      let res: Response
      let text: string
      try {
        const url = `${this.base}${path}${buildQuery(opts.query)}`
        const init: RequestInit = {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            'User-Agent': USER_AGENT,
            Accept: 'application/json',
            ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {})
          },
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
          redirect: 'manual'
        }
        if (idempotent) ({ res, text } = await this.read(url, init))
        else {
          // Bun repeats a PUT or DELETE by itself when the pooled socket it used
          // closes before an answer. A mutation gets a connection of its own.
          res = await this.fetchImpl(url, { ...init, keepalive: false, signal: AbortSignal.timeout(20_000) })
          text = await res.text()
        }
      } catch (e) {
        // The extra read may have been told to wait while this one got no answer.
        const limited = idempotent && this.retryAt > Date.now()
        if (idempotent && attempt < 3 && !this.closed && (await this.pause(limited ? 429 : 0, attempt))) continue
        if (limited) throw new ApiError(`Too many requests: tastytrade asked for a wait, ${Math.ceil((this.retryAt - Date.now()) / 1000)} more seconds`, 429)
        throw new ApiError(`Network error: ${this.hide((e as Error).message, token)}`, 0, 'network', [], !idempotent)
      }
      if (res.status === 429) this.retryAt = Math.max(this.retryAt, retryAfter(res))
      if (res.status >= 300 && res.status < 400) {
        // Never follow: a 307/308 would re-send a mutation's body.
        throw new ApiError(`Unexpected redirect (HTTP ${res.status}) from ${path}`, res.status, 'redirect', [], !idempotent)
      }
      if (res.status === 401 && idempotent && !authRetried) {
        // Token rejected before processing; safe to retry a read once with a fresh token.
        authRetried = true
        await this.accessToken(true)
        attempt--
        continue
      }
      let body: any = undefined
      let malformed = false
      if (text) {
        try {
          body = JSON.parse(text)
        } catch {
          malformed = true
          body = text
        }
      }
      if (res.ok) {
        if (malformed || (body !== undefined && (typeof body !== 'object' || body === null))) {
          // 2xx with a body we cannot read: for a mutation we do not know what happened.
          if (idempotent && attempt < 3 && !this.closed) {
            await sleep(backoff(attempt))
            continue
          }
          throw new ApiError(`Malformed response from ${path}`, res.status, 'malformed_response', [], !idempotent, this.hide(text, token).slice(0, 500))
        }
        return body as T
      }
      if (idempotent && (res.status === 429 || res.status >= 500) && attempt < 4 && !this.closed && (await this.pause(res.status, attempt))) continue
      body = this.hide(body, token)
      const err = parseError(res.status, body)
      if (!idempotent && (res.status >= 500 || res.status === 408))
        throw new ApiError(err.message, err.status, err.code, err.errors, true, body)
      throw err
    }
  }
}

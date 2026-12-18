import type { Env } from '@shared/types'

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

export interface Transport {
  request<T = any>(method: string, path: string, opts?: { query?: Query; body?: unknown }): Promise<T>
  /** Fresh OAuth access token (used by the account streamer). */
  accessToken(): Promise<string>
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
const backoff = (attempt: number) => Math.min(8000, 300 * 2 ** attempt) * (0.5 + Math.random())

function parseError(status: number, body: any): ApiError {
  const err = body?.error ?? body
  const errors = Array.isArray(err?.errors)
    ? err.errors.map((e: any) => ({ code: String(e.code ?? ''), message: String(e.message ?? '') }))
    : []
  const message =
    (typeof err?.message === 'string' && err.message) ||
    errors.map((e: { message: string }) => e.message).join('; ') ||
    `HTTP ${status}`
  return new ApiError(message, status, typeof err?.code === 'string' ? err.code : undefined, errors, false, body)
}

/**
 * Real tastytrade HTTP transport with OAuth2 refresh-token handling.
 * Never retries a mutating request automatically: order placement is not
 * idempotent. Uncertain outcomes are flagged so callers can verify.
 */
export class HttpTransport implements Transport {
  private token: { value: string; expiresAt: number } | null = null
  private refreshing: Promise<string> | null = null
  private closed = false

  constructor(
    private env: Exclude<Env, 'mock'>,
    private creds: { clientSecret: string; refreshToken: string },
    private onAuthError: (e: Error) => void
  ) {}

  get base() {
    return HOSTS[this.env].api
  }

  close() {
    this.closed = true
  }

  async accessToken(force = false): Promise<string> {
    if (!force && this.token && this.token.expiresAt - Date.now() > 60_000) return this.token.value
    if (!this.refreshing) {
      this.refreshing = this.refresh().finally(() => {
        this.refreshing = null
      })
    }
    return this.refreshing
  }

  private async refresh(): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      let res: Response
      try {
        res = await fetch(`${this.base}/oauth/token`, {
          method: 'POST',
          headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            grant_type: 'refresh_token',
            refresh_token: this.creds.refreshToken,
            client_secret: this.creds.clientSecret
          }),
          signal: AbortSignal.timeout(15_000)
        })
      } catch (e) {
        if (attempt < 3 && !this.closed) {
          await sleep(backoff(attempt))
          continue
        }
        throw new ApiError(`Token refresh failed: ${(e as Error).message}`, 0)
      }
      const body = await res.json().catch(() => ({}))
      if (res.ok && body.access_token) {
        const ttl = Number(body.expires_in ?? 900) * 1000
        this.token = { value: body.access_token, expiresAt: Date.now() + ttl }
        return body.access_token
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 3 && !this.closed) {
        await sleep(backoff(attempt))
        continue
      }
      // 400/401 here means the refresh token or secret is bad. Do not loop:
      // repeated failed logins get the IP blocked for hours.
      const err = parseError(res.status, body)
      this.onAuthError(err)
      throw err
    }
  }

  async request<T = any>(method: string, path: string, opts: { query?: Query; body?: unknown } = {}): Promise<T> {
    const idempotent = method === 'GET'
    let authRetried = false
    for (let attempt = 0; ; attempt++) {
      const token = await this.accessToken()
      let res: Response
      try {
        res = await fetch(`${this.base}${path}${buildQuery(opts.query)}`, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            'User-Agent': USER_AGENT,
            Accept: 'application/json',
            ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {})
          },
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
          signal: AbortSignal.timeout(idempotent ? 15_000 : 20_000)
        })
      } catch (e) {
        if (idempotent && attempt < 3 && !this.closed) {
          await sleep(backoff(attempt))
          continue
        }
        throw new ApiError(`Network error: ${(e as Error).message}`, 0, 'network', [], !idempotent)
      }
      if (res.status === 401 && !authRetried) {
        // Token rejected before processing; safe to retry once with a fresh token.
        authRetried = true
        await this.accessToken(true)
        attempt--
        continue
      }
      const text = await res.text()
      let body: any = undefined
      try {
        body = text ? JSON.parse(text) : undefined
      } catch {
        body = text
      }
      if (res.ok) return body as T
      if (idempotent && (res.status === 429 || res.status >= 500) && attempt < 4 && !this.closed) {
        await sleep(backoff(attempt))
        continue
      }
      const err = parseError(res.status, body)
      if (!idempotent && res.status >= 500)
        throw new ApiError(err.message, err.status, err.code, err.errors, true, body)
      throw err
    }
  }
}

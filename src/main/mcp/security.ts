import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

// Request checks for the local MCP endpoint. Pure functions so they can be unit tested.

export function generateToken(): string {
  return randomBytes(32).toString('base64url')
}

/**
 * Constant-time bearer check. Both sides are hashed first so the comparison
 * length does not depend on the token and timingSafeEqual never throws.
 */
export function checkBearer(header: string | string[] | undefined, token: string | null | undefined): boolean {
  if (!token || typeof header !== 'string') return false
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header)
  if (!m) return false
  const a = createHash('sha256').update(m[1]).digest()
  const b = createHash('sha256').update(token).digest()
  return timingSafeEqual(a, b)
}

/** Only 127.0.0.1:<port> and localhost:<port> are accepted (DNS-rebinding defence). */
export function checkHost(host: string | string[] | undefined, port: number): boolean {
  if (typeof host !== 'string') return false
  const h = host.trim().toLowerCase()
  return h === `127.0.0.1:${port}` || h === `localhost:${port}`
}

/** Requests without an Origin are fine (CLI agents). Browsers must be same-origin. */
export function checkOrigin(origin: string | string[] | undefined, port: number): boolean {
  if (origin === undefined) return true
  if (typeof origin !== 'string') return false
  const o = origin.trim().toLowerCase()
  return o === `http://127.0.0.1:${port}` || o === `http://localhost:${port}`
}

export interface GateResult {
  status: number
  message: string
}

/** Header gate run before any MCP handling. Returns null when the request may proceed. */
export function gateRequest(
  req: { method?: string; url?: string; headers: Record<string, string | string[] | undefined> },
  port: number,
  token: string | null
): GateResult | null {
  if (!checkHost(req.headers.host, port)) return { status: 403, message: 'Forbidden host' }
  if (!checkOrigin(req.headers.origin, port)) return { status: 403, message: 'Forbidden origin' }
  const path = (req.url ?? '').split('?')[0]
  if (path !== '/mcp') return { status: 404, message: 'Not found' }
  if (!checkBearer(req.headers.authorization, token)) return { status: 401, message: 'Missing or invalid bearer token' }
  if (req.method !== 'POST') return { status: 405, message: 'Method not allowed' }
  return null
}

export function maskToken(token: string | null | undefined): string | undefined {
  return token ? token.slice(-4) : undefined
}

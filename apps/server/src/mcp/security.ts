import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

// Request checks for the MCP endpoint. Pure functions so they can be unit tested.

export function generateToken(): string {
  return randomBytes(32).toString('base64url')
}

/**
 * Constant-time bearer check. Both sides are hashed first so the comparison
 * length does not depend on the token and timingSafeEqual never throws.
 */
export function checkBearer(header: string | null | undefined, token: string | null | undefined): boolean {
  if (!token || typeof header !== 'string') return false
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header)
  if (!m) return false
  const a = createHash('sha256').update(m[1]).digest()
  const b = createHash('sha256').update(token).digest()
  return timingSafeEqual(a, b)
}

/** Host must be one we serve (DNS-rebinding defence when bound to loopback). */
export function checkHost(host: string | null | undefined, allowed: string[] | null): boolean {
  if (allowed === null) return true
  if (typeof host !== 'string') return false
  return allowed.includes(host.trim().toLowerCase())
}

/** Requests without an Origin are fine (CLI agents). Browsers must come from an allowed origin. */
export function checkOrigin(origin: string | null | undefined, allowed: string[]): boolean {
  if (origin === undefined || origin === null) return true
  return allowed.includes(origin.trim().toLowerCase())
}

/** Host values accepted on a loopback listener. */
export function loopbackHosts(port: number): string[] {
  return [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]
}

export interface GateResult {
  status: number
  message: string
}

export interface GateRequest {
  method: string
  path: string
  host?: string | null
  origin?: string | null
  authorization?: string | null
}

/** Header gate run before any MCP handling. Returns null when the request may proceed. */
export function gateRequest(req: GateRequest, opts: { token: string | null; allowedHosts: string[] | null; allowedOrigins: string[] }): GateResult | null {
  if (!checkHost(req.host, opts.allowedHosts)) return { status: 403, message: 'Forbidden host' }
  if (!checkOrigin(req.origin, opts.allowedOrigins)) return { status: 403, message: 'Forbidden origin' }
  if (req.path !== '/mcp') return { status: 404, message: 'Not found' }
  if (!checkBearer(req.authorization, opts.token)) return { status: 401, message: 'Missing or invalid bearer token' }
  if (req.method !== 'POST') return { status: 405, message: 'Method not allowed' }
  return null
}

export function maskToken(token: string | null | undefined): string | undefined {
  return token ? token.slice(-4) : undefined
}

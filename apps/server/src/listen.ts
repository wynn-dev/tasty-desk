import { isIP } from 'node:net'

// Where the server may listen with or without TLS. Pure so it is unit tested.

export type AddressClass = 'loopback' | 'private' | 'tailnet' | 'any' | 'public' | 'hostname'

function v4(host: string): number[] | null {
  if (isIP(host) !== 4) return null
  return host.split('.').map(Number)
}

function v6Groups(host: string): number[] | null {
  const h = host.replace(/^\[|\]$/g, '').split('%')[0]
  if (isIP(h) !== 6) return null
  const [head, tail] = h.split('::')
  const parse = (s: string | undefined) => (s ? s.split(':').filter(Boolean) : [])
  let hs = parse(head)
  let ts = tail !== undefined ? parse(tail) : []
  // embedded IPv4 (::ffff:1.2.3.4)
  const conv = (arr: string[]) =>
    arr.flatMap((g) => {
      if (g.includes('.')) {
        const b = g.split('.').map(Number)
        return [((b[0] << 8) | b[1]).toString(16), ((b[2] << 8) | b[3]).toString(16)]
      }
      return [g]
    })
  hs = conv(hs)
  ts = conv(ts)
  const fill = tail !== undefined ? 8 - hs.length - ts.length : 0
  return [...hs, ...Array(fill).fill('0'), ...ts].map((g) => parseInt(g, 16))
}

export function classifyHost(hostInput: string): AddressClass {
  const host = hostInput.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback'
  const a = v4(host)
  if (a) {
    if (a.every((x) => x === 0)) return 'any'
    if (a[0] === 127) return 'loopback'
    if (a[0] === 10 || (a[0] === 172 && a[1] >= 16 && a[1] <= 31) || (a[0] === 192 && a[1] === 168)) return 'private'
    if (a[0] === 169 && a[1] === 254) return 'private'
    if (a[0] === 100 && a[1] >= 64 && a[1] <= 127) return 'tailnet' // CGNAT range Tailscale uses
    return 'public'
  }
  const g = v6Groups(host)
  if (g) {
    if (g.every((x) => x === 0)) return 'any'
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return 'loopback'
    if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
      return classifyHost(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`)
    }
    if (g[0] === 0xfd7a && g[1] === 0x115c && g[2] === 0xa1e0) return 'tailnet' // Tailscale ULA
    if ((g[0] & 0xfe00) === 0xfc00) return 'private' // ULA fc00::/7
    if ((g[0] & 0xffc0) === 0xfe80) return 'private' // link-local
    return 'public'
  }
  return 'hostname'
}

export interface ListenInput {
  host: string
  tls: boolean
  allowPrivateHttp: boolean
  insecure: boolean
}

export interface ListenDecision {
  ok: boolean
  scheme: 'http' | 'https'
  addressClass: AddressClass
  /** printed loudly at startup */
  warnings: string[]
  error?: string
}

/**
 * - TLS: any address.
 * - Plain HTTP: loopback always; a private LAN or tailnet address only with
 *   --allow-private-http; anything else (0.0.0.0, a public IP, a hostname we
 *   cannot classify) only with --insecure, and never quietly.
 */
export function checkListen(i: ListenInput): ListenDecision {
  const cls = classifyHost(i.host)
  if (i.tls) return { ok: true, scheme: 'https', addressClass: cls, warnings: [] }
  const base = { scheme: 'http' as const, addressClass: cls }
  if (cls === 'loopback') return { ...base, ok: true, warnings: [] }
  if (cls === 'private' || cls === 'tailnet') {
    if (i.allowPrivateHttp)
      return {
        ...base,
        ok: true,
        warnings: [
          `Plain HTTP on ${cls === 'tailnet' ? 'tailnet' : 'private'} address ${i.host}. Anyone on that network can see the traffic${cls === 'tailnet' ? ' (Tailscale encrypts it in transit)' : ''}.`
        ]
      }
    if (i.insecure) return { ...base, ok: true, warnings: [insecureWarning(i.host)] }
    return {
      ...base,
      ok: false,
      warnings: [],
      error: `Refusing plain HTTP on ${i.host}. Configure TLS, or allow HTTP on a private network or tailnet with --allow-private-http.`
    }
  }
  if (i.insecure) return { ...base, ok: true, warnings: [insecureWarning(i.host)] }
  const what = cls === 'any' ? 'every interface' : cls === 'hostname' ? `hostname ${i.host}` : `public address ${i.host}`
  return {
    ...base,
    ok: false,
    warnings: [],
    error: `Refusing plain HTTP on ${what}. Configure TLS (tls.cert / tls.key), put a TLS reverse proxy in front and listen on 127.0.0.1, or pass --insecure if you really mean it.`
  }
}

function insecureWarning(host: string) {
  return `INSECURE: serving plain HTTP on ${host}. Traffic, including order requests, is unencrypted and can be read or changed by anyone on the path.`
}

/** True when `ip` may set X-Forwarded-* headers. */
export function isTrustedProxy(ip: string, trusted: string[]): boolean {
  const norm = (s: string) => s.replace(/^::ffff:/, '').toLowerCase()
  return trusted.map(norm).includes(norm(ip))
}

/** The client IP, honoring X-Forwarded-For only from a trusted proxy. */
export function clientIp(peer: string, forwardedFor: string | null, trustForwarded: boolean, trusted: string[]): string {
  if (!trustForwarded || !forwardedFor || !isTrustedProxy(peer, trusted)) return peer
  // Rightmost entry not added by a trusted proxy.
  const hops = forwardedFor
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  for (let i = hops.length - 1; i >= 0; i--) if (!isTrustedProxy(hops[i], trusted)) return hops[i]
  return hops[0] ?? peer
}

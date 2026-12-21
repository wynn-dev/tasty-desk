import { normalizeFingerprint } from './crypto'

// Pairing codes and links. `tdsrv pair` prints both, and a QR of the link.

/** Crockford base32: no I, L, O, U, so codes survive being read aloud. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
export const PAIRING_CODE_LENGTH = 10

/** A fresh one-time pairing code, e.g. `7KQ2M-9XD4P` (50 bits). */
export function newPairingCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(PAIRING_CODE_LENGTH))
  let s = ''
  for (const b of bytes) s += ALPHABET[b & 31]
  return `${s.slice(0, 5)}-${s.slice(5)}`
}

/** Canonical form for comparison: uppercase, separators dropped, look-alikes mapped. */
export function normalizePairingCode(input: string): string {
  return input
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
    .replace(/[^0-9A-Z]/g, '')
}

export function isPairingCodeShape(input: string): boolean {
  const n = normalizePairingCode(input)
  return n.length === PAIRING_CODE_LENGTH && [...n].every((c) => ALPHABET.includes(c))
}

export interface PairingLink {
  /** server base URL, e.g. https://desk.example.com or http://100.101.102.103:7420 */
  url: string
  code: string
  /** SHA-256 of a self-signed server certificate to pin (hex) */
  fingerprint?: string
  /** server display name */
  name?: string
}

const SCHEME = 'tastydesk:'

export function formatPairingLink(l: PairingLink): string {
  const q = new URLSearchParams({ url: l.url, code: l.code })
  if (l.fingerprint) q.set('fp', normalizeFingerprint(l.fingerprint))
  if (l.name) q.set('name', l.name)
  return `${SCHEME}//pair?${q.toString()}`
}

/** Parse a pairing link. Throws with a readable message when it is not one. */
export function parsePairingLink(input: string): PairingLink {
  const text = input.trim()
  let u: URL
  try {
    u = new URL(text)
  } catch {
    throw new Error('Not a pairing link')
  }
  if (u.protocol !== SCHEME || (u.host !== 'pair' && u.pathname.replace(/^\/+/, '') !== 'pair')) throw new Error('Not a Tasty Desk pairing link')
  const url = u.searchParams.get('url') ?? ''
  const code = u.searchParams.get('code') ?? ''
  if (!/^https?:\/\//.test(url)) throw new Error('Pairing link has no server URL')
  if (!isPairingCodeShape(code)) throw new Error('Pairing link has no valid code')
  const fp = normalizeFingerprint(u.searchParams.get('fp') ?? '')
  if (fp && fp.length !== 64) throw new Error('Pairing link has a malformed certificate fingerprint')
  return { url: normalizeServerUrl(url), code, fingerprint: fp || undefined, name: u.searchParams.get('name') ?? undefined }
}

/** `host:port` or a full URL -> base URL without trailing slash. Plain hosts default to https. */
export function normalizeServerUrl(input: string): string {
  let s = input.trim()
  if (!/^[a-z]+:\/\//i.test(s)) s = `https://${s}`
  const u = new URL(s)
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Server URL must start with https:// or http://')
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`
}

/** WebSocket URL for a server base URL. */
export function wsUrl(base: string, path: string): string {
  const u = new URL(normalizeServerUrl(base))
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'
  u.pathname = `${u.pathname.replace(/\/+$/, '')}${path}`
  return u.toString()
}

// Device keys and challenge signing with WebCrypto only (Node, Bun, Electron,
// browsers). Devices hold an ECDSA P-256 key pair; the server stores only the
// public key. iOS can keep the private key in the Secure Enclave and plug in
// its own DeviceSigner: Secure Enclave signatures are DER, which the server
// accepts as well as raw r||s.

export interface DeviceSigner {
  /** SubjectPublicKeyInfo DER, base64url */
  publicKey: string
  /** ECDSA P-256 with SHA-256 over `data`; raw r||s (64 bytes) or DER */
  sign(data: Uint8Array): Promise<Uint8Array>
}

const ALG = { name: 'ECDSA', namedCurve: 'P-256' } as const
const SIGN = { name: 'ECDSA', hash: 'SHA-256' } as const
const enc = new TextEncoder()

// ------------------------------------------------------------------ base64url

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const B64_INDEX = new Map([...B64].map((c, i) => [c, i]))

export function toBase64Url(bytes: Uint8Array): string {
  let out = ''
  let i = 0
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63]
  }
  if (i < bytes.length) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8)
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63]
    if (i + 1 < bytes.length) out += B64[(n >> 6) & 63]
  }
  return out
}

export function fromBase64Url(s: string): Uint8Array {
  const clean = s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  if (!/^[A-Za-z0-9_-]*$/.test(clean) || clean.length % 4 === 1) throw new Error('invalid base64url')
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4))
  let o = 0
  for (let i = 0; i < clean.length; i += 4) {
    const a = B64_INDEX.get(clean[i])!
    const b = B64_INDEX.get(clean[i + 1])!
    const c = clean[i + 2] !== undefined ? B64_INDEX.get(clean[i + 2])! : 0
    const d = clean[i + 3] !== undefined ? B64_INDEX.get(clean[i + 3])! : 0
    const n = (a << 18) | (b << 12) | (c << 6) | d
    out[o++] = (n >> 16) & 255
    if (clean[i + 2] !== undefined) out[o++] = (n >> 8) & 255
    if (clean[i + 3] !== undefined) out[o++] = n & 255
  }
  return out.subarray(0, o)
}

export function randomBase64Url(bytes = 32): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)))
}

// ------------------------------------------------------------------ challenge

/**
 * Exactly what a device signs. Binds the signature to this server, this
 * connection's nonce, the purpose (auth or pair), the subject (device id, or
 * the public key when pairing) and, when known, the TLS certificate the
 * client saw, so a relayed signature fails at a server with another cert.
 */
export function challengePayload(p: {
  purpose: 'auth' | 'pair'
  serverId: string
  nonce: string
  subject: string
  tlsFingerprint?: string
}): Uint8Array {
  return enc.encode(
    ['tasty-desk/1', p.purpose, p.serverId, p.nonce, p.subject, normalizeFingerprint(p.tlsFingerprint ?? '')].join('\n')
  )
}

// ------------------------------------------------------------------ keys

export interface DeviceKeyPair {
  /** PKCS#8 DER: keep it secret (desktop: Electron safeStorage; iOS: use the Secure Enclave instead) */
  privateKeyPkcs8: Uint8Array
  /** SubjectPublicKeyInfo DER, base64url */
  publicKey: string
}

export async function generateDeviceKey(): Promise<DeviceKeyPair> {
  const kp = (await crypto.subtle.generateKey(ALG, true, ['sign', 'verify'])) as CryptoKeyPair
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey))
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', kp.publicKey))
  return { privateKeyPkcs8: pkcs8, publicKey: toBase64Url(spki) }
}

/** A signer over a PKCS#8 private key (software key). */
export async function softwareSigner(privateKeyPkcs8: Uint8Array, publicKey: string): Promise<DeviceSigner> {
  const key = await crypto.subtle.importKey('pkcs8', privateKeyPkcs8 as BufferSource, ALG, false, ['sign'])
  return {
    publicKey,
    async sign(data) {
      return new Uint8Array(await crypto.subtle.sign(SIGN, key, data as BufferSource))
    }
  }
}

/** Verify a device signature. Accepts raw r||s (64 bytes) or DER. Never throws. */
export async function verifyDeviceSignature(publicKey: string, data: Uint8Array, signature: Uint8Array): Promise<boolean> {
  try {
    const raw = signature.length === 64 ? signature : derToRaw(signature)
    if (!raw) return false
    const key = await crypto.subtle.importKey('spki', fromBase64Url(publicKey) as BufferSource, ALG, false, ['verify'])
    return await crypto.subtle.verify(SIGN, key, raw as BufferSource, data as BufferSource)
  } catch {
    return false
  }
}

/** Check that a base64url SPKI is a usable P-256 public key. */
export async function isValidPublicKey(publicKey: string): Promise<boolean> {
  try {
    const bytes = fromBase64Url(publicKey)
    if (bytes.length < 60 || bytes.length > 200) return false
    await crypto.subtle.importKey('spki', bytes as BufferSource, ALG, false, ['verify'])
    return true
  } catch {
    return false
  }
}

/** SHA-256 of the public key (hex), a stable short identity for logs. */
export async function publicKeyThumbprint(publicKey: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', fromBase64Url(publicKey) as BufferSource))
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('')
}

// ------------------------------------------------------------------ DER <-> raw

/** ECDSA DER SEQUENCE{INTEGER r, INTEGER s} -> 64-byte r||s. Returns null if malformed. */
export function derToRaw(der: Uint8Array): Uint8Array | null {
  let i = 0
  if (der[i++] !== 0x30) return null
  let len = der[i++]
  if (len & 0x80) {
    const n = len & 0x7f
    if (n !== 1) return null
    len = der[i++]
  }
  if (len !== der.length - i) return null
  const out = new Uint8Array(64)
  for (let part = 0; part < 2; part++) {
    if (der[i++] !== 0x02) return null
    const l = der[i++]
    if (l === undefined || l > 33 || i + l > der.length) return null
    let v = der.subarray(i, i + l)
    i += l
    while (v.length > 32 && v[0] === 0) v = v.subarray(1)
    if (v.length > 32) return null
    out.set(v, part * 32 + (32 - v.length))
  }
  return i === der.length ? out : null
}

/** 64-byte r||s -> DER (for platforms that want DER). */
export function rawToDer(raw: Uint8Array): Uint8Array {
  const int = (b: Uint8Array) => {
    let v = b
    while (v.length > 1 && v[0] === 0 && !(v[1] & 0x80)) v = v.subarray(1)
    if (v[0] & 0x80) v = Uint8Array.from([0, ...v])
    return Uint8Array.from([0x02, v.length, ...v])
  }
  const r = int(raw.subarray(0, 32))
  const s = int(raw.subarray(32, 64))
  return Uint8Array.from([0x30, r.length + s.length, ...r, ...s])
}

// ------------------------------------------------------------------ fingerprints

/** Lowercase hex without separators ('' for empty input). */
export function normalizeFingerprint(fp: string): string {
  return fp.replace(/[^0-9a-fA-F]/g, '').toLowerCase()
}

/** AA:BB:... form for display. */
export function formatFingerprint(fp: string): string {
  return (normalizeFingerprint(fp).toUpperCase().match(/.{2}/g) ?? []).join(':')
}

/** Constant-time comparison of two fingerprints. */
export function sameFingerprint(a: string, b: string): boolean {
  const x = normalizeFingerprint(a)
  const y = normalizeFingerprint(b)
  if (!x || x.length !== y.length) return false
  let diff = 0
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i)
  return diff === 0
}

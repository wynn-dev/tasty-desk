import { normalizeFingerprint } from './crypto'

// Trade confirmation: a second device key, bound to biometrics on the device
// (iOS: Secure Enclave, kSecAccessControlBiometryCurrentSet), signs every order
// action. Once a device registers one, the server refuses order actions from
// that device without a valid signature, so code running in the app cannot
// trade without the owner's face or finger.

const enc = new TextEncoder()

/**
 * Deterministic JSON: object keys sorted, `undefined` members dropped, no
 * whitespace. Both sides hash exactly these bytes, so a signed order cannot be
 * altered in transit or re-serialized differently.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) return 'null'
    return JSON.stringify(value) ?? 'null'
  }
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`
  const keys = Object.keys(value as Record<string, unknown>)
    .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(',')}}`
}

/** What the trade key signs when it is registered (proof of possession). */
export function tradeKeyPayload(p: { serverId: string; deviceId: string; publicKey: string }): Uint8Array {
  return enc.encode(['tasty-desk/1', 'trade-key', p.serverId, p.deviceId, p.publicKey].join('\n'))
}

/**
 * What the trade key signs for one order action. Binds the server, this
 * connection's nonce (from hello), the device, the method, a fresh request
 * nonce (single use) and the exact params (canonical JSON, without `confirm`).
 */
export function tradeConfirmPayload(p: {
  serverId: string
  connectionNonce: string
  deviceId: string
  method: string
  requestNonce: string
  params: Record<string, unknown>
  tlsFingerprint?: string
}): Uint8Array {
  const { confirm: _c, ...rest } = p.params
  return enc.encode(
    [
      'tasty-desk/1',
      'trade',
      p.serverId,
      p.connectionNonce,
      p.deviceId,
      p.method,
      p.requestNonce,
      normalizeFingerprint(p.tlsFingerprint ?? ''),
      canonicalJson(rest)
    ].join('\n')
  )
}

/** Attached to the params of a confirmed call. */
export interface TradeConfirmation {
  /** single-use, 16+ random bytes base64url */
  nonce: string
  /** trade-key signature of tradeConfirmPayload, base64url (raw r||s or DER) */
  signature: string
}

/** Sign `payload` with the trade key (shows the biometric prompt on iOS). */
export type TradeConfirmer = (payload: Uint8Array, summary: string) => Promise<Uint8Array>

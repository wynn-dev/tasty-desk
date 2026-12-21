import type { DeviceInfo, DevicePermission } from '@tasty-desk/core/types'
import { DEFAULT_DEVICE_PERMISSIONS, DEVICE_PERMISSIONS } from '@tasty-desk/core/types'
import {
  challengePayload,
  fromBase64Url,
  isValidPublicKey,
  newPairingCode,
  normalizeFingerprint,
  normalizePairingCode,
  sameFingerprint,
  tradeConfirmPayload,
  tradeKeyPayload,
  verifyDeviceSignature,
  type AuthMsg,
  type PairMsg
} from '@tasty-desk/protocol'
import type { DeviceRecord, Store } from './db'

// Device pairing and challenge authentication. No passwords or bearer tokens
// for devices: each holds a P-256 key and signs a fresh server nonce.

export type AuthOutcome =
  | { ok: true; device: DeviceRecord; paired: boolean }
  | { ok: false; code: 'auth_failed' | 'revoked' | 'bad_request'; message: string }

export interface AuthContext {
  store: Store
  serverId: string
  nonce: string
  /** our certificate fingerprint when TLS terminates here; clients that report one must match */
  tlsFingerprint?: string
}

export function hasPermission(perms: readonly DevicePermission[], need: DevicePermission) {
  return perms.includes(need)
}

/** Parse a CLI/API permission list; throws on unknown names. */
export function parsePermissionList(input: string | string[]): DevicePermission[] {
  const items = (Array.isArray(input) ? input : input.split(','))
    .flatMap((x) => x.split(','))
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean)
  const out = new Set<DevicePermission>()
  for (const i of items) {
    if (i === 'all') DEVICE_PERMISSIONS.forEach((p) => out.add(p))
    else if ((DEVICE_PERMISSIONS as string[]).includes(i)) out.add(i as DevicePermission)
    else throw new Error(`Unknown permission "${i}". Use: ${DEVICE_PERMISSIONS.join(', ')}`)
  }
  return DEVICE_PERMISSIONS.filter((p) => out.has(p))
}

export function createPairingCode(store: Store, opts: { ttlMs: number; permissions?: DevicePermission[]; label?: string }) {
  const code = newPairingCode()
  store.addPairingCode(normalizePairingCode(code), opts.permissions ?? DEFAULT_DEVICE_PERMISSIONS, opts.ttlMs, opts.label)
  return code
}

function tlsMismatch(ctx: AuthContext, reported?: string): boolean {
  // A client that saw a different certificate than ours is talking through
  // someone else's TLS endpoint: refuse, even if the signature is valid.
  if (!reported || !ctx.tlsFingerprint) return false
  return !sameFingerprint(reported, ctx.tlsFingerprint)
}

export async function authenticate(ctx: AuthContext, msg: AuthMsg): Promise<AuthOutcome> {
  if (typeof msg.deviceId !== 'string' || typeof msg.signature !== 'string')
    return { ok: false, code: 'bad_request', message: 'Malformed auth message' }
  const device = ctx.store.device(msg.deviceId)
  if (!device) return { ok: false, code: 'auth_failed', message: 'Unknown device. Pair it again.' }
  if (device.revokedAt) return { ok: false, code: 'revoked', message: 'This device was revoked on the server. Pair it again.' }
  if (tlsMismatch(ctx, msg.tlsFingerprint)) return { ok: false, code: 'auth_failed', message: 'TLS certificate mismatch' }
  let sig: Uint8Array
  try {
    sig = fromBase64Url(msg.signature)
  } catch {
    return { ok: false, code: 'auth_failed', message: 'Bad signature' }
  }
  const payload = challengePayload({
    purpose: 'auth',
    serverId: ctx.serverId,
    nonce: ctx.nonce,
    subject: device.id,
    tlsFingerprint: msg.tlsFingerprint ? normalizeFingerprint(msg.tlsFingerprint) : undefined
  })
  if (!(await verifyDeviceSignature(device.publicKey, payload, sig))) return { ok: false, code: 'auth_failed', message: 'Bad signature' }
  return { ok: true, device, paired: false }
}

export async function pair(ctx: AuthContext, msg: PairMsg, maxFailures = 20): Promise<AuthOutcome> {
  if (typeof msg.code !== 'string' || typeof msg.publicKey !== 'string' || typeof msg.signature !== 'string')
    return { ok: false, code: 'bad_request', message: 'Malformed pair message' }
  const name = String(msg.name ?? '').trim().slice(0, 64) || 'Unnamed device'
  if (!(await isValidPublicKey(msg.publicKey))) return { ok: false, code: 'bad_request', message: 'Invalid device public key' }
  if (tlsMismatch(ctx, msg.tlsFingerprint)) return { ok: false, code: 'auth_failed', message: 'TLS certificate mismatch' }
  let sig: Uint8Array
  try {
    sig = fromBase64Url(msg.signature)
  } catch {
    return { ok: false, code: 'auth_failed', message: 'Bad signature' }
  }
  const payload = challengePayload({
    purpose: 'pair',
    serverId: ctx.serverId,
    nonce: ctx.nonce,
    subject: msg.publicKey,
    tlsFingerprint: msg.tlsFingerprint ? normalizeFingerprint(msg.tlsFingerprint) : undefined
  })
  // Check possession of the key before spending the code.
  if (!(await verifyDeviceSignature(msg.publicKey, payload, sig))) return { ok: false, code: 'auth_failed', message: 'Bad signature' }
  if (ctx.store.pairingLockedOut(maxFailures))
    return { ok: false, code: 'auth_failed', message: 'Pairing is locked after too many wrong codes. Run tdsrv pair again on the server.' }
  const claim = ctx.store.claimPairingCode(normalizePairingCode(msg.code), maxFailures)
  if (!claim) return { ok: false, code: 'auth_failed', message: 'Wrong or expired pairing code' }
  const existing = ctx.store.deviceByKey(msg.publicKey)
  if (existing) return { ok: false, code: 'auth_failed', message: 'This key is already registered' }
  const device = ctx.store.addDevice({ name: claim.label || name, publicKey: msg.publicKey, permissions: claim.permissions })
  return { ok: true, device, paired: true }
}

export function publicDevice(d: DeviceRecord, connected?: boolean): DeviceInfo {
  const { publicKey: _pk, tradeKeyPublic, ...rest } = d
  const out: DeviceInfo = { ...rest, tradeKey: !!tradeKeyPublic }
  return connected === undefined ? out : { ...out, connected }
}

/** A trade-key confirmation as sent in params.confirm. */
export interface ConfirmContext {
  serverId: string
  connectionNonce: string
  /** fingerprint the client reported at auth (what it signs into confirmations) */
  tlsFingerprint?: string
  device: DeviceRecord
  /** request nonces already used on this connection */
  used: Set<string>
}

/**
 * Check a trade-key signature over an order action. Returns an error message,
 * or undefined when the action may proceed. Devices without a trade key need
 * none (the desktop app); devices with one must sign every order action.
 */
export async function checkConfirmation(ctx: ConfirmContext, method: string, params: Record<string, unknown>): Promise<string | undefined> {
  const key = ctx.device.tradeKeyPublic
  if (!key) return undefined
  if (method === 'approvals.respond' && params.approved !== true) return undefined
  const c = params.confirm as { nonce?: unknown; signature?: unknown } | undefined
  if (!c || typeof c !== 'object' || typeof c.nonce !== 'string' || typeof c.signature !== 'string')
    return 'This device confirms trades with Face ID or Touch ID: the request must be signed with its trade key.'
  if (c.nonce.length < 16 || c.nonce.length > 64) return 'Malformed confirmation'
  if (ctx.used.has(c.nonce)) return 'This confirmation was already used'
  let sig: Uint8Array
  try {
    sig = fromBase64Url(c.signature)
  } catch {
    return 'Malformed confirmation'
  }
  const payload = tradeConfirmPayload({
    serverId: ctx.serverId,
    connectionNonce: ctx.connectionNonce,
    deviceId: ctx.device.id,
    method,
    requestNonce: c.nonce,
    params,
    tlsFingerprint: ctx.tlsFingerprint
  })
  if (!(await verifyDeviceSignature(key, payload, sig))) return 'The trade confirmation signature does not match this order'
  ctx.used.add(c.nonce)
  return undefined
}

/** Verify a trade key registration (and, when replacing one, the old key's consent). */
export async function checkTradeKey(
  serverId: string,
  device: DeviceRecord,
  p: { publicKey?: unknown; proof?: unknown; previous?: unknown }
): Promise<{ ok: true; publicKey: string } | { ok: false; message: string }> {
  if (typeof p.publicKey !== 'string' || typeof p.proof !== 'string') return { ok: false, message: 'publicKey and proof are required' }
  if (!(await isValidPublicKey(p.publicKey))) return { ok: false, message: 'Invalid trade key' }
  if (p.publicKey === device.publicKey) return { ok: false, message: 'The trade key must differ from the device key' }
  const payload = tradeKeyPayload({ serverId, deviceId: device.id, publicKey: p.publicKey })
  const verify = async (key: string, sig: unknown) => {
    if (typeof sig !== 'string') return false
    try {
      return await verifyDeviceSignature(key, payload, fromBase64Url(sig))
    } catch {
      return false
    }
  }
  if (!(await verify(p.publicKey, p.proof))) return { ok: false, message: 'The proof is not signed by this trade key' }
  if (device.tradeKeyPublic && device.tradeKeyPublic !== p.publicKey && !(await verify(device.tradeKeyPublic, p.previous)))
    return {
      ok: false,
      message: `This device already has a trade key. Replacing it needs a signature from the old key, or an admin can clear it: tdsrv devices trade-key-reset ${device.id}`
    }
  return { ok: true, publicKey: p.publicKey }
}

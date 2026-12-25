import type { DeviceInfo, DevicePermission, IntentOperation } from '@tasty-desk/core/types'
import { DEFAULT_DEVICE_PERMISSIONS, DEVICE_PERMISSIONS } from '@tasty-desk/core/types'
import {
  canonicalJson,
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
  type ConfirmedContent,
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

/** What gives a device power over orders, and every permission each takes (approving also takes seeing the request). */
const ORDER_POWERS = {
  place: ['trade', 'preview'],
  replace: ['modify', 'preview'],
  cancel: ['modify'],
  'approve:trade': ['trade', 'read'],
  'approve:modify': ['modify', 'read'],
  // it can give itself the rest
  admin: ['admin']
} satisfies Record<string, DevicePermission[]>
export type OrderPower = keyof typeof ORDER_POWERS

/** The power it takes to send an intent of this kind. */
export const powerToSend = (operation: IntentOperation): OrderPower => (operation === 'bracket' ? 'place' : operation)

/** The permission a device still needs for this, if any. The one rule for allowing it, and for whether a grant hands it on. */
export const lacks = (held: readonly DevicePermission[], power: OrderPower): DevicePermission | undefined => ORDER_POWERS[power].find((p) => !hasPermission(held, p))

/** Could this device send an order itself right now? A phone signs each with its trade key, so not without one. */
export const mayTrade = (d: DeviceRecord | undefined): boolean => !!d && !d.revokedAt && !lacks(d.permissions, 'place') && (!d.needsTradeKey || !!d.tradeKeyPublic)

/** Could a device do anything with orders after this change that it could not do before? */
export const gainsPower = (before: readonly DevicePermission[], after: readonly DevicePermission[]) =>
  (Object.keys(ORDER_POWERS) as OrderPower[]).some((p) => lacks(before, p) && !lacks(after, p))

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

/** The phone app: it trades only with a biometric trade key, from the moment it pairs. */
export const isPhone = (msg: AuthMsg | PairMsg) => msg.client?.platform === 'ios'

function tlsMismatch(ctx: AuthContext, reported?: string): boolean {
  // A client that saw a different certificate than ours is talking through
  // someone else's TLS endpoint: refuse, even if the signature is valid.
  if (!reported || !ctx.tlsFingerprint) return false
  return !sameFingerprint(reported, ctx.tlsFingerprint)
}

/** A field a client may leave out, as it comes off the wire: text or nothing. */
const optionalString = (v: unknown): v is string | undefined => v === undefined || typeof v === 'string'

/** Apps show this as it is. It goes in the close frame, so at most 123 bytes. */
export const REMOVED_BY_UPGRADE = "Server upgraded: it can't tell old live pairings from simulator ones. Pair this device again: run tdsrv pair on the server."

export async function authenticate(ctx: AuthContext, msg: AuthMsg): Promise<AuthOutcome> {
  if (typeof msg.deviceId !== 'string' || typeof msg.signature !== 'string' || !optionalString(msg.tlsFingerprint))
    return { ok: false, code: 'bad_request', message: 'Malformed auth message' }
  const device = ctx.store.device(msg.deviceId)
  if (!device) return { ok: false, code: 'auth_failed', message: ctx.store.removedDevices()?.includes(msg.deviceId) ? REMOVED_BY_UPGRADE : 'Unknown device. Pair it again.' }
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
  if (typeof msg.code !== 'string' || typeof msg.publicKey !== 'string' || typeof msg.signature !== 'string' || !optionalString(msg.tlsFingerprint) || !optionalString(msg.name))
    return { ok: false, code: 'bad_request', message: 'Malformed pair message' }
  const name = (msg.name ?? '').trim().slice(0, 64) || 'Unnamed device'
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
  const { publicKey: _pk, tradeKeyPublic, needsTradeKey: _n, ...rest } = d
  const out: DeviceInfo = { ...rest, tradeKey: !!tradeKeyPublic }
  return connected === undefined ? out : { ...out, connected }
}

/** Where a trade-key signature must have been made. */
export interface ConfirmContext {
  serverId: string
  connectionNonce: string
  /** fingerprint the client reported at auth (what it signs into confirmations) */
  tlsFingerprint?: string
  /** this device's stored record, read at the moment of use */
  device(): DeviceRecord | undefined
  /** request nonces already used on this connection */
  used: Set<string>
}

/** A call signed with a trade key: which key, and what it signed (canonical JSON of the content). */
export interface Confirmed {
  key: string
  about: string
}

/** `confirmed` is absent for a call that needs no signature. */
export type ConfirmOutcome = { ok: true; confirmed?: Confirmed } | { ok: false; message: string }

const REQUEST_NONCE = /^[A-Za-z0-9_-]{16,64}$/

/**
 * Check a trade-key signature. The desktop app needs none; the phone app must
 * sign every order action and every change that hands trading power to an
 * agent or a device, and is refused while it has no trade key. `needed` and
 * `content` (what the call is about) come from the server's own records,
 * never from what the client sent.
 */
export async function checkConfirmation(
  ctx: ConfirmContext,
  method: string,
  params: Record<string, unknown>,
  needed: () => boolean,
  content: () => ConfirmedContent
): Promise<ConfirmOutcome> {
  const device = ctx.device()
  if (!device?.needsTradeKey || !needed()) return { ok: true }
  const refuse = (message: string): ConfirmOutcome => ({ ok: false, message })
  const key = device.tradeKeyPublic
  if (!key) return refuse('Set up Face ID signing on this device first: it has no trade key, and it trades only with one. Nothing was sent.')
  const c = params.confirm as { nonce?: unknown; signature?: unknown } | undefined
  if (!c || typeof c !== 'object' || typeof c.nonce !== 'string' || typeof c.signature !== 'string')
    return refuse('This device confirms trades with Face ID or Touch ID: the request must be signed with its trade key.')
  if (!REQUEST_NONCE.test(c.nonce)) return refuse('Malformed confirmation')
  if (ctx.used.has(c.nonce)) return refuse('This confirmation was already used')
  // Spent before the check below awaits, so two copies sent at once cannot both pass.
  ctx.used.add(c.nonce)
  let sig: Uint8Array
  try {
    sig = fromBase64Url(c.signature)
  } catch {
    return refuse('Malformed confirmation')
  }
  const about = content()
  const payload = tradeConfirmPayload({
    serverId: ctx.serverId,
    connectionNonce: ctx.connectionNonce,
    deviceId: device.id,
    method,
    requestNonce: c.nonce,
    params,
    content: about,
    tlsFingerprint: ctx.tlsFingerprint
  })
  if (!(await verifyDeviceSignature(key, payload, sig))) return refuse('The trade confirmation signature does not match this request')
  if (ctx.device()?.tradeKeyPublic !== key) return refuse('The trade key of this device changed. Nothing was sent; confirm again.')
  return { ok: true, confirmed: { key, about: canonicalJson(about) } }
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

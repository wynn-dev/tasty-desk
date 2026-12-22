import type { AgentApproval, AgentSettings, DeviceInfo, OrderIntent } from '@tasty-desk/core/types'
import { normalizeFingerprint } from './crypto'
import type { CancelParams } from './wire'

// Trade confirmation: a second device key, bound to biometrics on the device
// (iOS: Secure Enclave, kSecAccessControlBiometryCurrentSet), signs every order
// action, and every change that lets an agent or a device trade more. The
// server refuses these from the phone app without a valid signature, so code
// running in the app cannot trade without the owner's face or finger.
//
// A signature covers the request AND the content it acts on: the account and
// the exact order of the stored intent, or the settings being changed. The
// client signs what it showed; the server recomputes the content from its own
// copy, so a signature for one order or change never authorizes another.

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

/** What a signature authorizes: the account and the exact action, not just an id. */
export type ConfirmedContent = Record<string, unknown>

/** `orders.submit`: the reviewed intent, down to the exact broker request. */
export function intentContent(i: OrderIntent): ConfirmedContent {
  return {
    env: i.env,
    accountNumber: i.accountNumber,
    operation: i.operation,
    targetOrderId: i.targetOrderId,
    targetComplexOrderId: i.targetComplexOrderId,
    externalIdentifier: i.externalIdentifier,
    request: i.request
  }
}

/** `orders.cancel`: which order, in which account (the intent is created by the call itself). */
export function cancelContent(env: string, p: CancelParams): ConfirmedContent {
  return { env, accountNumber: p.accountNumber, operation: 'cancel', targetOrderId: p.orderId, targetComplexOrderId: p.complexOrderId }
}

/** `approvals.respond`: everything the owner was shown, and the agent's exact order behind it. */
export function approvalContent(a: AgentApproval): ConfirmedContent {
  return {
    id: a.id,
    title: a.title,
    lines: a.lines,
    env: a.env,
    intentId: a.intentId,
    accountNumber: a.accountNumber,
    operation: a.operation,
    targetOrderId: a.targetOrderId,
    targetComplexOrderId: a.targetComplexOrderId,
    request: a.request
  }
}

/** `agent.update` and `agent.token`: what agents may do before the change, and which token is shown. */
export function agentContent(env: string, a: { settings: AgentSettings; tokenHint?: string | null }): ConfirmedContent {
  return { env, settings: a.settings, tokenHint: a.tokenHint }
}

/** `devices.grant`: which device, and what it may do before the change. */
export function grantContent(env: string, d: Pick<DeviceInfo, 'id' | 'name' | 'permissions'>): ConfirmedContent {
  return { env, deviceId: d.id, name: d.name, permissions: d.permissions }
}

/** `server.setReadOnly` with `readOnly: false`: trading is on again for every device and agent that may trade. */
export function readOnlyContent(env: string): ConfirmedContent {
  return { env, readOnly: true }
}

/**
 * What the trade key signs for one call. Binds the server, this
 * connection's nonce (from hello), the device, the method, a fresh request
 * nonce (single use), the exact params (canonical JSON, without `confirm`)
 * and the content the action is about.
 */
export function tradeConfirmPayload(p: {
  serverId: string
  connectionNonce: string
  deviceId: string
  method: string
  requestNonce: string
  params: Record<string, unknown>
  content: ConfirmedContent
  tlsFingerprint?: string
}): Uint8Array {
  const { confirm: _c, ...rest } = p.params
  return enc.encode(
    [
      'tasty-desk/2',
      'trade',
      p.serverId,
      p.connectionNonce,
      p.deviceId,
      p.method,
      p.requestNonce,
      normalizeFingerprint(p.tlsFingerprint ?? ''),
      canonicalJson(rest),
      canonicalJson(p.content)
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

import type { DeviceRecord, Store } from '../db'
import type { SecretBox } from '../secrets'
import { generateToken } from './security'

// The agent bearer token: one secret, shared by the server and the CLI.

const TOKEN_SECRET = 'mcp_token'
/** The devices the current token was revealed to; kept as long as the token. */
const TOKEN_SEEN = 'agent_token_seen'

/** The stored ciphertext; it changes whenever the token does, whoever changed it. */
export const agentTokenBlob = (store: Store) => store.getSecret(TOKEN_SECRET)

export const decryptAgentToken = (box: SecretBox, blob: string) => box.decrypt(TOKEN_SECRET, blob)

/** Replaces the token: agents holding the old one are cut off at once. */
export function newAgentToken(store: Store, box: SecretBox) {
  store.exclusive(() => {
    store.setSecret(TOKEN_SECRET, box.encrypt(TOKEN_SECRET, generateToken()))
    store.setKv(TOKEN_SEEN, [])
  })
}

const seenBy = (store: Store) => store.getKv<string[]>(TOKEN_SEEN) ?? []

/** The current token was revealed to this device. */
export function agentTokenSeenBy(store: Store, deviceId: string) {
  store.setKv(TOKEN_SEEN, [...new Set([...seenBy(store), deviceId])])
}

/**
 * Revoked devices that could have copied the current token: they were admins
 * when revoked, or it was revealed to them before they lost admin. Revoking a
 * device does not change the token; only a new token clears this list.
 */
export function agentTokenMayBeKnownTo(store: Store): (DeviceRecord & { revokedAt: string })[] {
  const since = store.secretTime(TOKEN_SECRET)
  if (!since) return []
  const seen = seenBy(store)
  return store
    .devices()
    .filter((d): d is DeviceRecord & { revokedAt: string } => !!d.revokedAt && d.revokedAt > since)
    .filter((d) => d.permissions.includes('admin') || seen.includes(d.id))
}

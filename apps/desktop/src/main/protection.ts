import type { AgentSettings, AgentStatus } from '@shared/types'
import type { TastyDeskClient } from '@tasty-desk/protocol'
import type { AppLock } from './lock'

/**
 * Changes to what the SERVER lets through (read-only mode, agent trading),
 * behind this app's lock: none while locked, and loosening one takes a fresh
 * Touch ID. The change goes to the server it was confirmed for (`c`).
 */
type Lock = Pick<AppLock, 'assertUnlocked' | 'confirm'>
type Server = Pick<TastyDeskClient, 'call'>

export async function setServerReadOnly(lock: Lock, c: Server, readOnly: boolean): Promise<void> {
  lock.assertUnlocked()
  if (!readOnly) (await lock.confirm('turn off read-only mode on your server')).assertValid()
  await c.call('server.setReadOnly', { readOnly })
}

export async function updateAgentSettings(lock: Lock, c: Server, patch: Partial<AgentSettings>): Promise<AgentStatus> {
  lock.assertUnlocked()
  const { settings } = await c.call('agent.status')
  if (loosensUnapproved(settings, patch)) (await lock.confirm('let agents trade without your approval')).assertValid()
  lock.assertUnlocked()
  return c.call('agent.update', { patch })
}

/**
 * Does the change let agents do more without the owner's approval? While
 * approval stays on, every agent order waits for the owner anyway, so other
 * changes need no prompt of their own.
 */
export function loosensUnapproved(cur: AgentSettings, patch: Partial<AgentSettings>): boolean {
  // Same reading as the server's: anything but a boolean is ignored.
  const approval = typeof patch.requireApproval === 'boolean' ? patch.requireApproval : cur.requireApproval
  if (approval) return false
  if (cur.requireApproval) return true
  const adds = (next: unknown, had: readonly string[]) => Array.isArray(next) && next.some((x) => !had.includes(x))
  return (
    (patch.enabled === true && !cur.enabled) ||
    Object.entries(patch.permissions ?? {}).some(([k, on]) => on === true && cur.permissions[k as keyof AgentSettings['permissions']] !== true) ||
    adds(patch.accounts, cur.accounts ?? []) ||
    adds(patch.allowedInstrumentTypes, cur.allowedInstrumentTypes) ||
    (typeof patch.maxNotional === 'number' && patch.maxNotional > cur.maxNotional) ||
    (typeof patch.maxActionsPerMinute === 'number' && patch.maxActionsPerMinute > cur.maxActionsPerMinute)
  )
}

import type { AgentChange } from '@shared/desktop'
import type { AgentPermission, AgentSettings, AgentStatus } from '@shared/types'
import { loosensUnapproved } from '@tasty-desk/core/agentSettings'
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

/** The server's list with these turned on or off. */
const turned = <T extends string>(had: T[], turns: Partial<Record<T, boolean>>) => [...new Set([...had, ...(Object.keys(turns) as T[])])].filter((x) => turns[x] ?? had.includes(x))

export async function updateAgentSettings(lock: Lock, c: Server, change: AgentChange): Promise<AgentStatus> {
  lock.assertUnlocked()
  // What can only protect more, whatever the server has now, does not wait for that to be read.
  const { accounts, allowedInstrumentTypes, ...rest } = change
  let patch: Partial<AgentSettings> = rest
  const { enabled, permissions, requireApproval, ...more } = change
  if (enabled !== true && requireApproval !== false && !Object.values(permissions ?? {}).includes(true) && !Object.keys(more).length) return c.call('agent.update', { patch })
  const { settings, settingsVersion } = await c.call('agent.status')
  if (accounts) patch = { ...patch, accounts: turned(settings.accounts ?? [], accounts) }
  if (allowedInstrumentTypes) patch = { ...patch, allowedInstrumentTypes: turned(settings.allowedInstrumentTypes, allowedInstrumentTypes) }
  // A permission that is already on isn't sent again: it could undo another window's revocation.
  if (patch.permissions) {
    const changed = Object.entries(patch.permissions).filter(([k, on]) => !(on === true && settings.permissions[k as AgentPermission] === true))
    patch = { ...patch, permissions: Object.fromEntries(changed) as AgentSettings['permissions'] }
  }
  if (loosensUnapproved(settings, patch)) (await lock.confirm('let agents trade without your approval')).assertValid()
  lock.assertUnlocked()
  // The server refuses to loosen settings that are no longer the ones checked here.
  return c.call('agent.update', { patch, settingsVersion })
}

/** Pairing with a server and forgetting one replace or remove this device's key: refused while the app is locked. */
export function whileUnlocked<A extends unknown[], R>(lock: Pick<AppLock, 'assertUnlocked'>, change: (...args: A) => R): (...args: A) => R {
  return (...args) => {
    lock.assertUnlocked()
    return change(...args)
  }
}

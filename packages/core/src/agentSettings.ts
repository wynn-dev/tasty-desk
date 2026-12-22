import type { AgentSettings } from './types'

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

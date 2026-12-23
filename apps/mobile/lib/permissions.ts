// What this device may do, and what read-only does, in words.
import type { DevicePermission } from '@tasty-desk/core/types'

const ALL: readonly DevicePermission[] = ['read', 'preview', 'trade', 'modify', 'admin']

/** The device's permissions, and the ones it was not given. */
export function permissionWords(has: readonly DevicePermission[]): { has: string; not?: string } {
  const not = ALL.filter((p) => !has.includes(p))
  return { has: ALL.filter((p) => has.includes(p)).join(', ') || 'none', not: not.length ? `not ${not.join(', ')}` : undefined }
}

/** What turning read-only on means, before it is on. */
export function readOnlyWords(has: readonly DevicePermission[]): string[] {
  const words = ['This stops trading for every device on this server: nobody can send, change or cancel an order. Orders already at the broker stay open.']
  if (!has.includes('admin')) words.push('This iPhone cannot turn it off again: only a device with the admin permission can.')
  return words
}

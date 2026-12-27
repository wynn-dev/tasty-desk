// What this device may do, and what read-only does, in words.
import type { DevicePermission } from '@tasty-desk/core/types'

/** Granted capabilities only. Changing a price or placing an order also needs a preview. */
export function permissionWords(has: readonly DevicePermission[]): string {
  const abilities = []
  if (has.includes('read')) abilities.push('view accounts')
  if (has.includes('admin')) abilities.push('manage devices')
  const sentences = []
  if (abilities.length) sentences.push('Can ' + abilities.join(' and ') + '.')
  const orders = []
  if (has.includes('preview')) {
    orders.push('preview')
    if (has.includes('trade')) orders.push('place')
    if (has.includes('modify')) orders.push('change')
  }
  if (has.includes('modify')) orders.push('cancel')
  const last = orders.pop()
  if (last) sentences.push('Can ' + (orders.length ? orders.join(', ') + ' and ' : '') + last + ' orders.')
  if (has.includes('read') && has.includes('trade') && !has.includes('preview')) sentences.push('Can approve agent trades.')
  return sentences.join(' ') || 'No access granted.'
}

/** What turning read-only on means, before it is on. */
export function readOnlyWords(has: readonly DevicePermission[]): string[] {
  const words = ['This stops trading for every device on this server: nobody can send, change or cancel an order. Orders already at the broker stay open.']
  if (!has.includes('admin')) words.push('This iPhone cannot turn it off again: only a device with the admin permission can.')
  return words
}

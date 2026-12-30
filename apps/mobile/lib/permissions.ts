// What this device may do, and what read-only does, in words.
import type { DevicePermission } from '@tasty-desk/core/types'

/** As in the server's ORDER_POWERS. Agent requests have already been previewed. */
export function orderPermissions(has: readonly DevicePermission[]) {
  const preview = has.includes('preview')
  const trade = has.includes('trade')
  const modify = has.includes('modify')
  const read = has.includes('read')
  return { preview, place: preview && trade, change: preview && modify, cancel: modify, approveTrade: read && trade, approveChange: read && modify }
}

/** Granted capabilities only. Changing a price or placing an order also needs a preview. */
export function permissionWords(has: readonly DevicePermission[]): string {
  const abilities = []
  if (has.includes('read')) abilities.push('view accounts')
  if (has.includes('admin')) abilities.push('manage devices')
  const sentences = []
  if (abilities.length) sentences.push('Can ' + abilities.join(' and ') + '.')
  const orders = []
  const may = orderPermissions(has)
  if (may.preview) orders.push('preview')
  if (may.place) orders.push('place')
  if (may.change) orders.push('change')
  if (may.cancel) orders.push('cancel')
  const last = orders.pop()
  if (last) sentences.push('Can ' + (orders.length ? orders.join(', ') + ' and ' : '') + last + ' orders.')
  if (!may.preview && may.approveTrade) sentences.push('Can approve agent trades.')
  if (!may.preview && may.approveChange) sentences.push('Can approve agent changes and cancellations.')
  return sentences.join(' ') || 'No access granted.'
}

/** What turning read-only on means, before it is on. */
export function readOnlyWords(has: readonly DevicePermission[]): string[] {
  const words = ['This stops trading for every device on this server: nobody can send, change or cancel an order. Orders already at the broker stay open.']
  if (!has.includes('admin')) words.push('This iPhone cannot turn it off again: only a device with the admin permission can.')
  return words
}

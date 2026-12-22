import type { CancelPlan } from '@shared/ipc'
import type { CancelTarget } from '@shared/cancels'
import type { AccountSnapshot } from '@shared/types'
import { describeOpenOrder } from '@tasty-desk/core/orders'
import { isDone } from '@tasty-desk/core/orderStatus'

// What a cancel will hit, in words, built here from the exact targets and the
// orders of their own account (finding 11): never from text a renderer passes.

type Accounts = ReadonlyMap<string, Pick<AccountSnapshot, 'orders'>>

export const cancelKey = (t: CancelTarget) => `${t.accountNumber}|${t.orderId ?? ''}|${t.complexOrderId ?? ''}`

/** Exactly the fields that name a target, as strings; the same target twice counts once. */
export function cancelTargets(raw: unknown): CancelTarget[] {
  const out = new Map<string, CancelTarget>()
  for (const r of Array.isArray(raw) ? raw : []) {
    const { accountNumber, orderId, complexOrderId } = (r ?? {}) as Partial<CancelTarget>
    if (!accountNumber || !orderId === !complexOrderId) throw new Error('A cancel needs an account and one order or one bracket. Nothing was sent.')
    const t: CancelTarget = { accountNumber: String(accountNumber), ...(orderId ? { orderId: String(orderId) } : { complexOrderId: String(complexOrderId) }) }
    out.set(cancelKey(t), t)
  }
  return [...out.values()]
}

/** The order in full (the words of the server's own cancel review), or a bracket with each of its working orders. */
export function describeTarget(t: CancelTarget, accounts: Accounts): string {
  const orders = accounts.get(t.accountNumber)?.orders ?? []
  if (t.complexOrderId) {
    const members = orders.filter((o) => o.complexOrderId === t.complexOrderId && !isDone(o))
    return `bracket #${t.complexOrderId}: ${members.length ? members.map(describeOpenOrder).join(', ') : 'its orders are not in the list this app has'}`
  }
  const o = orders.find((x) => x.id === t.orderId)
  return o ? describeOpenOrder(o) : `#${t.orderId} (not in the list this app has)`
}

const count = (n: number, one: string) => (n ? `${n} ${one}${n > 1 ? 's' : ''}` : '')

/** The confirmation of a batch: every target, under the account it is on. */
export function describeCancels(targets: CancelTarget[], accounts: Accounts): Pick<CancelPlan, 'groups'> {
  const groups = [...new Set(targets.map((t) => t.accountNumber))].map((accountNumber) => {
    const mine = targets.filter((t) => t.accountNumber === accountNumber)
    const what = [count(mine.filter((t) => t.orderId).length, 'order'), count(mine.filter((t) => t.complexOrderId).length, 'bracket')].filter(Boolean).join(' and ')
    return { title: `${what} on ${accountNumber}`, lines: mine.map((t) => describeTarget(t, accounts)) }
  })
  return { groups }
}

/** The same list for the Touch ID prompt ("Tasty Desk" is trying to …). */
export function cancelPrompt(targets: CancelTarget[], accounts: Accounts): string {
  return `cancel ${describeCancels(targets, accounts)
    .groups.map((g) => `${g.title}: ${g.lines.join('; ')}`)
    .join('. Also ')}`
}

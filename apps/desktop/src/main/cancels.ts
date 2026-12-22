import { cancelGroups, type CancelTarget } from '@shared/cancels'
import type { OrderIntent } from '@shared/types'

/** Exactly the fields that name a target, as strings; the same target twice counts once. */
export function cancelTargets(raw: unknown): CancelTarget[] {
  const out = new Map<string, CancelTarget>()
  for (const r of Array.isArray(raw) ? raw : []) {
    const { accountNumber, orderId, complexOrderId } = (r ?? {}) as Partial<CancelTarget>
    if (!accountNumber || !orderId === !complexOrderId) throw new Error('A cancel needs an account and one order or one bracket. Nothing was sent.')
    const t: CancelTarget = { accountNumber: String(accountNumber), ...(orderId ? { orderId: String(orderId) } : { complexOrderId: String(complexOrderId) }) }
    out.set(JSON.stringify(t), t)
  }
  return [...out.values()]
}

/** The lists the server reviewed, for the Touch ID prompt ("Tasty Desk" is trying to …). */
export const cancelPrompt = (intents: OrderIntent[]) =>
  `cancel ${cancelGroups(intents)
    .map((g) => `${g.title}: ${g.lines.join('; ')}`)
    .join('. Also ')}`

/** `f` for each, four at a time. */
export async function fourAtATime<T>(list: T[], f: (x: T) => Promise<void>) {
  const left = [...list]
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let x = left.shift(); x !== undefined; x = left.shift()) await f(x)
  }))
}

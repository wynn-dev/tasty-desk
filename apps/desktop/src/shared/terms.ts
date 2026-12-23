import { describeChange, describeIntent } from '@tasty-desk/core/orderWords'
import type { AgentApproval, Order, OrderIntent } from './types'

// The full terms of what a button sends: action, quantity, contract, price,
// time in force and account. The button takes them when it is pressed; main
// makes them again from what it has, and sends only if both read the same.

/** What every refusal says when they do not. */
export const CHANGED = 'It changed while you pressed. Nothing was sent. Check it and press again.'

/** A reviewed order, change or cancel. `orders`: the working orders, to name the one a change is for. */
export function intentTerms(i: OrderIntent, orders: readonly Order[]): string {
  const target = orders.find((o) => o.accountNumber === i.accountNumber && o.id === i.targetOrderId)
  const what = !i.request || i.operation === 'cancel' || (i.operation === 'replace' && !target) ? `${i.operation} ${i.summary.join(' · ')}` : i.operation === 'replace' ? describeChange(i, target!) : describeIntent(i)
  return `${what} · ${i.accountNumber}`
}

/** An agent's request, as its card shows it. */
export const approvalTerms = (a: AgentApproval): string => [a.title, a.env, ...a.lines].join('\n')

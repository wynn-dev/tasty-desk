// Which orders work, for every screen that lists, counts or draws them.
import { useMemo, useRef } from 'react'
import { replacements } from '@tasty-desk/core/replaced'
import type { Order } from '@tasty-desk/core/types'
import { account } from './data'
import { intents } from './intents'
import { useStore } from './store'

const NONE: readonly Order[] = []
/** The chosen account's orders, in two lists: those that work (the same list until one of them changes), and those that ended or were replaced. */
export function useOrders(): { working: readonly Order[]; done: readonly Order[] } {
  const orders = useStore(account, (a) => a?.orders) ?? NONE
  const known = useStore(intents)
  const last = useRef(NONE)
  return useMemo(() => {
    const { works } = replacements({ orders, intents: known })
    const working = orders.filter(works)
    // a chart draws its lines anew with another list, and would take one that is being dragged back
    if (working.length !== last.current.length || working.some((o, n) => o !== last.current[n])) last.current = working
    return { working: last.current, done: orders.filter((o) => !works(o)) }
  }, [orders, known])
}

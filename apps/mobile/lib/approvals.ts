// Agent requests this phone cannot approve can be put aside: they wait for
// another device (or run out), and are never answered for the owner.
import type { AgentApproval } from '@tasty-desk/core/types'
import { createStore } from './store'

export const aside = createStore<readonly string[]>([])
export const setAside = (id: string) => aside.set((l) => (l.includes(id) ? l : [...l, id]))

/** The requests to show: one put aside comes back once this phone can approve it. */
export const toShow = (list: readonly AgentApproval[], away: readonly string[], canApprove: boolean) => list.filter((a) => canApprove || !away.includes(a.id))

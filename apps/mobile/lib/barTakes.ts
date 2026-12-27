// What takes the place of the symbol, interval and Trade in the bar while it
// lasts, the most urgent first. Whoever has something to say or do there calls
// useBarTake; the bar's place and height never change.
import { useEffect, type ReactNode } from 'react'
import { createStore } from './store'

export const TAKES = ['drawing', 'dragged', 'alert', 'legs'] as const
export type Take = (typeof TAKES)[number]

export const barTakes = createStore<Partial<Record<Take, ReactNode>>>({})
export const firstTake = (t: Partial<Record<Take, ReactNode>>): ReactNode => t[TAKES.find((k) => t[k])!]
/**
 * What of it stands on the chart itself, in a strip at its floor, because the bar is away: in full screen, and while a
 * ticket is open. The ticket has the legs already, and drops an order that was dragged.
 */
export const onChart = (t: Partial<Record<Take, ReactNode>>, at: { ticket: boolean; full: boolean }): ReactNode =>
  at.ticket ? (t.drawing ?? t.alert) : at.full ? firstTake(t) : undefined

/** `content`: nothing gives the bar back. Keep it the same element while it says the same. */
export function useBarTake(kind: Take, content: ReactNode) {
  useEffect(() => {
    if (!content) return
    barTakes.set((t) => ({ ...t, [kind]: content }))
    return () => barTakes.set((t) => (t[kind] === content ? { ...t, [kind]: undefined } : t))
  }, [kind, content])
}

// What takes the place of the symbol, interval and Trade in the bar while it
// lasts, the most urgent first. Whoever has something to say or do there calls
// useBarTake; the bar's place and height never change.
import { useEffect, type ReactNode } from 'react'
import { ui } from './state'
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

const SAID_MS = 5000
let ends: ReturnType<typeof setTimeout> | undefined

/**
 * A word on what was just done, in place of the symbol's price for a few
 * seconds: `null` ends it. It runs out by the clock, whichever screens come and
 * go meanwhile, and another symbol or tab ends it: it never comes back.
 */
export function sayInBar(content: ReactNode) {
  clearTimeout(ends)
  if (content) ends = setTimeout(() => sayInBar(null), SAID_MS)
  if (content || barTakes.get().alert) barTakes.set((t) => ({ ...t, alert: content ?? undefined }))
}
let shown = ui.get()
ui.subscribe(() => {
  const was = shown
  shown = ui.get()
  if (shown.symbol.symbol !== was.symbol.symbol || shown.tab !== was.tab) sayInBar(null)
})

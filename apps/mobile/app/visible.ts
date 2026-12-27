// Whether what a component shows can be read by somebody. One rule for every
// button that acts and for every answer that counts as seen. A sheet takes part
// by having its content in a SheetBody, which says so to what stands in it.
import { One } from 'one'
import { createContext, useContext, useEffect, useSyncExternalStore } from 'react'
import { openSheets, showInSheet, uncovered, unseen, type OpenSheet } from '../lib/answers'
import { lock } from '../lib/lock'
import { useStore } from '../lib/store'

/** The sheet this stands in; none on a screen. */
export const InSheet = createContext<OpenSheet | undefined>(undefined)
/** The screen this stands on is the one its tab or stack shows (app/Page.tsx). */
export const ScreenShown = createContext(true)

/** Nobody reads what is under a sheet, on a screen that is not up, or in an app that is locked or not in front. `sheet`: asked for it from outside its content. */
export function useVisible(sheet?: OpenSheet): boolean {
  const own = useContext(InSheet)
  const screen = useContext(ScreenShown)
  const mine = sheet ?? own
  const clear = useStore(openSheets, (open) => uncovered(open, mine))
  const locked = useStore(lock, (l) => l.locked)
  const active = useSyncExternalStore((l) => One.AppState.subscribe(l), () => One.AppState.current() === 'active')
  return active && !locked && clear && (!!mine || screen)
}

/** In the sheet that changes or cancels an order: what it says of the order counts as seen while it can be read. */
export function SaysOutcome() {
  const visible = useVisible()
  const kept = useStore(unseen)
  useEffect(() => (visible ? showInSheet() : undefined), [visible, kept])
  return null
}

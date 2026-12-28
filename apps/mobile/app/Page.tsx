// A screen of the system's navigation: the app's colours and type, what the
// system's bars cover of it, and whether it is the one that is up.
import './styles'
import { useIsFocused, useSafeAreaInsets } from 'one'
import { createContext, useContext, useLayoutEffect, useMemo, type ReactNode } from 'react'
import { barInColumn, chooseLayout, railed, underBars, type Insets } from '../lib/layout'
import { ticketOpen } from '../lib/nav'
import { createStore, useStore } from '../lib/store'
import { auditing, layoutOverride } from '../lib/testing'
import { ui } from '../lib/state'
import { useWindowShape } from './reserve'
import { useDark } from './theme'
import { ScreenShown } from './visible'

const NONE: Insets = { top: 0, right: 0, bottom: 0, left: 0 }

/** What the system's bars cover of the screen that is up: for what floats over every tab. */
export const barInsets = createStore<Insets>(NONE)

/** The tabs stand in a rail at the right, as on the Duo, and no tab has a title there. */
export const useRail = () => useStore(barInsets, railed)

const Clear = createContext<Insets>(NONE)
/** What the system's bars cover of the pane this stands in. Only content that runs beneath them needs it (Desk's `under`). */
export const usePaneInsets = () => useContext(Clear)

/** `insets`: what covers the page, the glass bar too unless it is the chart's alone (barInColumn). `field`: Search's stands at the bottom. */
export function Page({ children, testID, field }: { children: (insets: Insets) => ReactNode; testID?: string; field?: boolean }) {
  const bars = useSafeAreaInsets()
  const forced = useStore(layoutOverride, (s) => s?.insets)
  const shown = useIsFocused()
  // UIKit keeps other tabs mounted. Only the focused page is on screen.
  const skip = useStore(auditing) && !shown
  const full = useStore(ui, (s) => s.chartFullscreen)
  // an iPad has its tabs at the top
  const shape = useWindowShape()
  const below = shape.horizontal !== 'regular'
  const column = barInColumn(shape)
  // half open the ticket has the other side of the fold and no bar is up: its room is free, but where the tabs stand at the bottom they reach into it
  const writing = useStore(ticketOpen) && chooseLayout(shape).mode === 'split'
  const insets = useMemo<Insets>(() => {
    const safe = {
      top: Math.max(bars.top, forced?.top ?? 0),
      right: Math.max(bars.right, forced?.right ?? 0),
      bottom: Math.max(bars.bottom, forced?.bottom ?? 0),
      left: Math.max(bars.left, forced?.left ?? 0)
    }
    return column && !full ? safe : underBars(safe, full || (writing && railed(safe)), below, field)
  }, [bars.top, bars.right, bars.bottom, bars.left, forced, full, writing, below, column, field])
  useLayoutEffect(() => {
    if (shown) barInsets.set(insets)
  }, [shown, insets])
  return (
    <div className={useDark() ? 'td' : 'td td-light'} data-testid={testID} data-audit={skip ? 'skip' : undefined}>
      <ScreenShown.Provider value={shown}>{children(insets)}</ScreenShown.Provider>
    </div>
  )
}

/** Room for `children` in `insets`. `under`: they run beneath the bars and ask usePaneInsets themselves. */
export function Pane({ insets, under, children }: { insets: Insets; under?: boolean; children: ReactNode }) {
  const pad = under ? null : { paddingTop: insets.top, paddingRight: insets.right, paddingBottom: insets.bottom, paddingLeft: insets.left }
  return (
    <div className="col grow" style={{ boxSizing: 'border-box', ...pad }}>
      <Clear.Provider value={insets}>{children}</Clear.Provider>
    </div>
  )
}

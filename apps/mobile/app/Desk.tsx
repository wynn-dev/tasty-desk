// What a tab shows in every window: its own content, and the chart beside it
// where there is room. lib/layout.ts says where each stands. The chart's plot
// runs beneath the system's bars.
import { useMemo, useRef, useState, type ReactNode } from 'react'
import { useHeaderHeight, useWindowSize } from 'one'
import * as UI from 'one/ui'
import { Gestures, useGesture } from 'one/gestures'
import { haptic } from '../lib/haptics'
import { barInColumn, barPlace, clearIn, dragPane, panesIn, railed, rowsTop, SASH, underBars, type Insets, type LayoutInput, type Rect } from '../lib/layout'
import { ticketOpen, type Tab } from '../lib/nav'
import { ui } from '../lib/state'
import { useStore } from '../lib/store'
import { auditing } from '../lib/testing'
import { useBarUp } from './barUp'
import { ChartPanel } from './ChartPanel'
import { BarItems } from './header'
import { Page, Pane } from './Page'
import { useWindowShape } from './reserve'
import { SymbolBar } from './SymbolBar'

/** `under`: the tab's own content runs beneath the bars too (usePaneInsets). */
export function Desk({ tab, own, under }: { tab: Tab; own: ReactNode; under?: boolean }) {
  // its safe areas are this screen's, so only its size and fold are read
  const shape = useWindowShape()
  return <Page testID={`page-${tab}`} field={tab === 'search'}>{(insets) => <Panes tab={tab} own={own} under={under} shape={shape} insets={insets} />}</Page>
}

function Panes({ tab, own, under, shape, insets }: { tab: Tab; own: ReactNode; under?: boolean; shape: LayoutInput; insets: Insets }) {
  const ticket = useStore(ticketOpen)
  const full = useStore(ui, (s) => s.chartFullscreen)
  const sizes = useStore(ui, (s) => s.panes)
  const panes = useMemo(() => panesIn(shape, tab, { ticket, full, sizes, insets }), [shape, tab, ticket, full, sizes, insets])
  // the navigation bar is no safe area: a chart runs beneath it, rows begin under it
  const bar = useHeaderHeight()
  // auditScreen measures the forced pose from the bottom of the simulator.
  const win = useWindowSize()
  const marginTop = useStore(auditing) ? Math.max(0, win.height - shape.height) : undefined
  // the search field is part of it, in a rail's window too
  const top = tab === 'search' ? Math.max(insets.top, bar) : rowsTop(insets, bar)
  const column = barInColumn(shape)
  const barUp = useBarUp()
  const chart = useMemo(() => {
    if (!panes.chart) return
    // the bar is not there while the ticket is beside the chart (useBarUp): the chart has its room, as in full screen
    const over = column && !full ? underBars(insets, ticket, false, tab === 'search') : insets
    // the chart's legend goes under what stands above it: an iPad's tabs, or another tab's title in the window's corner
    const titled = !railed(insets) && !full && !panes.chart.y && (shape.horizontal === 'regular' || (tab !== 'chart' && !panes.chart.x))
    return clearIn(panes.chart, shape, titled ? { ...over, top } : over, panes.ticket)
  }, [panes, shape, insets, top, tab, ticket, full, column])
  const mine = useMemo(() => panes.own && clearIn(panes.own, shape, { ...insets, top }, panes.ticket), [panes, shape, insets, top])
  return (
    <div className="grow" style={{ position: 'relative', marginTop }}>
      {panes.chart && chart ? (
        <div key="chart" className="col" style={place(panes.chart)}>
          <ChartPanel clear={chart} pane={panes.chart} />
          {column && barUp ? (
            <UI.Glass className="barGlass" style={{ position: 'absolute', borderRadius: 24, ...barPlace(chart) }}>
              <SymbolBar />
            </UI.Glass>
          ) : null}
        </div>
      ) : null}
      {panes.own && mine ? (
        <div key="own" className="col ground" style={place(panes.own)}>
          <Pane insets={mine} under={under}>
            {own}
          </Pane>
        </div>
      ) : null}
      {/* what a tab's own content says of the navigation bar goes with it */}
      {full && !panes.own ? <BarItems /> : null}
      {panes.sash ? <Sash across={panes.sash.across} at={panes.sash.at} tab={tab} shape={shape} /> : null}
    </div>
  )
}

const place = (r: Rect) => ({ position: 'absolute' as const, left: r.x, top: r.y, width: r.width, height: r.height, overflow: 'clip' as const })

/** The edge between the two, dragged by hand. */
function Sash({ across, at, tab, shape }: { across: boolean; at: number; tab: Tab; shape: LayoutInput }) {
  const [active, setActive] = useState(false)
  const now = useRef(at)
  now.current = at
  const from = useRef(at)
  const ref = useGesture(
    useMemo(() => {
      const move = (e: { translation: { x: number; y: number } }) => ui.set((s) => ({ ...s, panes: dragPane(shape, tab, s.panes, from.current + (across ? e.translation.y : e.translation.x)) }))
      return Gestures.pan({
        onStart: () => {
          from.current = now.current
          setActive(true)
          haptic.tap('soft')
        },
        onChange: move,
        onEnd: (e) => {
          setActive(false)
          move(e)
        }
      })
    }, [across, tab, shape])
  )
  const edge = at - SASH / 2
  return (
    <div
      ref={ref}
      className={across ? 'sash sashAcross' : 'sash'}
      style={across ? { left: 0, right: 0, top: edge, height: SASH } : { top: 0, bottom: 0, left: edge, width: SASH }}
      data-testid="sash"
      role="separator"
      aria-label="Resize panes"
    >
      <span className={active ? 'sashGrip sashActive' : 'sashGrip'} />
    </div>
  )
}

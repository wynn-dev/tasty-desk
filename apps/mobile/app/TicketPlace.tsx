// Where the ticket stands, over whichever tab is up: a sheet over a chart that
// goes on and can still be moved, or a panel beside it where the window is wide
// enough. The same ticket: what was typed stays through a fold.
import * as UI from 'one/ui'
import { useCallback, useEffect, useLayoutEffect, useState } from 'react'
import { useKeyboardHeight } from '../lib/keyboard'
import { chooseLayout, clearIn, panesIn, sheetFills } from '../lib/layout'
import { closeTicket, ticketOpen } from '../lib/nav'
import { ticketPhase } from '../lib/orders'
import { coverSearch } from '../lib/search'
import { ui } from '../lib/state'
import { useStore } from '../lib/store'
import { useTextScale } from '../lib/textScale'
import { EDGE, ticketCovers, ticketHeights, ticketRoom } from '../lib/ticketSheet'
import { Glyph } from './Glyph'
import { barInsets } from './Page'
import { windowShape } from './reserve'
import { SheetBody } from './SheetBody'
import { Ticket } from './Ticket'

/** Whether the ticket stands beside the chart here, and is no sheet. */
export function useTicketBeside(): boolean {
  const shape = useStore(windowShape)
  const l = shape && chooseLayout(shape)
  return !!l && (l.mode === 'split' || (l.mode === 'desk' && l.columns === 3))
}

export function TicketPlace() {
  const open = useStore(ticketOpen)
  const beside = useTicketBeside()
  useLayoutEffect(() => {
    // A panel goes away at once. A sheet has its own dismissal callback.
    if (open || beside) coverSearch(open)
  }, [open, beside])
  return beside ? open ? <TicketPanel /> : null : <TicketSheet open={open} />
}

/** Smaller differences are not worth a sheet that moves. */
const STEP = 8

/** A panel this wide, more with larger text, and no higher than this has its figures in two columns. */
const LOW = { width: 520, height: 380 }

/** Not modal: the chart behind it takes every touch the sheet does not. It opens as tall as what matters most, and can be pulled up for the rest (lib/ticketSheet.ts). */
function TicketSheet({ open }: { open: boolean }) {
  const shape = useStore(windowShape)
  const keys = useKeyboardHeight()
  const sending = useStore(ticketPhase, (p) => p.kind === 'sending')
  const [needs, setNeeds] = useState(300)
  const onNeeds = useCallback((h: number) => setNeeds((was) => (Math.abs(h - was) < STEP ? was : h)), [])
  const { stops, height, spare, tight } = shape ? ticketHeights(shape, needs, keys) : { stops: [needs], height: needs, spare: 0, tight: false }
  // the keyboard is over the chart, not in place of it: the chart stays as it is
  const covers = open && shape && !keys ? stops[0] + shape.insets.bottom + EDGE : open ? undefined : 0
  useEffect(() => {
    if (covers !== undefined) ticketCovers.set(covers)
  }, [covers])
  useEffect(() => () => ticketCovers.set(0), [])
  // iOS takes this from its own options: an order on its way is not flicked off the screen
  const held = { nativeSheet: { interactiveDismissDisabled: sending } } as object
  const fills = !!shape && sheetFills(shape)
  // iOS adds the home indicator's room to a height it is given, and says nothing of it inside
  const foot = shape && !fills ? shape.insets.bottom : 0
  return (
    <UI.Sheet.Root open={open} modal={false} snapPoints={stops} defaultSnapPoint={stops[0]} onOpenChange={(o) => !o && closeTicket()} onOpenChangeComplete={(o) => !o && coverSearch(ticketOpen.get())}>
      <UI.Sheet.Viewport {...held}>
        <UI.Sheet.Popup>
          <SheetBody tall open={open} testID="ticket-sheet" style={{ flex: 'none', height: keys ? height : height + foot, position: 'relative', backgroundColor: 'transparent', '--foot': `${foot}px`, '--below': fills ? '0px' : `${keys}px` }}>
            <div className="tkGlass" />
            <Ticket open={open} onNeeds={onNeeds} spare={spare} tight={tight} room={shape ? ticketRoom(shape, keys) : undefined} />
          </SheetBody>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

function TicketPanel() {
  const shape = useStore(windowShape)
  const bars = useStore(barInsets)
  const keys = useKeyboardHeight()
  const text = useTextScale()
  const { tab, panes: sizes, chartFullscreen: full } = useStore(ui)
  const rect = shape && panesIn(shape, tab, { ticket: true, full, sizes, insets: bars }).ticket
  if (!shape || !rect) return null
  // half open it has a whole side of the fold, with the system's bars on it
  const clear = chooseLayout(shape).mode === 'split' ? clearIn(rect, shape, bars) : { top: 0, right: 0, bottom: 0, left: 0 }
  const height = rect.height - clear.top - clear.bottom
  const width = rect.width - clear.left - clear.right
  const below = shape.height - rect.y - clear.top - height
  return (
    <div
      className={width >= LOW.width * text && height < LOW.height ? 'ticketPanel ticketLow' : 'ticketPanel'}
      style={{ position: 'absolute', left: rect.x + clear.left, top: rect.y + clear.top, width, height, '--foot': '0px', '--below': `${below}px` }}
      data-testid="ticket-panel"
    >
      <Ticket
        room={height - Math.max(0, keys - below)}
        close={
          <button type="button" className="tkStep tkClose" onClick={closeTicket} aria-label="Close ticket" data-testid="ticket-close">
            <Glyph name="xmark" size={14} tone="muted" />
          </button>
        }
      />
    </div>
  )
}

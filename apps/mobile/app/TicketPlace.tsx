// Where the ticket stands, over whichever tab is up: a sheet over a chart that
// goes on and can still be moved, or a panel beside it where the window is wide
// enough. The same ticket: what was typed stays through a fold.
import * as UI from 'one/ui'
import { useCallback, useState } from 'react'
import { chooseLayout, clearIn, panesIn } from '../lib/layout'
import { closeTicket, ticketOpen } from '../lib/nav'
import { ticketPhase } from '../lib/orders'
import { ui } from '../lib/state'
import { useStore } from '../lib/store'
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
  return beside ? open ? <TicketPanel /> : null : <TicketSheet open={open} />
}

/** Most of the window, and it takes all of it instead. */
const MOST = 0.85
/** Smaller differences are not worth a sheet that moves. */
const STEP = 8

/** Not modal: the chart behind it takes every touch the sheet does not. It opens as tall as what matters most, and can be pulled up for the rest. */
function TicketSheet({ open }: { open: boolean }) {
  const shape = useStore(windowShape)
  const sending = useStore(ticketPhase, (p) => p.kind === 'sending')
  const [needs, setNeeds] = useState(300)
  const onNeeds = useCallback((h: number) => setNeeds((was) => (Math.abs(h - was) < STEP ? was : h)), [])
  const small = !shape || needs <= shape.height * MOST
  // iOS takes this from its own options: an order on its way is not flicked off the screen
  const held = { nativeSheet: { interactiveDismissDisabled: sending } } as object
  return (
    <UI.Sheet.Root open={open} modal={false} snapPoints={small ? [needs, 1] : [1]} defaultSnapPoint={small ? needs : 1} onOpenChange={(o) => !o && closeTicket()}>
      <UI.Sheet.Viewport {...held}>
        <UI.Sheet.Popup>
          <SheetBody tall open={open} testID="ticket-sheet" style={{ flex: 1, minHeight: 0, backgroundColor: 'transparent', '--below': '0px' }}>
            <Ticket open={open} onNeeds={onNeeds} />
          </SheetBody>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

function TicketPanel() {
  const shape = useStore(windowShape)
  const bars = useStore(barInsets)
  const { tab, panes: sizes, chartFullscreen: full } = useStore(ui)
  const rect = shape && panesIn(shape, tab, { ticket: true, full, sizes, insets: bars }).ticket
  if (!shape || !rect) return null
  // half open it has a whole side of the fold, with the system's bars on it
  const clear = chooseLayout(shape).mode === 'split' ? clearIn(rect, shape, bars) : { top: 0, right: 0, bottom: 0, left: 0 }
  const height = rect.height - clear.top - clear.bottom
  return (
    <div
      className="ticketPanel"
      style={{ position: 'absolute', left: rect.x + clear.left, top: rect.y + clear.top, width: rect.width - clear.left - clear.right, height, '--foot': '0px', '--below': `${shape.height - rect.y - clear.top - height}px` }}
      data-testid="ticket-panel"
    >
      <Ticket
        close={
          <button type="button" className="tkStep tkClose" onClick={closeTicket} aria-label="Close ticket" data-testid="ticket-close">
            <Glyph name="xmark" size={14} tone="muted" />
          </button>
        }
      />
    </div>
  )
}

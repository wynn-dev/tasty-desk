// Where the ticket stands, over whichever tab is up: a sheet over a chart that
// goes on and can still be moved, or a panel beside it where the window is wide
// enough. The same ticket: what was typed stays through a fold.
import * as UI from 'one/ui'
import { chooseLayout, clearIn, noticesMost, panesIn } from '../lib/layout'
import { closeTicket, ticketOpen } from '../lib/nav'
import { ui } from '../lib/state'
import { useStore } from '../lib/store'
import { Notices } from './Notices'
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

/** Not modal: the chart behind it takes every touch the sheet does not. */
function TicketSheet({ open }: { open: boolean }) {
  const shape = useStore(windowShape)
  return (
    <UI.Sheet.Root open={open} modal={false} snapPoints={[0.5, 1]} defaultSnapPoint={0.5} onOpenChange={(o) => !o && closeTicket()}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <SheetBody tall open={open} testID="ticket-sheet" style={{ flex: 1, minHeight: 0, paddingTop: 16, '--below': '0px' }}>
            {/* the ones over the screens lie under this sheet */}
            <Notices most={noticesMost(shape?.height ?? 678)} />
            <Ticket />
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
      style={{ position: 'absolute', left: rect.x + clear.left, top: rect.y + clear.top, width: rect.width - clear.left - clear.right, height, '--below': `${shape.height - rect.y - clear.top - height}px` }}
      data-testid="ticket-panel"
    >
      <div className="row" style={{ flex: 'none', height: 44, padding: '0 6px 0 18px' }}>
        <span className="strong grow">Ticket</span>
        <button type="button" className="iconBtn" style={{ width: 44, height: 44 }} onClick={closeTicket} aria-label="Close ticket" data-testid="ticket-close">
          ✕
        </button>
      </div>
      <Ticket />
    </div>
  )
}

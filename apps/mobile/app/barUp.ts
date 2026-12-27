import { barSheet, ticketOpen } from '../lib/nav'
import { ui } from '../lib/state'
import { useStore } from '../lib/store'

/** Whether the glass bar is there. A sheet would let it show through, and a ticket beside the chart has the symbol and its own button. */
export function useBarUp(): boolean {
  const full = useStore(ui, (s) => s.chartFullscreen)
  const writing = useStore(ticketOpen)
  const sheet = useStore(barSheet, (s) => !!s)
  return !full && !writing && !sheet
}

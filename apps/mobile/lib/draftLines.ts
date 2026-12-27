// The order being written, as lines on the chart behind the ticket: its entry,
// its target and its stop. The chart draws every line that is here, with a
// handle where `draggable`, and moves one with moveDraftLine. A line is a price
// of the draft and nothing more: moving one drops a review, and sends nothing.
import { createStore } from './store'
import { ticketOpen } from './nav'
import { editTicket, ticketPhase, wasSent } from './orders'
import { ticket, ui } from './state'
import { stepPrice } from './ticks'
import { typePrice, type PriceField, type TicketDraft } from './ticket'
import { isLost, type Phase } from './ticketMachine'
import { pnl } from './format'

export type DraftLineId = 'entry' | 'trigger' | 'target' | 'stop'
export interface DraftLine {
  id: DraftLineId
  price: number
  /** "Buy 100", "Target +$810" */
  label: string
  draggable: boolean
}

const real = (v: number | undefined): v is number => v !== undefined && Number.isFinite(v) && v > 0

/** The price the order would open at: its stop for a stop order, none for a market one. */
export const entryOf = (d: TicketDraft): number | undefined => {
  const v = d.orderType === 'Market' ? undefined : d.orderType === 'Stop' ? d.stop : d.limit
  return real(v) ? v : undefined
}

/** What the whole order gains (or loses, below 0) if it is left at `price`. Undefined while its size, its entry or the contract's size is not known. */
export function gainAt(d: TicketDraft, price: number | undefined): number | undefined {
  const [l, ...others] = d.legs
  const entry = entryOf(d)
  if (!l || others.length || entry === undefined || !real(price) || !real(d.quantity)) return undefined
  const size = l.instrument.instrumentType === 'Equity' ? 1 : l.instrument.multiplier
  return size ? (price - entry) * (l.side === 'buy' ? 1 : -1) * d.quantity * l.ratio * size : undefined
}

/** Which price of the draft a line is. */
const fieldOf = (d: TicketDraft, id: DraftLineId): PriceField =>
  id === 'target' ? 'takeProfit' : id === 'stop' ? 'stopLoss' : id === 'trigger' || d.orderType === 'Stop' ? 'stop' : 'limit'

/** What was written can still be written over: no review of it is on the screen, and it is not on its way. */
export const isWriting = (p: Phase) => p.kind === 'editing' || (p.kind === 'failed' && !p.intent) || (p.kind === 'sent' && !wasSent(p))

/** The lines of this draft, whatever is on the chart. */
export function linesOf(d: TicketDraft, p: Phase): readonly DraftLine[] {
  const [l, ...others] = d.legs
  if (!l || others.length) return []
  const draggable = isWriting(p)
  // one that went out is the market's: the chart draws it as a working order
  if (p.kind === 'sent' && !draggable && !isLost(p)) return []
  const size = real(d.quantity) ? ` ${d.quantity * l.ratio}` : ''
  const exit = (name: string, price: number) => {
    const gain = gainAt(d, price)
    return gain === undefined ? name : `${name} ${pnl(gain, 0)}`
  }
  const lines: [DraftLineId, number | undefined, (price: number) => string][] = [
    ['entry', entryOf(d), () => `${l.side === 'buy' ? 'Buy' : 'Sell'}${size}`],
    ['trigger', d.orderType === 'Stop Limit' ? d.stop : undefined, () => 'Starts at'],
    ['target', d.bracket?.takeProfit, (v) => exit('Target', v)],
    ['stop', d.bracket?.stopLoss, (v) => exit('Stop', v)]
  ]
  return lines.flatMap(([id, price, label]) => (real(price) ? [{ id, price, label: label(price), draggable }] : []))
}

/** Only while the ticket is open over a chart of what it trades: an option's price is no price of its underlying. */
function here(): readonly DraftLine[] {
  const leg = ticket.get().legs[0]?.instrument
  const shown = ui.get().symbol
  if (!ticketOpen.get() || !leg || leg.symbol !== shown.symbol || leg.instrumentType !== shown.instrumentType) return []
  return linesOf(ticket.get(), ticketPhase.get())
}

export const draftLines = createStore<readonly DraftLine[]>(here())
const update = () => {
  const now = here()
  if (JSON.stringify(now) !== JSON.stringify(draftLines.get())) draftLines.set(now)
}
for (const s of [ticket, ticketPhase, ticketOpen, ui]) s.subscribe(update)

/** Put a line at the valid price nearest to `price`, as if it was typed. Nothing happens to one that cannot move now, or whose price steps are not known yet. */
export function moveDraftLine(id: DraftLineId, price: number) {
  if (!here().some((l) => l.id === id && l.draggable)) return
  editTicket((d) => {
    const to = stepPrice(d.legs[0].instrument, price, 0)
    const field = fieldOf(d, id)
    if (!real(to) || to === (field === 'limit' || field === 'stop' ? d[field] : d.bracket?.[field])) return d
    return typePrice(d, field, '', to)
  })
}

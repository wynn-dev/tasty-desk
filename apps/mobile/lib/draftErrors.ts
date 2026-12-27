// What is wrong with a price of the order being written, for the line under its
// field. Only what the field itself can show: a price that is missing is asked
// for by Review, and everything is checked again there and by the server.
import { entryOf } from './draftLines'
import { commaWords } from './priceText'
import { priceIn, type PriceField, type TicketDraft } from './ticket'
import { tickAt, type TickTable } from './ticks'

export type Mistakes = Partial<Record<PriceField, string>>

/** In a render, pass the table the store gave: the words follow the price steps as they are learnt. */
export function mistakesIn(d: TicketDraft, table?: TickTable): Mistakes {
  const found: Mistakes = {}
  const fields: PriceField[] = [
    ...(d.orderType === 'Limit' || d.orderType === 'Stop Limit' ? (['limit'] as const) : []),
    ...(d.orderType === 'Stop' || d.orderType === 'Stop Limit' ? (['stop'] as const) : []),
    ...(d.orderType !== 'Market' ? (['takeProfit', 'stopLoss'] as const) : [])
  ]
  for (const f of fields) {
    const { value, text } = priceIn(d, f)
    if (Number.isNaN(value)) found[f] = commaWords(text, value, (p) => d.legs[0] && tickAt(d.legs[0].instrument, p, table)) ?? 'Not a price'
  }
  const entry = entryOf(d)
  if (entry === undefined || d.legs.length !== 1 || d.orderType === 'Market') return found
  const long = d.legs[0].side === 'buy'
  for (const [f, above] of [['takeProfit', long], ['stopLoss', !long]] as const) {
    const v = d.bracket?.[f]
    if (v === undefined || Number.isNaN(v)) continue
    if (v === entry) found[f] = 'At the entry'
    else if (v > entry !== above) found[f] = above ? 'Below entry' : 'Above entry'
  }
  return found
}

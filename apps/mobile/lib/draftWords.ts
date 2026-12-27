// What the ticket says of the order being written, beside its fields.
import { nameOf, underlyingSymbol } from '@tasty-desk/core/symbols'
import { gainAt } from './draftLines'
import { exactPx, px } from './format'
import { contractWords, optionTerms } from './options'
import { dayWords, spreadName } from './reviewWords'
import { buildOrder, closesFuture, strategyOf, type PositionLookup, type TicketDraft, type TicketLeg } from './ticket'

/** "Dec 31", and the year when it is not this one. */
const day = (d: string, now: Date) => {
  const [md, y] = dayWords(d).split(', ')
  return Number(y) === now.getFullYear() ? md : `${md}, ${y}`
}

/** "NVDA", "NVDA 190 call" or "NVDA call spread", and "Dec 31". Legs that make no known spread are counted. */
export function draftTitle({ legs }: Pick<TicketDraft, 'legs'>, now = new Date()): { title: string; when: string } {
  if (!legs.length) return { title: '', when: '' }
  const [first] = legs
  const terms = legs.map((l) => optionTerms(l.instrument.symbol))
  const when = [...new Set(terms.flatMap((t) => t?.expiration ?? []))].sort().map((e) => day(e, now)).join(', ')
  if (legs.length === 1) {
    const words = contractWords(first.instrument.symbol)
    // one of a future names its series and month too: it keeps the contract's whole name
    return words && first.instrument.instrumentType === 'Equity Option' ? { title: `${words.root} ${legName(first)}`, when } : { title: nameOf(first.instrument.symbol, first.instrument.instrumentType), when: '' }
  }
  const roots = new Set(legs.map((l) => nameOf(l.instrument.symbol, l.instrument.instrumentType).split(' ')[0]))
  // SPXW beside SPX: the order goes by what both are on
  const root = roots.size > 1 ? underlyingSymbol(first.instrument.symbol) : [...roots][0]
  const s = strategyOf(legs)
  return { title: `${root} ${s ? spreadName(s.name, terms.every((t) => t?.type === 'P') ? 'P' : 'C') : `${legs.length} legs`}`, when }
}

/** "190 call"; anything that is no option by its name. */
export function legName(l: TicketLeg): string {
  const t = optionTerms(l.instrument.symbol)
  return t ? `${exactPx(t.strike).replace(/\.0+$/, '')} ${t.type === 'P' ? 'put' : 'call'}` : nameOf(l.instrument.symbol, l.instrument.instrumentType)
}

/** Each leg of an order: "190 call", and "SPXW 6850 call, Jan 8" where the legs are of several roots or days. */
export function legNames(legs: TicketLeg[], now = new Date()): string[] {
  const all = legs.map((l) => ({ ...contractWords(l.instrument.symbol), day: optionTerms(l.instrument.symbol)?.expiration }))
  const differ = (k: 'root' | 'day' | 'series') => new Set(all.filter((w) => w.day).map((w) => w[k])).size > 1
  const [root, date, series] = [differ('root'), differ('day'), differ('series')]
  return legs.map((l, n) => {
    const w = all[n]
    if (!w.day) return legName(l)
    return [`${root ? `${w.root} ` : ''}${legName(l)}`, date && day(w.day, now), series && w.series].filter(Boolean).join(', ')
  })
}

/** What one of it is called, for the size's own label. */
export const unitName = ({ legs }: Pick<TicketDraft, 'legs'>, quantity: number) => {
  const one = legs.length > 1 ? 'spread' : legs[0]?.instrument.instrumentType === 'Equity' ? 'share' : 'contract'
  return quantity === 1 ? one : `${one}s`
}

/** This order only brings a position down: it can carry no exits. */
export function isClosing(d: TicketDraft, position: PositionLookup): boolean {
  if (d.legs.length !== 1) return false
  const o = buildOrder(d, position)
  return / to Close$/.test(o.legs[0].action) || !!closesFuture(o, position)
}

/** What is gained at the target for each 1 lost at the stop: "2.1". */
export function rewardFor1(d: TicketDraft): string | undefined {
  const [gain, loss] = [gainAt(d, d.bracket?.takeProfit), gainAt(d, d.bracket?.stopLoss)]
  return gain !== undefined && loss !== undefined && gain > 0 && loss < 0 ? (gain / -loss).toFixed(1) : undefined
}

export interface Holding {
  /** below 0 when short */
  quantity: number
  /** undefined: not known */
  at?: number
}
export const holdingWords = ({ quantity, at }: Holding) => (quantity ? `${quantity < 0 ? '−' : ''}${Math.abs(quantity)}${at === undefined ? '' : ` at ${px(at)}`}` : 'None')

/** The position once this order filled at `price`. */
export function afterOrder(held: Holding, side: 'buy' | 'sell', quantity: number, price: number | undefined): Holding {
  const by = side === 'buy' ? quantity : -quantity
  const next = held.quantity + by
  if (!next) return { quantity: 0 }
  // less of the same, at what it was opened for
  if (held.quantity && Math.sign(by) !== Math.sign(held.quantity)) return { quantity: next, at: Math.sign(next) === Math.sign(held.quantity) ? held.at : price }
  if (!held.quantity) return { quantity: next, at: price }
  return { quantity: next, at: held.at === undefined || price === undefined ? undefined : (held.at * held.quantity + price * by) / next }
}

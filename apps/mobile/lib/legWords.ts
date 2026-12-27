// The picked legs in the bar's words: "Sell 190, buy 195 call" over
// "Credit 1.58, Dec 31". Pure; unit tested. What the legs share is said once.
import { easternDateOf } from '@tasty-desk/core/options'
import { nameOf, underlyingSymbol } from '@tasty-desk/core/symbols'
import { dayMonth } from './chain'
import { exactPx } from './format'
import { ems } from './gridFit'
import { contractWords, optionTerms } from './options'
import type { NetPrice } from './pricing'
import type { TicketDraft, TicketLeg } from './ticket'

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/** Dec 31, with the year once the month alone could mean two of them. */
export function dateWords(date: string, today = easternDateOf(Date.now())): string {
  const far = Date.parse(date) - Date.parse(today) > 300 * 86_400_000
  return far ? `${dayMonth(date)}, ${date.slice(0, 4)}` : dayMonth(date)
}

interface Words {
  symbol: string
  side: string
  count: string
  /** 190, or the whole name of what is no option */
  what: string
  right?: string
  date?: string
}

function wordsOf(l: TicketLeg, quantity: number, today?: string): Words {
  const o = optionTerms(l.instrument.symbol)
  const n = l.ratio * quantity
  const w = contractWords(l.instrument.symbol)
  return {
    // the root tells an SPXW from an SPX of the same day
    symbol: w?.root ?? underlyingSymbol(l.instrument.symbol),
    side: l.side,
    count: n === 1 ? '' : `${n} × `,
    what: o ? String(o.strike) : nameOf(l.instrument.symbol, l.instrument.instrumentType),
    right: o && (o.type === 'C' ? 'call' : 'put'),
    date: o && [dateWords(o.expiration, today), w?.series].filter(Boolean).join(' ')
  }
}

export interface LegWords {
  /** every leg */
  legs: string
  /** in place of them where they do not fit: how many, and between which strikes */
  short: string
  /** the date they share */
  date?: string
}

/** `followed`: the underlying the screens show; legs on another one name theirs. */
export function legWords({ legs, quantity }: Pick<TicketDraft, 'legs' | 'quantity'>, followed: string, today?: string): LegWords {
  const all = legs.map((l) => wordsOf(l, legs.length > 1 ? 1 : quantity, today))
  const shared = (k: 'right' | 'date' | 'symbol') => (all.every((w) => w[k] !== undefined && w[k] === all[0][k]) ? all[0]?.[k] : undefined)
  const [right, date, symbol] = [shared('right'), shared('date'), shared('symbol')]
  const said = all.map((w) => [`${w.side} ${w.count}${!symbol && w.right ? `${w.symbol} ` : ''}${w.what}`, !right && w.right, !date && w.date].filter(Boolean).join(' '))
  const lead = symbol && symbol !== followed ? `${symbol} ` : ''
  const line = said.join(', ') + (right ? ` ${right}` : '')
  if (!all.length) return { legs: '', short: '', date }
  // legs of two roots each say theirs; counted, they go by what the roots share
  const under = underlyingSymbol(legs[0].instrument.symbol)
  const counted = symbol ? lead : under !== followed ? `${under} ` : ''
  const strikes = all.filter((w) => w.right).map((w) => Number(w.what))
  const [lo, hi] = [Math.min(...strikes), Math.max(...strikes)]
  return {
    legs: lead ? lead + line : capital(line),
    short: legs.length > 1 ? `${counted}${legs.length} legs${lo < hi ? `, ${lo} to ${hi}` : ''}` : lead ? lead + line : capital(line),
    date
  }
}

/** Under the legs: paid or received at mid, how many spreads when it is more than one, and their date. */
export const priceWords = ({ legs, quantity }: Pick<TicketDraft, 'legs' | 'quantity'>, mid: NetPrice | undefined, date?: string): string =>
  [mid ? `${mid.effect} ${exactPx(mid.price)}` : 'No quote', legs.length > 1 && quantity > 1 && `${quantity} spreads`, date].filter(Boolean).join(', ')

/** The size a line is written at to stand whole in its room: at most `size`, never under 11 points. */
export const lineSize = (text: string, size: number, room: number): number => Math.max(11, Math.min(size, room / ems(text)))

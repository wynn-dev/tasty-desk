// The room a ticking number keeps, so that nothing beside it moves when it gains
// or loses a digit or a sign. Pure: from the previous close or the account's own
// size, never from the last tick.
import { dayChange, dayChangePct, money, pct, pnl, px, signed } from './format'
import { ems } from './gridFit'

export interface Slot {
  text: string
  /** the widest `text` is expected to get */
  widest: string
}

const slot = (text: string, ...others: string[]): Slot => ({ text, widest: others.reduce((a, b) => (ems(b) > ems(a) ? b : a), text) })

/** Points a slot takes at a text size: digits are all as wide as each other. */
export const slotWidth = (s: Slot, size: number) => Math.ceil(ems(s.widest) * size)

/** The last price and the day's change, with room for a day of 10% either way. */
export function quoteSlots(q: { last?: number; prevClose?: number; change?: number } | undefined): { last: Slot; change: Slot; percent: Slot } {
  const prev = q?.prevClose || q?.last
  const ch = dayChange(q)
  return {
    // below $1 a price has two more decimals
    last: slot(px(q?.last), px(prev), px(prev && prev * 1.1), px(prev && prev * 0.9)),
    change: slot(signed(ch), prev ? `+${(prev * 0.1).toFixed(2)}` : '+0.00'),
    percent: slot(pct(dayChangePct(q)), '+00.00%')
  }
}

/** An account's figure, with room for 10% more. */
export const moneySlot = (v: number | undefined): Slot => slot(money(v, 0), money(v && v * 1.1, 0))

/** The day's P/L: as wide as the whole account with a sign. */
export const daySlot = (day: number | undefined, netLiq: number | undefined): Slot => slot(pnl(day, 0), pnl(Math.abs(netLiq ?? 0) || undefined, 0))

// Numbers typed into a field, read the same way by every client: one plain
// number or none. Anything else is NaN, which every check refuses: never a guess.

/** Digits with at most one point. Blank is undefined; a sign, an exponent, hex or a comma is NaN. */
export function plainNumber(typed: string): number | undefined {
  const s = typed.trim()
  if (s === '') return undefined
  return /^(\d+\.?\d*|\.\d+)$/.test(s) ? Number(s) : NaN
}

/** The iPhone's price field shows a comma as the point: in many regions its number pad has only the comma. */
export const pricePoint = (typed: string): string => typed.replace(/,/g, '.')

/**
 * A price. A comma is the decimal sign (684,95 is 684.95) unless exactly three
 * digits follow it: 1,234 can also mean 1234, so it is refused, like every
 * price with a second comma or a point beside it.
 */
export const parsePrice = (typed: string): number | undefined => plainNumber(/^\s*\d*,(\d{0,2}|\d{4,})\s*$/.test(typed) ? pricePoint(typed) : typed)

/** Refused because of a comma. */
export const commaRefused = (typed: string): boolean => typed.includes(',') && Number.isNaN(parsePrice(typed))
export const USE_POINT = 'Use a point for decimals'

/** Whole numbers only; anything else is 0, which every ticket refuses. */
export const parseWhole = (typed: string): number => (/^\d+$/.test(typed.trim()) ? Number(typed) : 0)

/** A number as field text: every decimal an order can have (8), and never an exponent, which would not be read back. */
export const plainText = (v: number): string => (Number.isInteger(v) ? String(v) : v.toFixed(8).replace(/\.?0+$/, ''))

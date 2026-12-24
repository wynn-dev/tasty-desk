// Numbers typed into a field, read the same way by every client: one plain
// number or none. Anything else is NaN, which every check refuses: never a guess.

/** Digits with at most one point. Blank is undefined; a sign, an exponent, hex or a comma is NaN. */
export function plainNumber(typed: string): number | undefined {
  const s = typed.trim()
  if (s === '') return undefined
  return /^(\d+\.?\d*|\.\d+)$/.test(s) ? Number(s) : NaN
}

/**
 * The text of a price field. In many regions the number pad types a comma as
 * the decimal sign, so a comma is one: 684,95 is 684.95, never 68495. The
 * field shows the point, so what is read is what is shown.
 */
export const pricePoint = (typed: string): string => typed.replace(/,/g, '.')

export const parsePrice = (typed: string): number | undefined => plainNumber(pricePoint(typed))

/** Whole numbers only; anything else is 0, which every ticket refuses. */
export const parseWhole = (typed: string): number => (/^\d+$/.test(typed.trim()) ? Number(typed) : 0)

/** A number as field text: every decimal an order can have (8), and never an exponent, which would not be read back. */
export const plainText = (v: number): string => (Number.isInteger(v) ? String(v) : v.toFixed(8).replace(/\.?0+$/, ''))

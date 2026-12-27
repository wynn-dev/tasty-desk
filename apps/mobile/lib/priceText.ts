// Prices and quantities typed into a field: read by the same rules as on the Mac.
import { decimalsIn } from '@tasty-desk/core/orders'
import { exactPx } from './format'
import { parsePrice as parseTyped, pricePoint } from '@tasty-desk/core/typed'

export { parseWhole as parseQuantity } from '@tasty-desk/core/typed'

/** A step of 0.001, 0.0005, 0.125 …: such a price really has three decimals. */
const thirdDecimal = (step: number) => Math.abs(step * 100 - Math.round(step * 100)) > 1e-9
/** A whole number of steps, but for the noise of floating point. */
const onStep = (price: number, step: number) => Math.abs(price - Math.round(price / step) * step) < 1e-9

/**
 * A price, read as on the Mac: 1,234 can also mean 1234, so it is refused (NaN).
 * But many regions' number pads have no point, only the comma. So it is the
 * decimal 1.234 where the instrument's price step (`stepAt`, undefined while not
 * known) has that many decimals and 1.234 is on it: some futures, and stocks
 * under a dollar.
 */
export function parsePrice(typed: string, stepAt: (price: number) => number | undefined): number | undefined {
  const v = parseTyped(typed)
  if (!Number.isNaN(v) || !/^\s*\d*,\d{3}\s*$/.test(typed)) return v
  const decimal = Number(pricePoint(typed))
  const step = stepAt(decimal)
  return step !== undefined && thirdDecimal(step) && onStep(decimal, step) ? decimal : NaN
}

/** What a price's own field says of it: 6.10, as the prices beside it, and read back as the same price. */
export const fieldText = (price: number | undefined): string => (price === undefined || Number.isNaN(price) ? '' : exactPx(price))

/** Refused because of its comma. A comma alone is only the start of one. */
export const commaRefused = (typed: string, price: number | undefined): boolean => Number.isNaN(price) && typed.includes(',') && typed.trim() !== ','

/**
 * Why a comma was refused, as what to type instead: true for this instrument,
 * and possible on a number pad that has the comma but no point. It stands under
 * a third of the ticket's width, so it is a few words. Undefined when no comma
 * was refused. It only says why: what is a price is `parsePrice`'s alone.
 */
export function commaWords(typed: string, price: number | undefined, stepAt: (price: number) => number | undefined): string | undefined {
  if (!commaRefused(typed, price)) return undefined
  if (/[^\d,.\s]/.test(typed)) return 'Not a price'
  if (typed.includes('.')) return 'Comma or point'
  if (typed.indexOf(',') !== typed.lastIndexOf(',')) return 'Only one comma'
  // the price step has been learnt since it was typed
  if (!Number.isNaN(parsePrice(typed, stepAt))) return 'Type it again'
  const step = stepAt(Number(pricePoint(typed)))
  if (step === undefined) return '2 decimals for now'
  if (thirdDecimal(step)) return `Steps of ${exactPx(step)}`
  const most = decimalsIn(step)
  return most ? `Max ${most} decimal${most === 1 ? '' : 's'}` : 'No decimals'
}

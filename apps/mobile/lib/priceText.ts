// Prices and quantities typed into a field: read by the same rules as on the Mac.
import { exactPx } from './format'
import { parsePrice as parseTyped, pricePoint } from '@tasty-desk/core/typed'

export { parseWhole as parseQuantity, USE_POINT } from '@tasty-desk/core/typed'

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

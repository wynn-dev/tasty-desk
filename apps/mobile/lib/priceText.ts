// Prices typed into a field. In many regions the iPhone's number pad types a
// comma as the decimal sign, so a comma is one: 684,95 is 684.95, never 68495.
// The field shows the point (`priceText`), so what is read is what is shown.

export const priceText = (typed: string): string => typed.replace(/,/g, '.')

/** Blank is undefined. Text that is not one plain price is NaN, which every check refuses: never a guess. */
export function parsePrice(typed: string): number | undefined {
  const s = priceText(typed).trim()
  if (s === '') return undefined
  return /^(\d+\.?\d*|\.\d+)$/.test(s) ? Number(s) : NaN
}

/** Whole numbers only; anything else is 0, which the ticket refuses. */
export const parseQuantity = (typed: string): number => (/^\d+$/.test(typed.trim()) ? Number(typed) : 0)

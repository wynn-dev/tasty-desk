import { tickFor } from '@tasty-desk/core/orders'
import { describe, expect, it } from 'vitest'
import { commaRefused, parsePrice, parseQuantity } from '../lib/priceText'

const cents = () => 0.01
const unknown = () => undefined
/** A US stock: finer steps below a dollar only. */
const stock = (p: number) => tickFor({ tickSizes: [{ value: 0.0001, threshold: 1 }, { value: 0.01 }] }, p)

describe('typed prices', () => {
  it('reads the comma of a European number pad as the decimal sign', () => {
    for (const step of [cents, unknown, stock]) expect(['684,95', '0,65', '12,5', ',5', '1,'].map((t) => parsePrice(t, step))).toEqual([684.95, 0.65, 12.5, 0.5, 1])
  })

  it('refuses a comma with three digits after it: 1,234 is 1234 to many', () => {
    for (const step of [cents, unknown, stock, () => 0.05, () => 0.25, () => 1])
      for (const t of ['1,234', '12,345', ' 1,234 ', '1,234.50', '1,234,567']) {
        const v = parsePrice(t, step)
        expect(v, t).toBeNaN()
        expect(commaRefused(t, v), t).toBe(true)
      }
  })

  it('reads three digits as decimals where the price step has three or more', () => {
    for (const [t, price, step] of [['1,085', 1.085, 0.001], ['1,085', 1.085, 0.0005], ['1,085', 1.085, 0.00005], ['1,085', 1.085, 0.005], ['1,075', 1.075, 0.025], ['1,125', 1.125, 0.125], ['117,125', 117.125, 1 / 32]] as const) {
      expect(parsePrice(t, () => step), String(step)).toBe(price)
      for (const t of ['1,234.50', '1,234,567']) expect(parsePrice(t, () => step), t).toBeNaN()
    }
    // a decimal that is no price of the instrument is not what was meant
    for (const t of ['1,234', '117,531', '1,085']) {
      const v = parsePrice(t, () => 1 / 32)
      expect(v, t).toBeNaN()
      expect(commaRefused(t, v), t).toBe(true)
    }
    // a stock under a dollar has such steps, the same stock above it does not
    expect(parsePrice('0,125', stock)).toBe(0.125)
    expect(parsePrice(',125', stock)).toBe(0.125)
  })

  it('reads plain prices, also half typed ones', () => {
    expect(['684.95', '1.', '.05', ' 12 ', '0', '1234', '1.234'].map((t) => parsePrice(t, cents))).toEqual([684.95, 1, 0.05, 12, 0, 1234, 1.234])
    expect(parsePrice(' ', cents)).toBeUndefined()
  })

  it('refuses what is not one price instead of guessing', () => {
    for (const t of ['1,234.56', '1.2.3', '-1.05', '1e5', '.', ',', '$5', '1 2', 'NaN', 'Infinity']) expect(parsePrice(t, cents), t).toBeNaN()
    // not for its comma, or not yet
    for (const t of ['1.2.3', '.', ',']) expect(commaRefused(t, NaN), t).toBe(false)
  })

  it('takes whole quantities only', () => {
    expect(['10', '', '1,5', '1.5', '1,000', '-1', '1e3'].map(parseQuantity)).toEqual([10, 0, 0, 0, 0, 0, 0])
  })
})

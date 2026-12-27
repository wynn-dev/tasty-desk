import { tickFor } from '@tasty-desk/core/orders'
import { describe, expect, it } from 'vitest'
import { commaRefused, commaWords, fieldText, parsePrice, parseQuantity } from '../lib/priceText'

const cents = () => 0.01
const unknown = () => undefined
/** A US stock: finer steps below a dollar only. */
const stock = (p: number) => tickFor({ tickSizes: [{ value: 0.0001, threshold: 1 }, { value: 0.01 }] }, p)

describe('a price in its own field', () => {
  it('has the decimals of the prices beside it, and is read back as the same price', () => {
    expect([6.1, 625, 0.65, 1.085, 117.03125, 0.0001, 0].map(fieldText)).toEqual(['6.10', '625.00', '0.65', '1.085', '117.03125', '0.0001', '0.00'])
    expect([undefined, NaN].map(fieldText)).toEqual(['', ''])
    for (let c = 0; c < 200_000; c += 7) for (const p of [c / 100, c / 32, c / 10_000]) expect(parsePrice(fieldText(p), unknown)).toBe(Number(p.toFixed(8)))
  })
})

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

describe('why a comma was refused', () => {
  const why = (typed: string, step?: number) => commaWords(typed, parsePrice(typed, () => step), () => step)

  it('says what this instrument takes', () => {
    for (const [step, line] of [[0.01, 'Max 2 decimals'], [0.05, 'Max 2 decimals'], [0.25, 'Max 2 decimals'], [0.1, 'Max 1 decimal'], [0.5, 'Max 1 decimal'], [1, 'No decimals'], [5, 'No decimals'], [1 / 32, 'Steps of 0.03125'], [0.005, 'Steps of 0.005'], [undefined, '2 decimals for now']] as const)
      expect(why('1,234', step), String(step)).toBe(line)
    // a stock: by the step at that price
    expect(commaWords('1,234', NaN, stock)).toBe('Max 2 decimals')
  })

  it('can be followed with digits and a comma alone', () => {
    for (const step of [0.01, 0.05, 0.25, 0.1, 0.5, 1, 1 / 32, 0.005, undefined]) {
      const line = why('117,531', step)!
      const most = /^Max (\d)/.exec(line)?.[1] ?? (line === '2 decimals for now' ? 2 : 0)
      const follows = line.startsWith('Steps of') ? [1, 5, 17].map((n) => String(117 + n * Number(line.slice(9))).replace('.', ',')) : [`117${most ? ',' : ''}${'531'.slice(0, Number(most))}`]
      for (const t of follows) expect(parsePrice(t, () => step), `${line}: ${t}`).toBe(Number(t.replace(',', '.')))
    }
  })

  it('names a second comma, a point beside it, and what is no price', () => {
    for (const step of [0.01, 1 / 32, undefined]) expect(['1,234,567', '1,234.50', '-1,5', '1,2a'].map((t) => why(t, step))).toEqual(['Only one comma', 'Comma or point', 'Not a price', 'Not a price'])
  })

  it('says nothing of what is accepted, not typed yet, or refused for something else', () => {
    for (const t of ['0,65', '12,5', '1,', ',', '', '1234', '1.2.3']) expect(why(t, 0.01), t).toBeUndefined()
    expect(why('1,085', 0.005)).toBeUndefined()
  })
})

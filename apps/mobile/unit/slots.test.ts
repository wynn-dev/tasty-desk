import { describe, expect, it } from 'vitest'
import { daySlot, moneySlot, quoteSlots, slotWidth } from '../lib/slots'

const widths = (last: number, prevClose = 98.5) => Object.values(quoteSlots({ last, prevClose })).map((s) => slotWidth(s, 16))

describe('the header holds still', () => {
  it('whatever a price ticks to within 10% of the last close, its places keep their width', () => {
    for (const prev of [0.35, 0.95, 1, 1.05, 1.1, 4.02, 98.5, 690, 9999]) {
      const at = widths(prev, prev)
      for (const move of [-0.099, -0.05, -0.0001, 0.0001, 0.02, 0.099]) expect(widths(prev * (1 + move), prev), `${prev} ${move}`).toEqual(at)
    }
  })

  it('a wilder day still shows its number whole', () => {
    const { last, percent } = quoteSlots({ last: 1250, prevClose: 98.5 })
    expect(last.widest).toBe(last.text)
    expect(percent.widest).toBe(percent.text)
  })

  it("the day's P/L keeps one width from a loss to a gain, and before there is one", () => {
    const at = slotWidth(daySlot(undefined, 104_250), 13)
    for (const day of [-12_345, -999, -1, 0, 7, 1_000, 98_765]) expect(slotWidth(daySlot(day, 104_250), 13), String(day)).toBe(at)
  })

  it('net liq and buying power have room for another digit', () => {
    expect(slotWidth(moneySlot(99_990), 13)).toBe(slotWidth(moneySlot(100_010), 13))
  })

  it('nothing known yet takes no room but its dash', () => {
    expect(moneySlot(undefined)).toEqual({ text: '—', widest: '—' })
    expect(quoteSlots(undefined).last.text).toBe('—')
  })
})

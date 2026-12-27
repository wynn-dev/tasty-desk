import { describe, expect, it } from 'vitest'
import { figuresIn, figureWidth, oddsFigures, riskFigures } from '../lib/riskFigures'

const ORDER = ['Most you lose', 'Most you make', 'Breakeven', 'Chance', 'Theta']
const orders = {
  'a bought put': { maxLoss: -385, maxProfit: 67615, breakevens: [676.15] },
  'a sold call, which can lose without end': { maxLoss: null, maxProfit: 430, breakevens: [694.3] },
  'an iron condor': { maxLoss: -190, maxProfit: 310, breakevens: [681.9, 698.1] },
  'legs without a price': { breakevens: [] }
}

describe('what an order can lose and make', () => {
  for (const [what, r] of Object.entries(orders))
    it(`names the loss first at every width: ${what}`, () => {
      const all = [...riskFigures(r), ...oddsFigures(0.42, -31)]
      expect(all.map((f) => f.name)).toEqual(ORDER)
      const counts = new Set<number>()
      for (let room = 0; room <= 700; room++) {
        const shown = figuresIn(room, all)
        expect(shown.map((f) => f.name)).toEqual(ORDER.slice(0, shown.length))
        expect(shown.reduce((w, f) => w + figureWidth(f), 0)).toBeLessThanOrEqual(room)
        counts.add(shown.length)
      }
      // each of them drops out in its turn, from the last
      expect([...counts]).toEqual([0, 1, 2, 3, 4, 5])
    })

  it('gives the loss alone where one figure fits, however wide the gain is', () => {
    const one = (r: Parameters<typeof riskFigures>[0]) => figuresIn(figureWidth(riskFigures(r)[0]), riskFigures(r)).map((f) => [f.name, f.value])
    expect(one(orders['a bought put'])).toEqual([['Most you lose', '$385']])
    expect(one(orders['a sold call, which can lose without end'])).toEqual([['Most you lose', 'No limit']])
  })

  it('leaves the gain out too where a wide loss does not fit', () => {
    const wide = riskFigures({ maxLoss: -123_456_789_012, maxProfit: 5, breakevens: [] })
    expect(figureWidth(wide[1])).toBeLessThan(figureWidth(wide[0]))
    expect(figuresIn(figureWidth(wide[1]), wide)).toEqual([])
  })

  it('has the same order under the risk graph while nothing is known', () => {
    expect(riskFigures(null).map((f) => [f.name, f.value])).toEqual([['Most you lose', '–'], ['Most you make', '–'], ['Breakeven', '–']])
  })
})

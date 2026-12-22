import { DEFAULT_CHAIN_COLUMNS } from '@tasty-desk/core/options'
import { describe, expect, it } from 'vitest'
import { CHAIN_ROW, fitColumns } from '../lib/chain'
import { editNames, gridZoom, nameSize, WATCH, watchFit, watchName } from '../lib/gridFit'

const TEXT = [0.9, 1, 1.12, 1.35, 1.6, 2]
const whole = (n: number) => expect(n).toBeCloseTo(Math.round(n), 6)
const PANES = [232, 262, 300, 334, 402, 455.5, 466, 669, 951]

describe('tables at every text size and pane width', () => {
  for (const text of TEXT)
    for (const w of PANES) {
      it(`watchlist, ${w} points at ${Math.round(text * 100)}%`, () => {
        for (const dense of [false, true]) {
          const f = watchFit(w, text, dense)
          const cols = WATCH.symbol + WATCH.last + (f.pct ? WATCH.pct : 0) + (f.spark ? WATCH.spark : 0)
          expect(cols * f.zoom).toBeLessThanOrEqual(w + 0.5)
          expect(f.zoom).toBeGreaterThanOrEqual(0.85)
          expect(f.zoom).toBeLessThanOrEqual(text + 0.02)
          whole(f.zoom * f.row)
        }
      })

      it(`chain, ${w} points at ${Math.round(text * 100)}%`, () => {
        for (const price of [180, 6900]) {
          const f = fitColumns(DEFAULT_CHAIN_COLUMNS, w, price, text)
          const ids = f.side.map((c) => c.id)
          expect(ids).toContain('bid')
          expect(ids).toContain('ask')
          expect((f.strikeWidth + 2 * f.side.reduce((s, c) => s + c.width, 0)) * f.zoom).toBeCloseTo(w, 6)
          whole(f.zoom * CHAIN_ROW)
          // a price of its own length fits its cell (7.2 points a figure at 13)
          const bid = f.side.find((c) => c.id === 'bid')!
          if (w >= 262) expect(bid.width).toBeGreaterThanOrEqual((price > 999 ? 7 : 6) * 5.6)
        }
      })
    }

  it('grows as far as the reader asks where there is room', () => {
    expect(gridZoom(2, 951, 226, 46)).toBe(2)
    expect(watchFit(402, 1, false)).toMatchObject({ zoom: 1, row: 46, spark: true, pct: true })
    expect(watchFit(402, 2, false).spark).toBe(false)
    expect(watchFit(402, 2, false).zoom).toBeGreaterThan(1.7)
  })

  it('names an option on two lines that fit beside the price, in every pane at every text size', () => {
    expect(watchName('SPY   261224C00660000')).toEqual({ name: 'SPY 660C', sub: '12/24/26' })
    expect(watchName('GOOGL 270115P00292500')).toEqual({ name: 'GOOGL 292.5P', sub: '01/15/27' })
    expect(watchName('./ESH7 ESW 270108P6325')).toEqual({ name: '/ESH7 6325P', sub: '01/08/27 ESW' })
    expect(watchName('BRK/B')).toEqual({ name: 'BRK/B' })
    for (const text of TEXT)
      for (const w of PANES)
        for (const dense of [false, true]) {
          const f = watchFit(w, text, dense)
          const cols = WATCH.last + (f.pct ? WATCH.pct : 0) + (f.spark ? WATCH.spark : 0)
          expect((f.name + WATCH.pad + cols) * f.zoom).toBeLessThanOrEqual(w + 0.5)
          // on lines of 1.3, as laid out, and off the hairline: never into the next row
          expect((WATCH.name + WATCH.sub) * 1.3).toBeLessThan(f.row - 1)
          for (const s of ['SPY 660C', 'GOOGL 292.5P', '/ESH7 6325P', 'DOGE/USD', '01/08/27 ESW']) {
            const size = nameSize(s, f.name, 13.5)
            // SF Pro bold's widest figure is 0.65 of its size
            expect(s.length * 0.5 * size).toBeLessThanOrEqual(f.name)
            expect(size * f.zoom).toBeGreaterThan(6.5)
          }
        }
  })

  it('names every row of the editor so that it can be told apart', () => {
    expect(editNames(['SPY', 'SPY   261224C00660000', 'SPY   261224C00665000'])).toEqual(['SPY', 'SPY 660C 12/24/26', 'SPY 665C 12/24/26'])
    expect(editNames(['/ESH7', '/ESH7'])).toEqual(['/ESH7', '/ESH7'])
  })

  it('gives up the change where large text would stay small', () => {
    expect(watchFit(232, 1, true).pct).toBe(true)
    expect(watchFit(232, 2, true)).toMatchObject({ pct: false })
    expect(watchFit(232, 2, true).zoom).toBeGreaterThan(1.45)
    expect(watchFit(334, 2, true).pct).toBe(true)
  })

  it('leaves out columns before it gives up size', () => {
    const at = (t: number) => fitColumns(DEFAULT_CHAIN_COLUMNS, 466, 180, t)
    expect(at(1.35).side.length).toBeLessThan(at(1).side.length)
    expect(at(1.35).zoom).toBeGreaterThan(1.3)
  })
})

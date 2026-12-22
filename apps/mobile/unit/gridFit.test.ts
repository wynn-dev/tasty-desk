import { DEFAULT_CHAIN_COLUMNS } from '@tasty-desk/core/options'
import { describe, expect, it } from 'vitest'
import { CHAIN_ROW, fitColumns } from '../lib/chain'
import { gridZoom, WATCH, watchFit } from '../lib/gridFit'

const TEXT = [0.9, 1, 1.12, 1.35, 1.6, 2]
const whole = (n: number) => expect(n).toBeCloseTo(Math.round(n), 6)
const PANES = [232, 262, 300, 334, 402, 455.5, 466, 669, 951]

describe('tables at every text size and pane width', () => {
  for (const text of TEXT)
    for (const w of PANES) {
      it(`watchlist, ${w} points at ${Math.round(text * 100)}%`, () => {
        for (const dense of [false, true]) {
          const f = watchFit(w, text, dense)
          const cols = WATCH.symbol + WATCH.last + WATCH.pct + (f.spark ? WATCH.spark : 0)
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
    expect(watchFit(402, 1, false)).toEqual({ zoom: 1, row: 46, spark: true })
    expect(watchFit(402, 2, false).spark).toBe(false)
    expect(watchFit(402, 2, false).zoom).toBeGreaterThan(1.7)
  })

  it('leaves out columns before it gives up size', () => {
    const at = (t: number) => fitColumns(DEFAULT_CHAIN_COLUMNS, 466, 180, t)
    expect(at(1.35).side.length).toBeLessThan(at(1).side.length)
    expect(at(1.35).zoom).toBeGreaterThan(1.3)
  })
})

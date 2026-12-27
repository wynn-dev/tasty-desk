import { DEFAULT_CHAIN_COLUMNS } from '@tasty-desk/core/options'
import { describe, expect, it } from 'vitest'
import { CHAIN_ROW, fitColumns } from '../lib/chain'
import { EDIT, editNames, editText, ems, gridZoom, nameSize, WATCH, watchFit, watchName } from '../lib/gridFit'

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
    expect(watchName('./ESH7 ESW 270108P6325')).toEqual({ name: 'ESH7 6325P', sub: '01/08/27 (ESW)' })
    expect(watchName('BRK/B')).toEqual({ name: 'BRK/B' })
    for (const text of TEXT)
      for (const w of PANES)
        for (const dense of [false, true]) {
          const f = watchFit(w, text, dense)
          const cols = WATCH.last + (f.pct ? WATCH.pct : 0) + (f.spark ? WATCH.spark : 0)
          expect((f.name + WATCH.pad + cols) * f.zoom).toBeLessThanOrEqual(w + 0.5)
          // on lines of 1.3, as laid out, and off the hairline: never into the next row
          expect((WATCH.name + WATCH.sub) * 1.3).toBeLessThan(f.row - 1)
          for (const s of ['SPY 660C', 'GOOGL 292.5P', 'ESH7 6325P', 'DOGE/USD', '01/08/27 (ESW)']) {
            const size = nameSize(s, f.name, 13.5)
            // SF Pro bold's widest figure is 0.65 of its size
            expect(s.length * 0.5 * size).toBeLessThanOrEqual(f.name)
            expect(size * f.zoom).toBeGreaterThan(6.5)
          }
        }
  })

  describe('the list editor', () => {
    const NAMES = {
      day: ['SPXW  261223C06850000', 'SPXW  261224C06850000'],
      year: ['SPXW  261223C06850000', 'SPXW  271223C06850000'],
      strike: ['SPXW  261223C06850000', 'SPXW  261223C06855000'],
      side: ['SPXW  261223C06850000', 'SPXW  261223P06850000'],
      'short root': ['SPY   261224C00660000', 'SPY   261224P00660000'],
      'wide root': ['WWW   261223C00020000', 'WWW   261224C00020000'],
      'half strike': ['GOOGL 261224C00192500', 'GOOGL 261224C00197500'],
      series: ['./ESZ6 EW4Z6 261224C6900', './ESZ6 E4DZ6 261224C6900']
    }
    // iOS's semibold system font at the editor's 14 points, as measured on a Mac
    const LETTERS = [9.8, 9.37, 10.1, 10.21, 8.42, 8.08, 10.42, 10.6, 4.05, 7.94, 9.52, 8.04, 12.37, 10.47, 10.78, 9.08, 10.78, 9.36, 9.11, 8.96, 10.38, 9.7, 13.77, 9.8, 9.49, 9.24]
    const FIGURES = [9.15, 6.77, 8.65, 9, 9.24, 8.9, 9.18, 8.13, 9.28, 9.18]
    const wide = (s: string) =>
      [...s].reduce((n, c) => n + (/[A-Z]/.test(c) ? LETTERS[c.charCodeAt(0) - 65] : /\d/.test(c) ? FIGURES[Number(c)] : c === '…' ? 12.44 : c === ' ' ? 3.58 : 4.46), 0)
    const seen = (name: string, room: number) => {
      if (wide(name) <= room) return name
      let cut = name
      while (cut && wide(`${cut}…`) > room) cut = cut.slice(0, -1)
      return `${cut}…`
    }
    for (const [what, symbols] of Object.entries(NAMES))
      for (const pane of PANES)
        it(`shows two rows that differ in ${what} apart, ${pane} points wide`, () => {
          const list = ['SPY', ...symbols]
          const { names, fits } = editNames(list, EDIT.room(pane))
          // what does not fit the pane opens in a sheet: an iPhone 18 Pro's is the narrowest
          const room = EDIT.room(fits ? pane : 402)
          expect(names.slice(1).map((n) => seen(n, room))).toEqual(names.slice(1))
          expect(new Set(names).size).toBe(list.length)
        })

    it('puts the expiry before the strike, with the year where it fits or is needed', () => {
      expect(editNames(NAMES.day, 300).names).toEqual(['SPXW 12/23/26 6850C', 'SPXW 12/24/26 6850C'])
      expect(editNames(NAMES.day, 150)).toEqual({ names: ['SPXW 12/23 6850C', 'SPXW 12/24 6850C'], fits: true })
      expect(editNames(NAMES.year, 150)).toEqual({ names: ['SPXW 12/23/26 6850C', 'SPXW 12/23/27 6850C'], fits: false })
    })

    it('stays in the narrowest pane without options', () => {
      expect(editNames(['SPY', '/ESH7', 'BTC/USD'], EDIT.room(232))).toEqual({ names: ['SPY', '/ESH7', 'BTC/USD'], fits: true })
    })

    it('follow the text size, as far as every name stays whole', () => {
      const { names } = editNames(['SPY', '/ESH7', ...NAMES.day], EDIT.room(386))
      expect(editText(['SPY', 'NVDA'], EDIT.room(402, 2), 2)).toBe(2)
      for (const text of TEXT) {
        const scale = editText(names, EDIT.room(386, text), text)
        expect(scale).toBeLessThanOrEqual(text)
        expect(scale).toBeGreaterThanOrEqual(Math.min(1, text))
        for (const n of names) expect(ems(n) * EDIT.size * scale).toBeLessThanOrEqual(EDIT.room(386, text))
      }
      expect(editText(names, EDIT.room(386, 2), 2)).toBeGreaterThan(1.2)
    })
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

it('no sentence is wider than it is thought to be, so none is cut', () => {
  // points across in the system's bold face at 13, measured on macOS
  const drawn = { 'Offline since 18:45': 122.1, 'Offline 18:45': 84.5, 'Read only': 63.2, Connecting: 74.4, 'No quotes': 65.8, 'Refused by the server': 141.2, 'Sell 190, buy 195 call': 135.8 }
  for (const [text, width] of Object.entries(drawn)) {
    expect(ems(text) * 13, text).toBeGreaterThanOrEqual(width)
    expect(ems(text) * 13, text).toBeLessThan(width * 1.1)
  }
})

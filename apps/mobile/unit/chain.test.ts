import { DEFAULT_CHAIN_COLUMNS } from '@tasty-desk/core/options'
import type { ChainStrike, Quote } from '@tasty-desk/core/types'
import { describe, expect, it } from 'vitest'
import {
  cellText,
  centredOffset,
  CHAIN_ROW,
  chainHead,
  chainText,
  chainWindow,
  chosenColumns,
  count,
  coversMark,
  expirationLines,
  expiryDate,
  fitColumns,
  headerStats,
  keptOffset,
  moveText,
  openingOf,
  resized,
  volTools,
  opensAgain,
  optionPx,
  priceAway,
  rowAtCentre,
  sameMiddle,
  sumActivity,
  toggleColumn,
  windowIsOff
} from '../lib/chain'

const strikes = (from: number, to: number, step: number): ChainStrike[] => {
  const out: ChainStrike[] = []
  for (let k = from; k <= to + 1e-9; k += step) out.push({ strike: k, call: `C${k}`, put: `P${k}`, callStreamer: `.C${k}`, putStreamer: `.P${k}` } as ChainStrike)
  return out
}

describe('where the chain opens', () => {
  const all = strikes(100, 300, 2.5)

  it('is the money for a new opening only', () => {
    const at = { key: 'NVDA|0108|at', live: false }
    expect(opensAgain({ key: undefined, live: false, touched: false }, at)).toBe(true)
    const cached = { ...at, touched: false }
    expect(opensAgain(cached, at)).toBe(false)
    // yesterday's cached price turns live
    expect(opensAgain(cached, { ...at, live: true })).toBe(true)
    // the connection dropped: nothing to open at
    expect(opensAgain({ ...cached, live: true }, at)).toBe(false)
    // a leg was tapped, or the list scrolled: it stays where it is
    const touched = { ...at, touched: true }
    expect(opensAgain(touched, { ...at, live: true })).toBe(false)
    // another expiration
    expect(opensAgain(touched, { ...at, key: 'NVDA|0115|at' })).toBe(true)
  })

  it('stays put when a bar takes room, moving only to keep the row just tapped in view', () => {
    // 10 rows of 72 (the largest text) in 290 points, which become 244
    expect(keptOffset(100, 72, 244)).toBe(100)
    expect(keptOffset(100, 72, 244, 2 * 72)).toBe(100)
    // the row under the bar comes up by what the bar covers of it, no more
    expect(keptOffset(100, 72, 244, 4 * 72)).toBe(4 * 72 + 72 - 244)
    // cut off at the top
    expect(keptOffset(100, 72, 244, 72)).toBe(72)
  })

  it('keeps the same strikes in the middle when the phone turns or folds', () => {
    const was = { width: 402, height: 400, rowHeight: 36 }
    const now = { width: 874, height: 200, rowHeight: 36 }
    const y = sameMiddle(300, was, now, 60)
    expect(rowAtCentre(y, 36, 200, 60)).toBe(rowAtCentre(300, 36, 400, 60))
    const larger = { ...was, rowHeight: 72 }
    expect((sameMiddle(300, was, larger, 60) + 200) / 72).toBeCloseTo((300 + 200) / 36, 9)
    expect(sameMiddle(0, was, { ...now, height: 100 }, 5)).toBeLessThanOrEqual(5 * 36 - 100)
  })

  it('has the strike of a tapped position in it, however far from the money', () => {
    const rows = chainWindow(all, 182.3, undefined, 12, 270)
    const at = rows.findIndex((r) => r.strike === 270)
    expect(at).toBeGreaterThan(0)
    expect(rows.length - at).toBeGreaterThan(8)
    expect(rows.some((r) => r.strike === 182.5)).toBe(true)
    expect(chainWindow(all, 182.3, undefined, 12, 271)).toEqual(chainWindow(all, 182.3, undefined, 12))
  })
  it.each([
    { from: 500, to: 799, move: 14, tapped: 600 },
    { from: 675, to: 705, move: 4, tapped: 705 }
  ])('shows a tapped position at $tapped with the stock at 690', ({ from, to, move, tapped }) => {
    const rows = chainWindow(strikes(from, to, 1), 690, move, 12, tapped)
    const at = rows.findIndex((r) => r.strike === tapped)
    expect(at).toBeGreaterThanOrEqual(0)
    expect(rows.some((r) => r.strike === 690)).toBe(true)
    // the whole row is on the screen where the chain opens, at the largest text too
    for (const h of [CHAIN_ROW, CHAIN_ROW * 2]) {
      const y = centredOffset(at + 0.5, h, 380, rows.length)
      expect(at * h).toBeGreaterThanOrEqual(y)
      expect((at + 1) * h).toBeLessThanOrEqual(y + 380)
    }
  })

  it('moves no row when only its height changes, as when a strategy brings the staged bar before any row was touched', () => {
    const was = { width: 402, height: 445, rowHeight: 36 }
    expect(resized(209.5, was, { ...was, height: 399 }, 25)).toBe(209.5)
    expect(resized(209.5, { ...was, height: 399 }, was, 25)).toBe(209.5)
    // turned, or larger text: what was in the middle still is
    const turned = { width: 750, height: 200, rowHeight: 36 }
    expect(resized(209.5, was, turned, 25)).toBe(sameMiddle(209.5, was, turned, 25))
  })

  it('opens there again at every tap, also after a finger moved the rows', () => {
    const was = { key: openingOf('2027-01-08', { n: 1 }, true), live: true, touched: true }
    expect(opensAgain(was, { key: openingOf('2027-01-08', { n: 1 }, true), live: true })).toBe(false)
    expect(opensAgain(was, { key: openingOf('2027-01-08', { n: 2 }, true), live: true })).toBe(true)
  })

  it('takes the strikes around the money, out to the 2σ lines', () => {
    const near = chainWindow(all, 182.3, undefined, 12)
    expect([near[0].strike, near.at(-1)!.strike]).toEqual([152.5, 212.5])
    const wide = chainWindow(all, 182.3, 30, 12)
    expect(wide[0].strike).toBeLessThan(182.3 - 60)
    expect(wide.at(-1)!.strike).toBeGreaterThan(182.3 + 60)
  })

  it('stays inside the list, bounded, and works before there is a price', () => {
    expect(chainWindow([], 100, 5, 12)).toEqual([])
    expect(chainWindow(all, 101, undefined, 12)[0].strike).toBe(100)
    expect(chainWindow(strikes(1, 2000, 1), 1000, 400, 12).length).toBeLessThanOrEqual(121)
    expect(chainWindow(all, undefined, undefined, 12)).toHaveLength(25)
  })

  it('centres the money line whatever the height of the view', () => {
    const rows = 40
    for (const height of [180, 396, 540]) {
      const y = centredOffset(20, 36, height, rows)
      expect(y + height / 2).toBe(20 * 36)
      expect(rowAtCentre(y, 36, height, rows)).toBe(20)
    }
    expect(centredOffset(1, 36, 540, rows)).toBe(0)
    expect(centredOffset(39, 36, 540, rows)).toBe(rows * 36 - 540)
    expect(centredOffset(3, 36, 540, 6)).toBe(0) // shorter than the view
  })

  it('notices when the price has left the loaded rows', () => {
    const rows = chainWindow(all, 182.3, undefined, 12)
    expect(windowIsOff(rows, 184)).toBe(false)
    expect(windowIsOff(rows, 205)).toBe(true)
    expect(windowIsOff(rows, 155)).toBe(true)
    expect(windowIsOff(rows, undefined)).toBe(false)
  })
})

describe('columns that suit the width', () => {
  const ids = (w: number, max?: number) => fitColumns(chosenColumns(DEFAULT_CHAIN_COLUMNS), w, max).side.map((c) => c.id)

  it('keeps bid and ask on any phone and adds columns as it opens', () => {
    const iphone = ids(402)
    const closed = ids(466)
    const open = ids(951)
    for (const s of [iphone, closed, open]) expect(s.slice(-2)).toEqual(['bid', 'ask'])
    expect(iphone).toContain('delta')
    expect(closed.length).toBeGreaterThanOrEqual(iphone.length)
    expect(open).toEqual([...DEFAULT_CHAIN_COLUMNS])
  })

  it('fills the width exactly, and gives four-figure prices more room', () => {
    for (const w of [340, 402, 466, 611, 951]) {
      const f = fitColumns(chosenColumns(DEFAULT_CHAIN_COLUMNS), w)
      expect(f.strikeWidth + 2 * f.side.reduce((s, c) => s + c.width, 0)).toBeCloseTo(w, 6)
    }
    expect(ids(402, 6900).length).toBeLessThanOrEqual(ids(402, 180).length)
    // and so do the seven decimals of a yen option
    for (const w of [340, 402, 466, 611, 951]) {
      const bid = fitColumns(chosenColumns(DEFAULT_CHAIN_COLUMNS), w, 0.0095, 1, 0, 7).side.find((c) => c.id === 'bid')!
      expect(bid.width).toBeGreaterThan(9 * 6)
    }
  })

  it('shows the column chosen last first, in the chain\u2019s own order', () => {
    const shown = (chosen: Parameters<typeof fitColumns>[0], w = 402) => fitColumns(chosen, w).side.map((c) => c.id)
    const before = chosenColumns(DEFAULT_CHAIN_COLUMNS)
    expect(shown(before)).toEqual(['delta', 'bid', 'ask'])
    const gamma = toggleColumn(before, 'gamma')
    expect(shown(gamma)).toEqual(['gamma', 'bid', 'ask'])
    // off again, and what showed before is back
    expect(shown(toggleColumn(gamma, 'gamma'))).toEqual(['delta', 'bid', 'ask'])
    // off and on makes it the last one
    expect(shown(toggleColumn(toggleColumn(gamma, 'delta'), 'delta'))).toEqual(['delta', 'bid', 'ask'])
    // room for all of them: every one, whatever was chosen when
    expect(new Set(shown(gamma, 951))).toEqual(new Set([...gamma, 'bid', 'ask']))
  })

  it('reads what an older build saved, and nothing unknown', () => {
    expect(chosenColumns(undefined)).toEqual(chosenColumns(DEFAULT_CHAIN_COLUMNS))
    expect(chosenColumns(DEFAULT_CHAIN_COLUMNS).at(-1)).toBe('delta')
    expect(chosenColumns(['theta', 'nonsense', 'delta', 'theta', 'gamma'])).toEqual(['theta', 'delta', 'gamma'])
    expect(chosenColumns([])).toEqual([])
  })
})

describe('cells', () => {
  const q: Quote = { bid: 0.35, ask: 0.4, iv: 0.4567, delta: -0.254, gamma: 0.0123, theta: -0.05, volume: 12345, openInterest: 250_400 } as Quote
  const c = { strike: 180, call: false, spot: 182, t: 0.1 }

  it('writes prices to the tick and greeks short', () => {
    expect(optionPx(0.05)).toBe('0.05')
    expect(optionPx(0.015625, [{ value: 0.015625 }] as never)).toBe('0.0156')
    // four would be 0.0000
    expect(optionPx(0.0000435, [{ value: 0.0000005 }] as never)).toBe('0.0000435')
    expect(cellText('bid', q, c)).toBe('0.35')
    expect(cellText('spread', q, c)).toBe('0.05')
    expect(cellText('iv', q, c)).toBe('45.7')
    expect(cellText('delta', q, c)).toBe('−0.25')
    expect(cellText('volume', q, c)).toBe('12.3K')
    expect(cellText('oi', q, c)).toBe('250K')
    // out of the money: all of it is extrinsic
    expect(cellText('extrinsic', q, c)).toBe(cellText('mid', q, c))
    expect(Number(cellText('itm', q, c))).toBeGreaterThan(20)
    expect(cellText('bid', undefined, c)).toBe('—')
    expect(count(4_560_000)).toBe('4.6M')
  })

  it('writes moves and dates', () => {
    expect([moveText(5.214), moveText(31.44), moveText(212.3)]).toEqual(['±5.21', '±31.4', '±212'])
    expect(expiryDate('2026-12-24', '2026-12-22')).toBe('12/24')
    expect(expiryDate('2027-01-15', '2026-12-22')).toBe('01/15 ’27')
  })
})

describe('header', () => {
  const by = (m: Parameters<typeof headerStats>[0]) => Object.fromEntries(headerStats(m, '2026-12-22').map((s) => [s.id, s]))

  it('shows rank, percentile, HV and the difference in points', () => {
    const s = by({ symbol: 'NVDA', ivRank: 0.42, ivPercentile: 0.618, iv30: 0.45, hv30: 0.382, liquidityRating: 4, earnings: { date: '2027-01-28', timeOfDay: 'AMC' }, dividendExDate: '2026-12-03' } as never)
    expect(s.ivr.value).toBe('42%')
    expect(s.ivp.value).toBe('62%')
    expect(s.hv30.value).toBe('38.2%')
    expect(s.ivhv.value).toBe('+6.8')
    expect(s.earn).toMatchObject({ value: 'Jan 28', note: 'after close' })
    expect(s.exdiv).toMatchObject({ value: 'Dec 3', note: 'last', dim: true })
    expect(s.liq.value).toBe('4 / 5')
  })

  it('tells loading, missing and none apart', () => {
    expect(by(undefined).ivr.value).toBe('…')
    const s = by({ symbol: 'SPY' } as never)
    expect(s.ivr).toMatchObject({ value: 'n/a', dim: true })
    expect(s.earn).toMatchObject({ value: 'None', dim: true })
  })

  it('sums puts and calls over the expiration', () => {
    const rows = strikes(100, 102, 1)
    const quotes: Record<string, Partial<Quote>> = { '.C100': { volume: 10, openInterest: 100 }, '.P100': { volume: 5 }, '.P101': { volume: 7, openInterest: 50 } }
    expect(sumActivity(rows, (s) => quotes[s] as Quote | undefined)).toEqual({ callVolume: 10, callOi: 100, putVolume: 12, putOi: 50, counted: 2 })
  })
})

describe('what gives way in a low panel', () => {
  // the panel of an iPhone on its side, the Duo closed on its side, in tabletop, in the book, and a phone upright
  const panels = [250, 290, 298, 376, 419, 511, 607]
  const texts = [1, 1.35, 2]

  it('is the header: strikes show at every size, whatever is staged', () => {
    for (const height of panels)
      for (const text of texts) {
        const h = chainHead(height, text)
        const bars = Math.min(1.3, text)
        const above = (h.stats ? 37 : 0) + (h.strip ? 61 : 0) + 39 + 25
        const left = height - above * bars - h.staged
        const row = CHAIN_ROW * chainText(height, text)
        expect(left / row, `${height} pt at ${text}`).toBeGreaterThanOrEqual(1.99)
        // a volatility view: its readout and key too, unless they folded into the tools
        const vol = height - ((h.stats ? 37 : 0) + (h.strip ? 61 + 30 + 24 : 0) + 39) * bars - h.staged
        expect(vol, `${height} pt at ${text}`).toBeGreaterThanOrEqual(130)
      }
  })

  it('the stats go before the strip of expirations, and text shrinks only where two strikes would not fit', () => {
    const parts = (height: number, text: number) => (({ stats, strip }) => [stats && 'stats', strip && 'strip'].filter(Boolean).join(' '))(chainHead(height, text))
    expect(panels.map((h) => parts(h, 1))).toEqual(['', '', '', 'stats strip', 'stats strip', 'stats strip', 'stats strip'])
    expect(parts(607, 2)).toBe('stats strip')
    expect(parts(290, 2)).toBe('')
    for (const h of panels) expect(chainText(h, 1)).toBe(1)
    expect(chainText(607, 2)).toBe(2)
    expect(chainText(250, 2)).toBeLessThan(2)
  })
})

describe('the tag of the price', () => {
  it('gives way to the mark of a position, and to nothing else', () => {
    // rows of 36, the mark 14 over the lower edge of its row
    const marked = (r: number) => r === 3
    expect(coversMark(4 * 36 - 8, 36, 0, marked)).toBe(true)
    expect(coversMark(4 * 36, 36, 0, marked)).toBe(true)
    expect(coversMark(4 * 36 - 8 - 100, 36, 100, marked)).toBe(true)
    expect(coversMark(3 * 36, 36, 0, marked)).toBe(false)
    expect(coversMark(4 * 36 + 18, 36, 0, marked)).toBe(false)
    expect(coversMark(4 * 36 - 8, 36, 0, () => false)).toBe(false)
  })

  it('stands whole in the view, or the heading over the strikes says the price', () => {
    // a view of 432, the tag 7.5 to each side of the line
    expect([-1, 0, 7].map((y) => priceAway(y, 432))).toEqual(['above', 'above', 'above'])
    expect([7.5, 200, 424.5].map((y) => priceAway(y, 432))).toEqual([null, null, null])
    expect([425, 432, 433].map((y) => priceAway(y, 432))).toEqual(['below', 'below', 'below'])
  })
})

describe('an expiration\u2019s cell', () => {
  const v = { key: 'x', date: '2026-12-29', dte: 7, kind: 'W', root: 'SPXW', settlement: 'PM', t: 0.02, iv: 0.128, move: 118, movePct: 0.017 } as Parameters<typeof expirationLines>[0]

  it('names the root beside the days and IV, over the expected move', () => {
    expect(expirationLines(v)).toEqual(['7d · 12.8% · SPXW', '±118 · 1.7%'])
  })

  it('keeps the date, days and root on one line in a low panel', () => {
    expect(expirationLines(v, true)[0]).toBe('7d · SPXW')
  })
})

describe('the tools of a low volatility panel', () => {
  // the largest text, whose bars are at 130%: switch 156, a date with its year about 180, HEATMAP about 140, all five views about 560
  const tools = (width: number, day = 180) => volTools(width - 156 - day, 560, 140, 1.3)
  it('hold the figures beside one button for the views on a phone on its side', () => {
    expect(tools(750)).toEqual({ oneView: true, line: false })
    expect(tools(678)).toEqual({ oneView: true, line: false })
  })
  it('leave the figures a line of their own on the closed Duo, where they fit beside nothing', () => {
    expect(tools(466)).toEqual({ oneView: true, line: true })
  })
  it('show every view where there is room', () => {
    expect(tools(1200)).toEqual({ oneView: false, line: false })
  })
})

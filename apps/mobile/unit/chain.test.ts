import { DEFAULT_CHAIN_COLUMNS } from '@tasty-desk/core/options'
import type { ChainStrike, Quote } from '@tasty-desk/core/types'
import { describe, expect, it } from 'vitest'
import { cellText, centredOffset, chainStatsFit, chainWindow, count, expiryDate, fitColumns, headerStats, moveText, opensAgain, optionPx, rowAtCentre, sumActivity, windowIsOff } from '../lib/chain'

const strikes = (from: number, to: number, step: number): ChainStrike[] => {
  const out: ChainStrike[] = []
  for (let k = from; k <= to + 1e-9; k += step) out.push({ strike: k, call: `C${k}`, put: `P${k}`, callStreamer: `.C${k}`, putStreamer: `.P${k}` } as ChainStrike)
  return out
}

describe('where the chain opens', () => {
  const all = strikes(100, 300, 2.5)

  it("opens again when yesterday's cached price turns live, and never under a finger", () => {
    const at = { key: 'NVDA|0108|at', viewport: 400, ids: '25|150|210', live: false }
    expect(opensAgain({ key: undefined, viewport: 0, ids: '', live: false, dragged: false }, at)).toBe(true)
    const cached = { ...at, dragged: false }
    expect(opensAgain(cached, at)).toBe(false)
    expect(opensAgain(cached, { ...at, live: true })).toBe(true)
    // a fold, or other rows around a moved price
    expect(opensAgain(cached, { ...at, viewport: 500 })).toBe(true)
    expect(opensAgain(cached, { ...at, ids: '25|160|220' })).toBe(true)
    // the connection dropped: nothing to open at
    expect(opensAgain({ ...cached, live: true }, at)).toBe(false)
    const dragged = { ...at, dragged: true }
    expect(opensAgain(dragged, { ...at, live: true, viewport: 500, ids: 'x' })).toBe(false)
    // another expiration
    expect(opensAgain(dragged, { ...at, key: 'NVDA|0115|at' })).toBe(true)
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
  const ids = (w: number, max?: number) => fitColumns(DEFAULT_CHAIN_COLUMNS, w, max).side.map((c) => c.id)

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
      const f = fitColumns(DEFAULT_CHAIN_COLUMNS, w)
      expect(f.strikeWidth + 2 * f.side.reduce((s, c) => s + c.width, 0)).toBeCloseTo(w, 6)
    }
    expect(ids(402, 6900).length).toBeLessThanOrEqual(ids(402, 180).length)
  })
})

describe('cells', () => {
  const q: Quote = { bid: 0.35, ask: 0.4, iv: 0.4567, delta: -0.254, gamma: 0.0123, theta: -0.05, volume: 12345, openInterest: 250_400 } as Quote
  const c = { strike: 180, call: false, spot: 182, t: 0.1 }

  it('writes prices to the tick and greeks short', () => {
    expect(optionPx(0.05)).toBe('0.05')
    expect(optionPx(0.015625, [{ value: 0.015625 }] as never)).toBe('0.0156')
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

describe('the stats over the chain', () => {
  it('give way in a low panel, and to large text, so four strikes show', () => {
    // the panel closed, on its side, in tabletop, in the book and on an iPhone
    const shown = (height: number) => [1, 1.35, 2].map((t) => chainStatsFit(height, t))
    expect(shown(298)).toEqual([false, false, false])
    expect(shown(376)).toEqual([true, false, false])
    expect(shown(419)).toEqual([true, false, false])
    expect(shown(511)).toEqual([true, true, false])
    expect(shown(607)).toEqual([true, true, true])
  })
})

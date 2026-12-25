// Position prices, totals and what the heading of a group opens.
import type { Position } from '@tasty-desk/core/types'
import { describe, expect, it } from 'vitest'
import { groupPositions, headingOf, totals, viewOf } from '../lib/pnl'

const now = new Date('2026-12-23T12:00:00')
const held = (symbol: string, underlying: string, instrumentType: Position['instrumentType'], streamerSymbol?: string) => ({ stale: false, p: { key: symbol, symbol, underlying, instrumentType, streamerSymbol, quantity: 1 } as Position })
const heading = (...views: ReturnType<typeof held>[]) => {
  const [g] = groupPositions(views)
  return { name: g.underlying, opens: headingOf(g, now) }
}
const es = (code: string) => held(`/ES${code}`, '/ES', 'Future', `/ES${code[0]}2${code[1]}:XCME`)

describe('the heading of a group of positions', () => {
  it('opens the contract held, never the product, which has no quotes', () => {
    expect(heading(es('H7'))).toEqual({ name: '/ES', opens: { symbol: '/ESH7', instrumentType: 'Future', streamerSymbol: '/ESH27:XCME' } })
  })

  it('opens the nearest of several, also over the turn of the year and of the decade', () => {
    expect(heading(es('M7'), es('H7'), es('U7')).opens?.symbol).toBe('/ESH7')
    expect(heading(es('H7'), es('Z6')).opens?.symbol).toBe('/ESZ6')
    expect(heading(held('/CLF0', '/CL', 'Future', '/CLF30:XNYM'), held('/CLZ9', '/CL', 'Future', '/CLZ29:XNYM')).opens?.symbol).toBe('/CLZ9')
  })

  it('opens nothing with only options on it held, or before the server has said the name of its quotes', () => {
    expect(heading(held('./ESH7 ESWF7 270108P6325', '/ES', 'Future Option', './ESWF27P6325:XCME')).opens).toBeUndefined()
    expect(heading(held('/ESH7', '/ES', 'Future')).opens).toBeUndefined()
  })

  it('opens a stock itself, with or without shares of it', () => {
    const spy = { symbol: 'SPY', instrumentType: 'Equity', streamerSymbol: 'SPY' }
    expect(heading(held('SPY   261230C00700000', 'SPY', 'Equity Option', '.SPY261230C700')).opens).toEqual(spy)
    expect(heading(held('SPY', 'SPY', 'Equity', 'SPY'), held('SPY   261230C00700000', 'SPY', 'Equity Option', '.SPY261230C700')).opens).toEqual(spy)
  })
})

describe('position totals', () => {
  const shares = { ...held('SPY', 'SPY', 'Equity', 'SPY'), open: 100, day: 50, delta: 10 }
  const option = held('SPY   261230C00700000', 'SPY', 'Equity Option', '.SPY261230C700')

  const p = { ...option.p, averageOpenPrice: 3, closePrice: 4, multiplier: 100, realizedDayGain: 0, createdAt: '2020-01-02' }
  const q = { bid: 4, ask: 6, delta: 0.4, theta: -0.1 }

  it('keeps quiet subscribed prices current with or without a change timestamp', () => {
    for (const quote of [q, { ...q, ts: Date.now() - 3_600_000 }]) {
      expect(viewOf(p, quote, true)).toMatchObject({ mark: 5, open: 200, day: 100, delta: 40, theta: -10, stale: false })
    }
  })

  it('keeps a cached mark and dims every sum containing it until the price returns', () => {
    const cached = viewOf(p, q, false)
    expect(cached).toMatchObject({ mark: 5, open: 200, day: 100, stale: true })
    expect(totals([shares, cached])).toMatchObject({ day: 150, open: 300, stale: true })
    expect(totals([shares, viewOf(p, q, true)])).toMatchObject({ day: 150, open: 300, stale: false })
  })

  it('keeps the mark but omits unsized exposure from the row, group and account', () => {
    const missing = viewOf({ ...p, multiplier: undefined }, q, true)
    expect(missing).toMatchObject({ mark: 5, day: undefined, open: undefined, delta: undefined, theta: undefined })
    expect(groupPositions([shares, missing])[0]).toMatchObject({ day: 50, open: 100, stale: true, delta: undefined, theta: undefined })
    expect(totals([missing])).toMatchObject({ day: undefined, open: undefined, stale: true })
  })

  it('dims a position the server says is not current, and every sum containing it, at a fresh price', () => {
    const v = viewOf({ ...p, stale: true }, q, true)
    expect(v).toMatchObject({ mark: 5, open: 200, day: 100, stale: true })
    expect(totals([shares, v]).stale).toBe(true)
  })

  it('dims partial totals even when the quote is fresh but the opening cost is missing', () => {
    const missing = viewOf({ ...p, averageOpenPrice: undefined, createdAt: new Date().toISOString() }, q, true)
    expect(missing).toMatchObject({ mark: 5, day: undefined, open: undefined })
    expect(totals([missing])).toMatchObject({ day: undefined, open: undefined, stale: true })
    expect(groupPositions([shares, missing])[0]).toMatchObject({ day: 50, open: 100, stale: true })
    expect(totals([shares, missing])).toMatchObject({ day: 50, open: 100, stale: true })
  })

  it('keeps what a position closed today realized, and dims the day while that is not known', () => {
    const gains = [{ symbol: 'MSFT', realizedDayGain: 40 }]
    expect(totals([shares], { gains, complete: true })).toMatchObject({ day: 90, open: 100, stale: false })
    expect(totals([], { gains, complete: true })).toMatchObject({ day: 40, stale: false })
    expect(totals([], { gains: [...gains, { symbol: 'AAPL', realizedDayGain: -40 }], complete: true })).toMatchObject({ day: 0, stale: false })
    expect(totals([shares], { gains: [], complete: false })).toMatchObject({ day: 50, stale: true })
    expect(totals([], { gains: [], complete: false })).toMatchObject({ day: undefined, stale: true })
  })

  it('uses the previous close like the Mac and dims the result', () => {
    const atClose = viewOf({ ...p, realizedDayGain: 7 }, undefined, false)
    expect(atClose).toMatchObject({ mark: 4, open: 100, day: 7, stale: true })
    expect(totals([shares, atClose])).toMatchObject({ day: 57, open: 200, stale: true })
  })

  it('dims the subtotal of priced holdings and leaves a dash when none have a price', () => {
    const missing = viewOf({ ...p, closePrice: 0, realizedDayGain: 7 }, undefined, false)
    expect(missing.mark).toBeUndefined()
    expect(totals([missing])).toMatchObject({ day: undefined, open: undefined, stale: true })
    for (const rows of [[shares, missing], [missing, shares]]) {
      const [group] = groupPositions(rows)
      expect(group).toMatchObject({ day: 50, open: 100, stale: true })
      expect(group.delta).toBeUndefined()
      expect(group.theta).toBeUndefined()
    }
  })

  it('keeps complete totals including a real zero, without inventing missing greeks', () => {
    const [group] = groupPositions([shares, { ...option, open: -75, day: -50, theta: -1 }])
    expect(group).toMatchObject({ day: 0, open: 25, stale: false, theta: -1 })
    expect(group.delta).toBeUndefined()
  })
})

import type { Instrument } from '@tasty-desk/core/types'
import { describe, expect, it } from 'vitest'
import { buildBracket, buildOrder, describeOrder, emptyDraft, stageLeg, strategyName, validateDraft, type TicketDraft } from '../lib/ticket'

const AAPL: Instrument = { symbol: 'AAPL', instrumentType: 'Equity', streamerSymbol: 'AAPL' }
const opt = (sym: string): Instrument => ({ symbol: sym, instrumentType: 'Equity Option', streamerSymbol: `.${sym}`, underlying: 'SPY', multiplier: 100 })
const C600 = opt('SPY   261218C00600000')
const C605 = opt('SPY   261218C00605000')
const P590 = opt('SPY   261218P00590000')
const P585 = opt('SPY   261218P00585000')
const flat = () => 0

describe('ticket', () => {
  it('spells out the exact order on the send button', () => {
    const d: TicketDraft = { ...emptyDraft(), legs: [{ instrument: AAPL, side: 'buy', ratio: 1 }], limit: 277.95 }
    expect(describeOrder(d, 'production', flat)).toBe('BUY 1 AAPL · LMT 277.95 · DAY · LIVE')
    expect(describeOrder({ ...d, orderType: 'Market', tif: 'Day' }, 'mock', flat)).toBe('BUY 1 AAPL · MKT · DAY · SIM')
    expect(describeOrder({ ...d, tif: 'GTC Ext' }, 'sandbox', flat)).toBe('BUY 1 AAPL · LMT 277.95 · GTC EXT · SANDBOX')
  })

  it('closes against an existing position', () => {
    const d: TicketDraft = { ...emptyDraft(), legs: [{ instrument: AAPL, side: 'sell', ratio: 1 }], quantity: 10, limit: 280 }
    expect(buildOrder(d, () => 100).legs[0].action).toBe('Sell to Close')
    expect(buildOrder(d, flat).legs[0].action).toBe('Sell to Open')
    expect(describeOrder(d, 'production', () => 100)).toBe('SELL TO CLOSE 10 AAPL · LMT 280 · DAY · LIVE')
  })

  it('builds a vertical with net price and effect', () => {
    let d = stageLeg(emptyDraft(), C600, 'buy', false)
    d = stageLeg(d, C605, 'sell', true)
    d = { ...d, quantity: 2, limit: 1.25 }
    const o = buildOrder(d, flat)
    expect(o.priceEffect).toBe('Debit')
    expect(o.legs.map((l) => [l.symbol, l.quantity, l.action])).toEqual([
      ['SPY   261218C00600000', 2, 'Buy to Open'],
      ['SPY   261218C00605000', 2, 'Sell to Open']
    ])
    expect(strategyName(d.legs)).toBe('VERTICAL')
    expect(describeOrder(d, 'production', flat)).toBe('BUY 2 SPY 12/18 600/605C VERTICAL · LMT 1.25 DB · DAY · LIVE')
  })

  it('names straddles and iron condors', () => {
    const P600 = opt('SPY   261218P00600000')
    expect(strategyName([{ instrument: C600, side: 'buy', ratio: 1 }, { instrument: P600, side: 'buy', ratio: 1 }])).toBe('STRADDLE')
    expect(
      strategyName([
        { instrument: P590, side: 'sell', ratio: 1 },
        { instrument: P585, side: 'buy', ratio: 1 },
        { instrument: C600, side: 'sell', ratio: 1 },
        { instrument: C605, side: 'buy', ratio: 1 }
      ])
    ).toBe('IRON CONDOR')
  })

  it('toggles and flips staged legs', () => {
    let d = stageLeg(emptyDraft(), C600, 'buy', false)
    d = stageLeg(d, C600, 'sell', true)
    expect(d.legs).toHaveLength(1)
    expect(d.legs[0].side).toBe('sell')
    d = stageLeg(d, C600, 'sell', true)
    expect(d.legs).toHaveLength(0)
  })

  it('validates before review', () => {
    expect(validateDraft(emptyDraft(), flat)[0]).toMatch(/Pick a symbol/)
    const d: TicketDraft = { ...emptyDraft(), legs: [{ instrument: AAPL, side: 'buy', ratio: 1 }] }
    expect(validateDraft(d, flat)).toEqual(['Enter a limit price'])
    expect(validateDraft({ ...d, limit: 100, bracket: { takeProfit: 90 } }, flat)[0]).toMatch(/Take-profit must be above/)
    expect(validateDraft({ ...d, limit: 100, bracket: { takeProfit: 110, stopLoss: 95 } }, flat)).toEqual([])
  })

  it('makes OTOCO brackets with GTC exits for day entries', () => {
    const d: TicketDraft = { ...emptyDraft(), legs: [{ instrument: AAPL, side: 'buy', ratio: 1 }], limit: 100, bracket: { takeProfit: 110, stopLoss: 95 } }
    expect(buildBracket(d, flat)).toMatchObject({ takeProfit: 110, stopLoss: 95, exitTif: 'GTC' })
    expect(describeOrder(d, 'production', flat)).toBe('BUY 1 AAPL · LMT 100 · TP 110 / SL 95 · DAY · LIVE')
  })
})

import { toApiBracket, toApiOrder } from '@tasty-desk/core/orders'
import type { Instrument, Order } from '@tasty-desk/core/types'
import { describe, expect, it } from 'vitest'
import { buildBracket, buildOrder, describeChange, describeIntent, describeOrder, dropLeg, emptyDraft, flipLeg, intentPrice, nudgePrice, stageLeg, strategyOf, validateDraft, withOrderType, type TicketDraft, type TicketLeg } from '../lib/ticket'
import { intentOf } from './intents'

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
    expect(strategyOf(d.legs)?.name).toBe('VERTICAL')
    expect(describeOrder(d, 'production', flat)).toBe('BUY 2 SPY 12/18 600/605C VERTICAL · LMT 1.25 DB · DAY · LIVE')
  })

  it('names a strategy only when its legs prove it', () => {
    const o = (sym: string, x: string, side: 'buy' | 'sell', ratio = 1): TicketLeg => ({ instrument: opt(`${sym.padEnd(6)}${x.slice(0, 7)}${String(Number(x.slice(7)) * 1000).padStart(8, '0')}`), side, ratio })
    const words = (...legs: TicketLeg[]) => describeOrder({ ...emptyDraft(), legs, limit: 1, priceEffect: 'Debit' }, 'mock', flat).replace(' · LMT 1 DB · DAY · SIM', '')

    expect(words(o('SPY', '261218C600', 'buy'), o('SPY', '261218C605', 'sell'))).toBe('BUY 1 SPY 12/18 600/605C VERTICAL')
    expect(words(o('SPY', '261218P595', 'buy'), o('SPY', '261218P600', 'sell'))).toBe('SELL 1 SPY 12/18 595/600P VERTICAL')
    expect(words(o('SPY', '261218C600', 'buy'), o('SPY', '261218P600', 'buy'))).toBe('BUY 1 SPY 12/18 600CP STRADDLE')
    expect(words(o('SPY', '261218C605', 'sell'), o('SPY', '261218P595', 'sell'))).toBe('SELL 1 SPY 12/18 595/605CP STRANGLE')
    expect(words(o('SPY', '261218C600', 'sell'), o('SPY', '270115C600', 'buy'))).toBe('BUY 1 SPY 12/18/26-01/15/27 600C CALENDAR')
    expect(words(o('SPY', '261218C600', 'buy'), o('SPY', '261218C605', 'sell', 2), o('SPY', '261218C610', 'buy'))).toBe('BUY 1 SPY 12/18 600/605/610C BUTTERFLY')
    const condor = [o('SPY', '261218P590', 'sell'), o('SPY', '261218P585', 'buy'), o('SPY', '261218C600', 'sell'), o('SPY', '261218C605', 'buy')]
    expect(words(...condor)).toBe('SELL 1 SPY 12/18 585/590/600/605PC IRON CONDOR')
    expect(words(condor[1], o('SPY', '261218P600', 'sell'), condor[2], condor[3])).toBe('SELL 1 SPY 12/18 585/600/605PC IRON FLY')

    // anything else lists every leg
    const listed = (...legs: TicketLeg[]) => {
      expect(strategyOf(legs)).toBeNull()
      return words(...legs)
    }
    // three calls bought are no butterfly, nor is one with uneven wings
    expect(listed(o('SPY', '261218C660', 'buy'), o('SPY', '261218C665', 'buy'), o('SPY', '261218C670', 'buy'))).toBe('BUY 1 SPY 12/18 660C / BUY 1 SPY 12/18 665C / BUY 1 SPY 12/18 670C')
    listed(o('SPY', '261218C600', 'buy'), o('SPY', '261218C605', 'sell', 2), o('SPY', '261218C620', 'buy'))
    // another underlying
    expect(listed(o('SPY', '261218C685', 'buy'), o('AAPL', '261218C277.5', 'sell'))).toBe('BUY 1 SPY 12/18 685C / SELL 1 AAPL 12/18 277.5C')
    listed(condor[0], condor[1], condor[2], o('QQQ', '261218C605', 'buy'))
    listed(o('SPY', '261218C600', 'sell'), o('QQQ', '270115C600', 'buy'))
    // sides and ratios
    listed(o('SPY', '261218C600', 'buy'), o('SPY', '261218C605', 'sell', 2))
    listed(o('SPY', '261218C600', 'buy'), o('SPY', '261218C605', 'buy'))
    listed(o('SPY', '261218C600', 'buy'), o('SPY', '261218P600', 'sell'))
    listed(...condor.map((l) => ({ ...l, side: 'buy' as const })))
    listed(o('SPY', '261218C600', 'buy'), o('SPY', '270115C600', 'buy'))
    // the put above the call
    listed(o('SPY', '261218C595', 'buy'), o('SPY', '261218P605', 'buy'))
    listed({ instrument: AAPL, side: 'buy', ratio: 100 }, o('AAPL', '261218C300', 'sell'))
  })

  it('says when a spread closes, and lists the legs of a roll', () => {
    const d: TicketDraft = { ...stageLeg(stageLeg(emptyDraft(), C600, 'sell', false), C605, 'buy', true), limit: 1, priceEffect: 'Credit' }
    const held = (...long: string[]) => (s: string) => (s === C605.symbol ? -1 : long.includes(s) ? 1 : 0)
    expect(describeOrder(d, 'mock', held(C600.symbol))).toBe('SELL TO CLOSE 1 SPY 12/18 600/605C VERTICAL · LMT 1 CR · DAY · SIM')
    expect(describeOrder(d, 'mock', held())).toBe('SELL 1 SPY 12/18 600C / BUY TO CLOSE 1 SPY 12/18 605C · LMT 1 CR · DAY · SIM')
  })

  it('keeps no price, exit or order type when the legs change', () => {
    const priced: TicketDraft = { ...emptyDraft(), legs: [{ instrument: C600, side: 'buy', ratio: 1 }], quantity: 3, tif: 'GTC', orderType: 'Stop Limit', limit: 5, stop: 4, bracket: { takeProfit: 9, stopLoss: 1 } }
    const bare = { orderType: 'Limit', limit: undefined, stop: undefined, priceEffect: undefined, bracket: undefined }
    expect(flipLeg(priced, 0, 'sell')).toMatchObject({ ...bare, quantity: 3, tif: 'GTC', legs: [{ side: 'sell' }] })
    expect(flipLeg(priced, 0, 'buy')).toBe(priced)
    const two = stageLeg(priced, C605, 'sell', true)
    expect(two).toMatchObject({ ...bare, quantity: 3 })
    expect(stageLeg({ ...two, limit: 1, priceEffect: 'Debit' }, C605, 'buy', true)).toMatchObject({ ...bare, legs: [{ side: 'buy' }, { side: 'buy' }] })
    expect(dropLeg({ ...two, limit: 1, priceEffect: 'Debit' }, 1)).toMatchObject({ ...bare, legs: [{ instrument: C600 }] })
    // other legs instead of these are a new order: 3 contracts are not 3 of the next one
    expect(stageLeg(priced, C605, 'sell', false)).toEqual({ ...emptyDraft(), legs: [{ instrument: C605, side: 'sell', ratio: 1 }] })
    expect(dropLeg(priced, 0)).toEqual(emptyDraft())
  })

  it('takes the exits off a market order, which cannot have any', () => {
    const d: TicketDraft = { ...emptyDraft(), legs: [{ instrument: AAPL, side: 'buy', ratio: 1 }], tif: 'GTC', limit: 100, bracket: { takeProfit: 110, stopLoss: 95 } }
    const market = withOrderType(d, 'Market')
    expect(market).toMatchObject({ orderType: 'Market', tif: 'Day', bracket: undefined })
    expect(validateDraft(market, flat)).toEqual([])
    expect(buildBracket(market, flat)).toBeNull()
    expect(withOrderType(market, 'Limit').bracket).toBeUndefined()
    // a stop entry can have them, and shows them
    expect(withOrderType(d, 'Stop').bracket).toEqual({ takeProfit: 110, stopLoss: 95 })
  })

  it('nudges a price by its tick', () => {
    const zb: Instrument = { symbol: '/ZBH7', instrumentType: 'Future', streamerSymbol: '/ZBH27', tickSize: 0.03125 }
    expect(nudgePrice(zb, 117.5, 1)).toBe(117.53125)
    expect(nudgePrice(zb, 117.53125, -1)).toBe(117.5)
    const cent: Instrument = { ...AAPL, tickSizes: [{ value: 0.0001, threshold: 1 }, { value: 0.01 }] }
    expect(nudgePrice(cent, 277.95, 1)).toBe(277.96)
    expect(nudgePrice(cent, 1, -1)).toBe(0.9999)
    expect(nudgePrice(cent, 0, -1)).toBe(0)
    const tiered: Instrument = { ...C600, tickSizes: [{ value: 0.05, threshold: 3 }, { value: 0.1 }] }
    expect(nudgePrice(tiered, 3, 1)).toBe(3.1)
    expect(nudgePrice(tiered, 3, -1)).toBe(2.95)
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
    // a price that could not be read stops the order, it is never left out
    expect(validateDraft({ ...d, limit: NaN }, flat)).toEqual(['Enter a limit price'])
    expect(validateDraft({ ...d, limit: 100, bracket: { takeProfit: 110, stopLoss: NaN } }, flat)[0]).toMatch(/Stop-loss must be a positive price/)
    expect(validateDraft({ ...d, limit: 100, bracket: {} }, flat)[0]).toMatch(/turn the bracket off/)
  })

  it('makes OTOCO brackets with GTC exits for day entries', () => {
    const d: TicketDraft = { ...emptyDraft(), legs: [{ instrument: AAPL, side: 'buy', ratio: 1 }], limit: 100, bracket: { takeProfit: 110, stopLoss: 95 } }
    expect(buildBracket(d, flat)).toMatchObject({ takeProfit: 110, stopLoss: 95, exitTif: 'GTC' })
    expect(describeOrder(d, 'production', flat)).toBe('BUY 1 AAPL · LMT 100 · TP 110 / SL 95 · DAY · LIVE')
  })

  it('names every leg when no strategy name says it all', () => {
    const d: TicketDraft = {
      ...emptyDraft(),
      legs: [
        { instrument: C600, side: 'buy', ratio: 1 },
        { instrument: C605, side: 'sell', ratio: 2 }
      ],
      quantity: 3,
      limit: 0.4,
      priceEffect: 'Credit'
    }
    expect(describeOrder(d, 'mock', flat)).toBe('BUY 3 SPY 12/18 600C / SELL 6 SPY 12/18 605C · LMT 0.4 CR · DAY · SIM')
  })

  it('takes a leg off with its ratio, price and bracket', () => {
    const d: TicketDraft = {
      ...emptyDraft(),
      legs: [
        { instrument: C600, side: 'buy', ratio: 1 },
        { instrument: C605, side: 'sell', ratio: 2 }
      ],
      quantity: 3,
      limit: 0.4,
      priceEffect: 'Credit'
    }
    // 6 contracts stay 6, now as 6 units: a typed price is per contract again
    expect(dropLeg(d, 0)).toMatchObject({ quantity: 6, legs: [{ instrument: C605, ratio: 1 }], limit: undefined, priceEffect: undefined })
  })
})

describe('a stored order in words', () => {
  const buy: TicketDraft = { ...emptyDraft(), legs: [{ instrument: AAPL, side: 'buy', ratio: 1 }], limit: 100 }

  it('reads the request the server will send, not the draft', () => {
    const request = toApiOrder(buildOrder(buy, flat), 'td-1')
    expect(describeIntent(intentOf({ request, env: 'mock' }))).toBe('BUY 1 AAPL · LMT 100 · DAY · SIM')
    expect(describeIntent(intentOf({ request: { ...request, price: '999' }, env: 'production' }))).toBe('BUY 1 AAPL · LMT 999 · DAY · LIVE')
    expect(() => describeIntent(intentOf({ request: undefined }))).toThrow(/did not say/)
  })

  it('says the same as the ticket for a spread and a bracket', () => {
    let spread = stageLeg(emptyDraft(), C600, 'buy', false)
    spread = { ...stageLeg(spread, C605, 'sell', true), quantity: 2, limit: 1.25 }
    expect(describeIntent(intentOf({ request: toApiOrder(buildOrder(spread, flat)) }))).toBe(describeOrder(spread, 'mock', flat))
    const bracket = { ...buy, bracket: { takeProfit: 110, stopLoss: 95 } }
    const request = toApiBracket(buildBracket(bracket, flat)!, 'td-1')
    expect(describeIntent(intentOf({ operation: 'bracket', request }))).toBe('BUY 1 AAPL · LMT 100 · TP 110 / SL 95 · DAY · SIM')
  })

  it('says which order a change moves, from what to what', () => {
    const o = {
      id: '77',
      accountNumber: 'SIM0001',
      status: 'Live',
      orderType: 'Limit',
      timeInForce: 'Day',
      price: 100,
      priceEffect: 'Debit',
      underlying: 'AAPL',
      legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 10, remainingQuantity: 4, action: 'Buy to Open' }],
      cancellable: true,
      editable: true
    } as Order
    const { legs: _, ...request } = toApiOrder(buildOrder({ ...buy, limit: 99.5 }, flat))
    const i = intentOf({ operation: 'replace', targetOrderId: '77', request })
    expect(describeChange(i, o)).toBe('CHANGE #77 BUY OPEN 4 AAPL · LMT 100 → 99.5 · DAY · SIM')
    expect(intentPrice(i)).toBe(99.5)
  })
})

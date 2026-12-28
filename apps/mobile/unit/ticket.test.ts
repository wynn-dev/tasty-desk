import { toApiBracket, toApiOrder } from '@tasty-desk/core/orders'
import type { Instrument, Order, OrderIntent, OrderRequest } from '@tasty-desk/core/types'
import { describe, expect, it } from 'vitest'
import { asChanged, bracketWords, buildBracket, buildOrder, askedWords, cancelHeadline, changeHeadline, describeApproval, describeIntent, describeOrder, describeSummary, donePrice, dropLeg, emptyDraft, flipLeg, intentPrice, ratioLeg, rowWords, stageLeg, strategyOf, tifLabel, typeExit, typeLabel, validateDraft, withOrderType, type TicketDraft, type TicketLeg } from '../lib/ticket'
import { px } from '../lib/format'
import { intentOf } from './intents'

const AAPL: Instrument = { symbol: 'AAPL', instrumentType: 'Equity', streamerSymbol: 'AAPL' }
const opt = (sym: string): Instrument => ({ symbol: sym, instrumentType: 'Equity Option', streamerSymbol: `.${sym}`, underlying: 'SPY', multiplier: 100 })
const C600 = opt('SPY   261218C00600000')
const C605 = opt('SPY   261218C00605000')
const P590 = opt('SPY   261218P00590000')
const P585 = opt('SPY   261218P00585000')
const flat = () => 0
const draftWith = (instrument: Instrument, x: Partial<TicketDraft>): TicketDraft => ({ ...emptyDraft(), legs: [{ instrument, side: 'buy', ratio: 1 }], ...x })

/** Each order inside a request, with its own price, trigger, time in force and date, in the words. */
function expectEveryPart(i: OrderIntent, words: string) {
  const r = i.request as Record<string, any>
  for (const o of r['trigger-order'] ? [r['trigger-order'], ...r.orders] : [r]) {
    // an exit stands in its own part, the entry and its time in force in the parts before
    const exit = r.orders?.includes(o)
    const at = exit ? words.split(' / ').flatMap((x) => x.split(' · ')).find((x) => x.startsWith(o['order-type'] === 'Limit' ? 'TP ' : 'SL ')) : words
    for (const v of [o.price, o['stop-trigger'], o['gtc-date'], tifLabel(o['time-in-force'])]) if (v !== undefined) expect(at).toContain(v)
    if (!exit) expect(words).toContain(typeLabel(o['order-type']))
  }
}

it('another count of one leg is another order: it starts without prices, in its lowest terms', () => {
  const legs: TicketLeg[] = [{ instrument: C600, side: 'buy', ratio: 1 }, { instrument: C605, side: 'sell', ratio: 1 }]
  const d: TicketDraft = { ...emptyDraft(), legs, quantity: 3, limit: 2.5, priceEffect: 'Debit', orderType: 'Limit' }
  const wide = ratioLeg(d, 1, 2)
  expect(wide).toMatchObject({ quantity: 3, legs: [{ ratio: 1 }, { ratio: 2 }] })
  expect([wide.limit, wide.priceEffect]).toEqual([undefined, undefined])
  expect(buildOrder({ ...wide, limit: 1 }, flat).legs.map((l) => l.quantity)).toEqual([3, 6])
  expect(ratioLeg(wide, 0, 2)).toMatchObject({ quantity: 6, legs: [{ ratio: 1 }, { ratio: 1 }] })
  expect(ratioLeg(d, 1, 1)).toBe(d)
})

describe('an exit typed beside the entry', () => {
  const plain = draftWith(AAPL, { quantity: 10, limit: 280 })
  it('makes a bracket of the order, and an empty one a plain order again', () => {
    const one = typeExit(plain, 'takeProfit', '290', 290)
    expect(buildBracket(one, flat)).toMatchObject({ takeProfit: 290, stopLoss: undefined, exitTif: 'GTC' })
    const both = typeExit(one, 'stopLoss', '270', 270)
    expect(both.bracket).toEqual({ takeProfit: 290, stopLoss: 270 })
    const none = typeExit(typeExit(both, 'takeProfit', '', undefined), 'stopLoss', '', undefined)
    expect(none.bracket).toBeUndefined()
    expect(validateDraft(none, flat)).toEqual([])
    expect(buildOrder(none, flat)).toEqual(buildOrder(plain, flat))
  })

  it('never lets an exit that could not be read go, nor the order without it', () => {
    const bad = typeExit(plain, 'stopLoss', '27,5', NaN)
    expect(bad.bracket).toEqual({ stopLoss: NaN })
    expect(bad.refused).toMatchObject({ stopLoss: '27,5' })
    expect(validateDraft(bad, flat)).not.toEqual([])
    const other = typeExit(typeExit(bad, 'takeProfit', '290', 290), 'takeProfit', '', undefined)
    expect(other.bracket).toEqual({ takeProfit: undefined, stopLoss: NaN })
  })
})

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
    expect(describeOrder(d, 'production', () => 100)).toBe('SELL TO CLOSE 10 AAPL · LMT 280.00 · DAY · LIVE')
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
    expect(describeOrder(d, 'production', flat)).toBe('BUY TO OPEN 2 SPY 12/18/26 600/605C VERTICAL · LMT 1.25 DB · DAY · LIVE')
  })

  it('names a strategy only when its legs prove it', () => {
    const o = (sym: string, x: string, side: 'buy' | 'sell', ratio = 1): TicketLeg => ({ instrument: opt(`${sym.padEnd(6)}${x.slice(0, 7)}${String(Number(x.slice(7)) * 1000).padStart(8, '0')}`), side, ratio })
    const words = (...legs: TicketLeg[]) => describeOrder({ ...emptyDraft(), legs, limit: 1, priceEffect: 'Debit' }, 'mock', flat).replace(' · LMT 1.00 DB · DAY · SIM', '')

    expect(words(o('SPY', '261218C600', 'buy'), o('SPY', '261218C605', 'sell'))).toBe('BUY TO OPEN 1 SPY 12/18/26 600/605C VERTICAL')
    expect(words(o('SPY', '261218P595', 'buy'), o('SPY', '261218P600', 'sell'))).toBe('SELL TO OPEN 1 SPY 12/18/26 595/600P VERTICAL')
    expect(words(o('SPY', '261218C600', 'buy'), o('SPY', '261218P600', 'buy'))).toBe('BUY TO OPEN 1 SPY 12/18/26 600CP STRADDLE')
    expect(words(o('SPY', '261218C605', 'sell'), o('SPY', '261218P595', 'sell'))).toBe('SELL TO OPEN 1 SPY 12/18/26 595/605CP STRANGLE')
    expect(words(o('SPY', '261218C600', 'sell'), o('SPY', '270115C600', 'buy'))).toBe('BUY TO OPEN 1 SPY 12/18/26-01/15/27 600C CALENDAR')
    expect(words(o('SPY', '261218C600', 'buy'), o('SPY', '261218C605', 'sell', 2), o('SPY', '261218C610', 'buy'))).toBe('BUY TO OPEN 1 SPY 12/18/26 600/605/610C BUTTERFLY')
    const condor = [o('SPY', '261218P590', 'sell'), o('SPY', '261218P585', 'buy'), o('SPY', '261218C600', 'sell'), o('SPY', '261218C605', 'buy')]
    expect(words(...condor)).toBe('SELL TO OPEN 1 SPY 12/18/26 585/590/600/605PC IRON CONDOR')
    expect(words(condor[1], o('SPY', '261218P600', 'sell'), condor[2], condor[3])).toBe('SELL TO OPEN 1 SPY 12/18/26 585/600/605PC IRON FLY')

    // anything else lists every leg
    const listed = (...legs: TicketLeg[]) => {
      expect(strategyOf(legs)).toBeNull()
      return words(...legs)
    }
    // three calls bought are no butterfly, nor is one with uneven wings
    expect(listed(o('SPY', '261218C660', 'buy'), o('SPY', '261218C665', 'buy'), o('SPY', '261218C670', 'buy'))).toBe('BUY TO OPEN 1 SPY 12/18/26 660C / BUY TO OPEN 1 SPY 12/18/26 665C / BUY TO OPEN 1 SPY 12/18/26 670C')
    listed(o('SPY', '261218C600', 'buy'), o('SPY', '261218C605', 'sell', 2), o('SPY', '261218C620', 'buy'))
    // another underlying
    expect(listed(o('SPY', '261218C685', 'buy'), o('AAPL', '261218C277.5', 'sell'))).toBe('BUY TO OPEN 1 SPY 12/18/26 685C / SELL TO OPEN 1 AAPL 12/18/26 277.5C')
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
    expect(describeOrder(d, 'mock', held(C600.symbol))).toBe('SELL TO CLOSE 1 SPY 12/18/26 600/605C VERTICAL · LMT 1.00 CR · DAY · SIM')
    expect(describeOrder(d, 'mock', held())).toBe('SELL TO OPEN 1 SPY 12/18/26 600C / BUY TO CLOSE 1 SPY 12/18/26 605C · LMT 1.00 CR · DAY · SIM')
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
    expect(stageLeg(priced, C605, 'sell', false)).toEqual({ ...emptyDraft(), offered: true, legs: [{ instrument: C605, side: 'sell', ratio: 1 }] })
    expect(dropLeg(priced, 0)).toEqual(emptyDraft())
  })

  it('keeps the ticket editable when a replacement omits its type, time in force or size', () => {
    const draft = draftWith(AAPL, { quantity: 10, limit: 150 })
    const { legs } = buildOrder(draft, flat)
    const changed = asChanged(draft, { order: { legs, price: 151 } })
    expect(buildOrder(changed, flat)).toMatchObject({ orderType: 'Limit', timeInForce: 'Day', price: 151 })
    expect(validateDraft(withOrderType(changed, 'Market'), flat)).toEqual([])

    const market = asChanged(draft, { order: { orderType: 'Market', legs } })
    expect(validateDraft(market, flat)).toEqual([])
    expect(buildOrder(market, flat)).toMatchObject({ orderType: 'Market', timeInForce: 'Day' })

    const unsized = asChanged(draft, { order: { timeInForce: 'GTC', price: 151, legs: [{ ...legs[0], quantity: 0 }] } })
    expect(unsized).toMatchObject({ orderType: 'Limit', tif: 'GTC', quantity: 10 })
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
    // nor is one instrument ever ordered at 0.00: only a spread can come to nothing
    expect(validateDraft({ ...d, limit: 0 }, flat)).toEqual(['Enter a limit price'])
    expect(validateDraft({ ...d, legs: [{ instrument: C600, side: 'buy', ratio: 1 }, { instrument: C605, side: 'sell', ratio: 1 }], limit: 0 }, flat)).toEqual([])
    expect(validateDraft({ ...d, limit: 100, bracket: { takeProfit: 110, stopLoss: NaN } }, flat)[0]).toMatch(/Stop-loss must be a positive price/)
    expect(validateDraft({ ...d, limit: 100, bracket: {} }, flat)[0]).toMatch(/turn the bracket off/)
  })

  it('makes OTOCO brackets with GTC exits for day entries', () => {
    const d: TicketDraft = { ...emptyDraft(), legs: [{ instrument: AAPL, side: 'buy', ratio: 1 }], limit: 100, bracket: { takeProfit: 110, stopLoss: 95 } }
    expect(buildBracket(d, flat)).toMatchObject({ takeProfit: 110, stopLoss: 95, exitTif: 'GTC' })
    expect(describeOrder(d, 'production', flat)).toBe('BUY 1 AAPL · LMT 100.00 · DAY · TP 110.00 GTC / SL 95.00 GTC · LIVE')
    // an exit left out is not named, and one still being typed is not guessed
    expect(describeOrder({ ...d, bracket: { stopLoss: 95 } }, 'mock', flat)).toBe('BUY 1 AAPL · LMT 100.00 · DAY · SL 95.00 GTC · SIM')
    expect(describeOrder({ ...d, limit: undefined, bracket: {} }, 'mock', flat)).toBe('BUY 1 AAPL · LMT ? · DAY · SIM')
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
    expect(describeOrder(d, 'mock', flat)).toBe('BUY TO OPEN 3 SPY 12/18/26 600C / SELL TO OPEN 6 SPY 12/18/26 605C · LMT 0.40 CR · DAY · SIM')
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
    expect(describeIntent(intentOf({ request, env: 'mock' }))).toBe('BUY 1 AAPL · LMT 100.00 · DAY · SIM')
    expect(describeIntent(intentOf({ request: { ...request, price: '999' }, env: 'production' }))).toBe('BUY 1 AAPL · LMT 999.00 · DAY · LIVE')
    expect(() => describeIntent(intentOf({ request: undefined }))).toThrow(/did not say/)
  })

  // What the owner reads on Send and in the Face ID / Touch ID prompt is this one text.
  const vertical = stageLeg(stageLeg(emptyDraft(), C600, 'buy', false), C605, 'sell', true)
  const roll = stageLeg(stageLeg(emptyDraft(), C600, 'sell', false), C605, 'buy', true)
  const FUTURE: Instrument = { symbol: '/ESH7', instrumentType: 'Future', streamerSymbol: '/ESH27:XCME' }
  const exits = { takeProfit: 110, stopLoss: 95 }
  const longC600 = (s: string) => (s === C600.symbol ? 1 : 0)
  const kinds: [string, TicketDraft, string, ((symbol: string) => number)?][] = [
    ['limit', buy, 'BUY 1 AAPL · LMT 100.00 · DAY · SIM'],
    ['market', withOrderType(buy, 'Market'), 'BUY 1 AAPL · MKT · DAY · SIM'],
    ['stop', { ...buy, orderType: 'Stop', stop: 105, tif: 'GTC' }, 'BUY 1 AAPL · STP 105.00 · GTC · SIM'],
    ['stop limit', { ...buy, orderType: 'Stop Limit', stop: 105, limit: 105.5 }, 'BUY 1 AAPL · STP LMT 105.00/105.50 · DAY · SIM'],
    ['extended hours', { ...buy, tif: 'GTC Ext' }, 'BUY 1 AAPL · LMT 100.00 · GTC EXT · SIM'],
    ['good till a date', { ...buy, tif: 'GTD', gtdDate: '2027-01-15' }, 'BUY 1 AAPL · LMT 100.00 · GTD 2027-01-15 · SIM'],
    ['option', draftWith(C600, { limit: 5 }), 'BUY TO OPEN 1 SPY 12/18/26 600C · LMT 5.00 · DAY · SIM'],
    ['option of a later year', draftWith(opt('SPY   281215C00600000'), { limit: 5 }), 'BUY TO OPEN 1 SPY 12/15/28 600C · LMT 5.00 · DAY · SIM'],
    ['spread', { ...vertical, quantity: 2, limit: 1.25 }, 'BUY TO OPEN 2 SPY 12/18/26 600/605C VERTICAL · LMT 1.25 DB · DAY · SIM'],
    ['roll', { ...roll, limit: 1, priceEffect: 'Credit' }, 'SELL TO CLOSE 1 SPY 12/18/26 600C / BUY TO OPEN 1 SPY 12/18/26 605C · LMT 1.00 CR · DAY · SIM', longC600],
    ['day entry with two exits', { ...buy, bracket: exits }, 'BUY 1 AAPL · LMT 100.00 · DAY · TP 110.00 GTC / SL 95.00 GTC · SIM'],
    ['extended-hours entry with two exits', { ...buy, tif: 'Ext', bracket: exits }, 'BUY 1 AAPL · LMT 100.00 · EXT · TP 110.00 GTC / SL 95.00 GTC · SIM'],
    ['dated entry with two exits', { ...buy, tif: 'GTD', gtdDate: '2027-01-15', bracket: exits }, 'BUY 1 AAPL · LMT 100.00 · GTD 2027-01-15 · TP 110.00 GTC / SL 95.00 GTC · SIM'],
    ['stop limit entry with two exits', { ...buy, orderType: 'Stop Limit', stop: 99, tif: 'GTC', bracket: exits }, 'BUY 1 AAPL · STP LMT 99.00/100.00 · GTC · TP 110.00 GTC / SL 95.00 GTC · SIM'],
    ['entry with a take-profit only', { ...buy, bracket: { takeProfit: 110 } }, 'BUY 1 AAPL · LMT 100.00 · DAY · TP 110.00 GTC · SIM'],
    ['entry with a stop-loss only', { ...buy, bracket: { stopLoss: 95 } }, 'BUY 1 AAPL · LMT 100.00 · DAY · SL 95.00 GTC · SIM'],
    ['short entry with two exits', { ...flipLeg(buy, 0, 'sell'), limit: 100, bracket: { takeProfit: 90, stopLoss: 105 } }, 'SELL 1 AAPL · LMT 100.00 · DAY · TP 90.00 GTC / SL 105.00 GTC · SIM'],
    ['futures entry with two exits', draftWith(FUTURE, { limit: 6000, bracket: { takeProfit: 6050, stopLoss: 5975 } }), 'BUY 1 /ESH7 · LMT 6000.00 · DAY · TP 6050.00 GTC / SL 5975.00 GTC · SIM']
  ]
  it.each(kinds)('states every part of the stored order: %s', (_, d, words, position = flat) => {
    expect(validateDraft(d, position)).toEqual([])
    const bracket = buildBracket(d, position)
    const i = intentOf(bracket ? { operation: 'bracket', request: toApiBracket(bracket, 'td-1') } : { request: toApiOrder(buildOrder(d, position), 'td-1') })
    expect(describeIntent(i)).toBe(words)
    expect(describeOrder(d, 'mock', position)).toBe(words)
    expectEveryPart(i, words)
  })

  it('reads each exit from the stored request, whatever it is', () => {
    const request = toApiBracket(buildBracket({ ...buy, bracket: exits }, flat)!, 'td-1') as { orders: Record<string, unknown>[] }
    const [tp, sl] = request.orders
    const words = (orders: unknown[]) => describeIntent(intentOf({ operation: 'bracket', request: { ...request, orders } })).replace('BUY 1 AAPL · LMT 100.00 · DAY · ', '')
    expect(words([{ ...tp, 'time-in-force': 'Day' }, sl])).toBe('TP 110.00 DAY / SL 95.00 GTC · SIM')
    expect(words([tp, { ...sl, 'order-type': 'Stop Limit', price: '94.5' }])).toBe('TP 110.00 GTC / SELL TO CLOSE 1 AAPL STP LMT 95.00/94.50 GTC · SIM')
    expect(words([tp, { ...sl, legs: [{ ...(sl.legs as object[])[0], quantity: '2' }] }])).toBe('TP 110.00 GTC / SELL TO CLOSE 2 AAPL STP 95.00 GTC · SIM')
  })
})

describe('changes, cancels and requests of agents in words', () => {
  const order = (x: Partial<Order> = {}) =>
    ({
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
      editable: true,
      ...x
    }) as Order
  it.each<[string, Partial<OrderRequest>, string, number]>([
    ['limit', { price: 99.5 }, 'Limit $99.50 debit, Day', 99.5],
    ['stop', { orderType: 'Stop', price: undefined, priceEffect: undefined, stopTrigger: 96, timeInForce: 'GTC' }, 'Stop, trigger $96.00, GTC', 96],
    // the trigger is sent again with the new limit: both are named
    ['stop limit', { orderType: 'Stop Limit', price: 99.5, stopTrigger: 95 }, 'Stop Limit $99.50 debit, trigger $95.00, Day', 99.5],
    ['good till a date', { price: 99.5, timeInForce: 'GTD', gtcDate: '2027-01-15' }, 'Limit $99.50 debit, GTD until 2027-01-15', 99.5]
  ])('the button under a change says which order and what it becomes, from the review: %s', (_, change, terms, price) => {
    const { legs: _legs, ...request } = toApiOrder({ ...(order() as unknown as OrderRequest), ...change })
    const i = intentOf({ operation: 'replace', targetOrderId: '77', request })
    expect(changeHeadline(i)).toBe(`Change order #77 to ${terms} · SIM`)
    expect(intentPrice(i)).toBe(price)
  })

  it('the notice of a change or a cancel says what its button said, not every line that was signed', () => {
    const { legs: _legs, ...request } = toApiOrder(order() as unknown as OrderRequest)
    const change = intentOf({ operation: 'replace', targetOrderId: '77', request, summary: ['Change order #77 (Live, Limit $99.00 debit, Day) to:', 'Buy to Open 4 AAPL (Equity)', 'Account SIM0001'] })
    expect(askedWords(change)).toBe(changeHeadline(change))
    expect(askedWords(change)).not.toContain(' to:')
    const cancel = intentOf({ operation: 'cancel', request: undefined, summary: ['Cancel order #77', '#77 stop loss of OTOCO 9', 'Account SIM0001'] })
    expect(askedWords(cancel)).toBe('Cancel order #77 · SIM')
  })

  it('a working row names the order and the bracket a swipe would cancel', () => {
    // two orders alike in everything but their number
    expect([order({ id: '1000' }), order({ id: '1001' })].map((o) => rowWords(o))).toEqual(['#1000 · LIMIT · DAY · Working', '#1001 · LIMIT · DAY · Working'])
    expect(rowWords(order({ notFound: true } as never))).toBe('#77 · LIMIT · DAY · Working, unconfirmed')
    const entry = order({ complexOrderId: '9', complexOrderTag: 'OTOCO' })
    expect(rowWords(entry)).toBe('#77 · Entry · LIMIT · DAY · Working')
    // its exits by what they do, never by the broker's tag; a plain order has no part
    const legs = [{ symbol: 'AAPL', instrumentType: 'Equity' as const, action: 'Sell to Close' as const, quantity: 4 }]
    const exit = (change: Partial<Order>) => rowWords(order({ complexOrderId: '9', complexOrderTag: 'OTOCO::oco', timeInForce: 'GTC', legs, ...change }))
    expect(exit({})).toBe('#77 · Take profit · LIMIT · GTC · Working')
    expect(exit({ orderType: 'Stop', stopTrigger: 95 })).toBe('#77 · Stop loss · STOP · GTC · Working')
    expect(bracketWords(entry, [])).toBe('Bracket #9')
    expect(bracketWords(entry, [order({ id: '78', price: 110 })])).toBe('Bracket #9 with #78 BUY OPEN 4 AAPL · LMT 110.00 · DAY')
  })

  it('a cancel: Face ID gets every line, the button under the list gets its headline', () => {
    const order = '#77 stop loss of OTOCO 9: Sell to Close 4 of 10 AAPL remaining · Stop, trigger $95.00, GTC · Live'
    const cancel = (...summary: string[]) => intentOf({ operation: 'cancel', summary })
    const bracket = cancel('Cancel complex order 9: 1 open order', order, 'Account SIM0001')
    expect(describeSummary(bracket)).toBe(`Cancel complex order 9: 1 open order · ${order} · Account SIM0001 · SIM`)
    expect(cancelHeadline(bracket)).toBe('Cancel complex order 9: 1 open order · SIM')
    // another one, after an unknown one
    expect(cancelHeadline(cancel('An earlier cancel (intent i1) has an unknown outcome. This sends another one.', 'Cancel order #77', order))).toBe('Cancel order #77 · SIM')
    // a server that words it differently: everything, rather than nothing
    expect(cancelHeadline(cancel('Ends order #77', order))).toBe(`Ends order #77 · ${order} · SIM`)
  })

  it("says every line of an agent's request", () => {
    const a = {
      id: 'a1',
      title: 'An agent wants to place a bracket order',
      lines: ['Buy to Open 1 AAPL (Equity)', 'Limit $100.00 debit, Day', 'Exits (GTC): take profit $110.00, stop loss $95.00 → Sell to Close 1', 'Account SIM0001 · SIMULATOR'],
      env: 'SIMULATOR',
      expiresAt: 0
    }
    const words = describeApproval(a)
    for (const l of [a.title, ...a.lines, a.env]) expect(words).toContain(l)
  })
})

describe('M20: the price of a finished order', () => {
  const done = (status: string, prices: number[]) => ({ status, price: 102, legs: [{ symbol: 'AAPL', action: 'Buy to Open', quantity: 2, remainingQuantity: 0, fills: prices.map((price) => ({ price, quantity: 1 })) }] }) as unknown as Order
  it('is the average of fills that cover it, a dash when they are short, and its limit when nothing filled', () => {
    expect(px(donePrice(done('Filled', [100, 102])))).toBe('101.00')
    expect(px(donePrice(done('Filled', [100])))).toBe('—')
    expect(px(donePrice(done('Cancelled', [])))).toBe('102.00')
  })
})

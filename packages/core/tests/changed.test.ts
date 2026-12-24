import { describe, expect, it } from 'vitest'
import { changedExits, changedLine, followed, orderNow } from '../src/changed'
import type { Order, OrderIntent } from '../src/types'

// What the desktop ticket says of an order it sent, once that was changed. How
// the changes are followed is tested with the phone (apps/mobile/unit/changed.test.ts).
const order = (id: string, status: string, price: number, x: Partial<Order> & { quantity?: number; filled?: number } = {}): Order => {
  const { quantity = 1, filled = 0, ...rest } = x
  const legs = [{ symbol: 'AAPL', instrumentType: 'Equity', quantity, filled, action: 'Buy to Open' }]
  return { id, accountNumber: 'SIM0001', status, orderType: 'Limit', timeInForce: 'Day', price, legs, ...rest } as unknown as Order
}
const request = (price: string, legs = 1) => ({
  'order-type': 'Limit',
  'time-in-force': 'Day',
  price,
  'price-effect': 'Debit',
  legs: Array.from({ length: legs }, () => ({ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }))
})
const intent = (x: object) => ({ id: 'i1', operation: 'place', outcome: 'accepted', accountNumber: 'SIM0001', request: request('277.00'), ...x }) as unknown as OrderIntent
const sent = intent({ broker: { orderId: '1', status: 'Cancelled', orders: [{ id: '1', status: 'Cancelled', quantity: 1 }] } })
const line = (orders: Order[], intents: OrderIntent[] = [], i = sent) => changedLine(i, { orders, intents })?.text
const tone = (orders: Order[], intents: OrderIntent[] = []) => changedLine(sent, { orders, intents })?.tone
const old = order('1', 'Cancelled', 277)

describe('the ticket line of an order that was changed', () => {
  it('names the price and the state of the order that works now, whoever changed it', () => {
    expect(line([old, order('2', 'Live', 277.1, { replacesOrderId: '1' })])).toBe('Changed to 277.10 · Live · order #2, was #1')
    expect(line([old, order('2', 'Cancelled', 277.1, { replacesOrderId: '1' }), order('3', 'Live', 277.25, { replacesOrderId: '2' })])).toBe('Changed to 277.25 · Live · order #3, was #2, #1')
  })

  it('is the same for the entry of a bracket, and names both prices of a stop limit and the side of a spread', () => {
    const bracket = intent({ operation: 'bracket', request: { 'trigger-order': request('277.00'), orders: [] }, broker: sent.broker })
    expect(line([old, order('2', 'Live', 277.1, { replacesOrderId: '1' })], [], bracket)).toBe('Changed to 277.10 · Live · order #2, was #1')
    expect(line([old, order('2', 'Live', 270, { orderType: 'Stop Limit', stopTrigger: 271, replacesOrderId: '1' })])).toContain('Changed to STP LMT 271.00/270.00 · Live')
    expect(line([old, order('2', 'Live', 1.25, { priceEffect: 'Credit', replacesOrderId: '1' })], [], intent({ request: request('1.20', 2), broker: sent.broker }))).toContain('Changed to 1.25 CR · Live')
  })

  it('says what filled of each order', () => {
    const orders = [order('1', 'Cancelled', 277, { quantity: 3, filled: 1 }), order('2', 'Live', 277.1, { quantity: 2, filled: 1, replacesOrderId: '1' })]
    expect(line(orders)).toBe('Changed to 277.10 · Live, 1 of 2 filled · order #2, was #1 (1 of 3 filled)')
    expect(tone(orders)).toBe('ok')
  })

  it('has the change before the new order is listed, and never calls the order cancelled meanwhile', () => {
    const change = (x: object) => intent({ id: 'c1', operation: 'replace', targetOrderId: '1', request: { ...request('277.10'), legs: undefined }, ...x })
    expect(line([old], [change({ broker: { orderId: '2', originalOrderId: '1', status: 'Live', orders: [] } })])).toBe('Changed to 277.10 · not known yet · order #2, was #1')
    expect(line([old], [change({})])).toBe('Changed, the new order is not known yet · order #1')
    expect(line([old], [change({ outcome: 'unknown' })])).toBe('Change sent, result not known yet · order #1')
  })

  // tastytrade's report that the changed order was cancelled comes late
  describe('while the end of the order it was is not reported yet', () => {
    const works = order('1', 'Live', 277)
    const next = (status: string, x: Parameters<typeof order>[3] = {}) => order('2', status, 277.1, { replacesOrderId: '1', ...x })
    const live = intent({ broker: { orderId: '1', status: 'Live', orders: [{ id: '1', status: 'Live', quantity: 1 }] } })
    const says = (orders: Order[], intents: OrderIntent[] = []) => line(orders, intents, live)
    /** ended, after it was seen working */
    const ended = (x = {}) => ({ takenOn: true, ...x })

    it('stays with the new order, also after that one ended', () => {
      expect(says([works, next('Live')])).toBe('Changed to 277.10 · Live · order #2, was #1 (end not reported yet)')
      expect(says([works, next('Filled')])).toBe('Changed to 277.10 · Filled · order #2, was #1 (end not reported yet)')
      expect(says([works, next('Cancelled', ended())])).toBe('Changed to 277.10 · Cancelled · order #2, was #1 (end not reported yet)')
      // what the app was told itself: tastytrade accepted the change
      const change = intent({ id: 'c1', operation: 'replace', targetOrderId: '1', request: request('277.10'), broker: { orderId: '2', originalOrderId: '1', orders: [{ id: '2', status: 'Cancelled', quantity: 1 }] } })
      expect(says([works], [change])).toBe('Changed to 277.10 · Cancelled · order #2, was #1 (end not reported yet)')
    })
    it('keeps the original and its terms when tastytrade has no such replacement', () => {
      const row = { id: '2', status: 'Live', quantity: 10, notFound: true }
      const change = intent({ id: 'c1', operation: 'replace', targetOrderId: '1', request: request('277.10'), broker: { orderId: '2', orders: [row] } })
      const seen = { orders: [works], intents: [change] }
      expect(followed('SIM0001', '1', seen)).toEqual({ text: 'Working · order 1 · change 2 unconfirmed', tone: 'wait' })
      expect(changedLine(live, seen)).toEqual({ text: 'Sent #1 · Live · change #2 unconfirmed', tone: 'wait' })
      expect(orderNow(live, seen)).toBeUndefined()
      // also when some of it filled: the original is what the list says
      Object.assign(row, { filledQuantity: 4 })
      expect(followed('SIM0001', '1', seen)).toEqual({ text: 'Working · order 1 · change 2 unconfirmed', tone: 'wait' })
      expect(changedLine(live, seen)).toEqual({ text: 'Sent #1 · Live · change #2 unconfirmed', tone: 'wait' })
    })
    it('says the fills that are known of each', () => {
      const part = order('1', 'Live', 277, { quantity: 10, filled: 4 })
      expect(says([part, next('Filled', { quantity: 6 })])).toBe('Changed to 277.10 · Filled · order #2, was #1 (4 of 10 filled, end not reported yet)')
      expect(says([part, next('Cancelled', { quantity: 6, filled: 1 })])).toBe('Changed to 277.10 · Cancelled, 1 of 6 filled · order #2, was #1 (4 of 10 filled, end not reported yet)')
    })
    it('follows two changes in a row, whichever end is late', () => {
      const third = order('3', 'Filled', 277.25, { replacesOrderId: '2' })
      expect(says([works, next('Live'), third])).toBe('Changed to 277.25 · Filled · order #3, was #2 (end not reported yet), #1 (end not reported yet)')
      expect(says([works, next('Cancelled'), third])).toBe('Changed to 277.25 · Filled · order #3, was #2, #1 (end not reported yet)')
      expect(says([old, next('Live'), third])).toBe('Changed to 277.25 · Filled · order #3, was #2 (end not reported yet), #1')
      // the second change was rejected: the first still stands
      expect(says([works, next('Live'), { ...third, status: 'Rejected' }])).toBe('Changed to 277.10 · Live · order #2, was #1 (end not reported yet) · change #3 Rejected')
    })
    it('is the old order again when the change was rejected, or had no answer', () => {
      expect(says([works, next('Rejected', ended())])).toBe('Sent #1 · Live · change #2 Rejected')
      expect(says([works], [intent({ id: 'c1', operation: 'replace', targetOrderId: '1', outcome: 'unknown', request: request('277.10') })])).toBe('Change sent, result not known yet · order #1')
    })
    it('does not say that the old order is live when the change ended and nobody saw it work', () => {
      expect(says([works, next('Cancelled')])).toBe('Sent #1 · Not known whether it still works · change #2 Cancelled')
      expect(changedLine(live, { orders: [works, next('Cancelled')], intents: [] })?.tone).toBe('wait')
      const part = order('1', 'Live', 277, { quantity: 10, filled: 4 })
      expect(says([part, next('Cancelled')])).toBe('Sent #1 · Not known whether it still works, 4 of 10 filled · change #2 Cancelled')
      // its end arrives: it is known
      expect(says([old, next('Cancelled')])).toBe('Changed to 277.10 · Cancelled · order #2, was #1')
    })
    it('is the old order when that one filled instead', () => {
      expect(says([order('1', 'Filled', 277), next('Cancelled', ended())])).toBe('Sent #1 · Filled · change #2 Cancelled')
    })
  })

  it('leaves an order that nothing replaced to its own words', () => {
    expect(line([order('1', 'Live', 277)])).toBeUndefined()
    expect(line([old])).toBeUndefined()
    expect(line([old, order('2', 'Cancelled', 277.1, { replacesOrderId: '1' })])).toBe('Changed to 277.10 · Cancelled · order #2, was #1')
  })

  it('says the type where it is not the one it was sent with', () => {
    const stop = order('2', 'Live', 0, { orderType: 'Stop', price: undefined, stopTrigger: 395, replacesOrderId: '1' })
    const market = order('3', 'Live', 0, { orderType: 'Market', price: undefined, replacesOrderId: '2' })
    const limit = order('4', 'Live', 396, { replacesOrderId: '3' })
    const ended = (o: Order): Order => ({ ...o, status: 'Cancelled' })
    expect(line([old, stop])).toBe('Changed to STP 395.00 · Live · order #2, was #1')
    expect(line([old, ended(stop), market])).toBe('Changed to MKT · Live · order #3, was #2, #1')
    // back to the type it was sent with
    expect(line([old, ended(stop), ended(market), limit])).toBe('Changed to 396.00 · Live · order #4, was #3, #2, #1')
    const byStop = intent({ request: { ...request('277.00'), 'order-type': 'Stop', price: undefined, 'stop-trigger': '270' }, broker: sent.broker })
    expect(line([old, order('2', 'Live', 277.1, { replacesOrderId: '1' })], [], byStop)).toBe('Changed to LMT 277.10 · Live · order #2, was #1')
  })

  // The order, a first change of it that was rejected, and a second one.
  describe('after a rejected change', () => {
    const live = intent({ broker: { orderId: '1', status: 'Live', orders: [] } })
    const second = (outcome: string, x: object = {}) => intent({ id: 'c2', operation: 'replace', targetOrderId: '1', outcome, externalIdentifier: 'td-c2', request: request('277.20'), broker: undefined, ...x })
    const rejected = (id: string, price: number, x: Partial<Order> = {}) => order(id, 'Rejected', price, { replacesOrderId: '1', ...x })
    const waits = 'Change sent, result not known yet · order #1 · change #2 Rejected'
    const both = 'change #2 Rejected · change #3 Rejected'
    it.each([
      ['Live', 'none', 'Sent #1 · Live · change #2 Rejected', 'ok'],
      ['Live', 'rejected', `Sent #1 · Live · ${both}`, 'ok'],
      ['Live', 'pending', waits, 'wait'],
      ['Live', 'unknown', waits, 'wait'],
      ['Cancelled', 'none', 'Sent #1 · Cancelled · change #2 Rejected', 'bad'],
      ['Cancelled', 'rejected', `Sent #1 · Cancelled · ${both}`, 'bad'],
      ['Cancelled', 'pending', waits, 'wait'],
      ['Cancelled', 'unknown', waits, 'wait'],
      ['Filled', 'none', 'Sent #1 · Filled · change #2 Rejected', 'ok'],
      ['Filled', 'rejected', `Sent #1 · Filled · ${both}`, 'ok'],
      // it filled: no change of it can come any more
      ['Filled', 'pending', 'Sent #1 · Filled · change #2 Rejected', 'ok'],
      ['Filled', 'unknown', 'Sent #1 · Filled · change #2 Rejected', 'ok']
    ])('the order %s, a second change %s', (status, then, text, is) => {
      const orders = [order('1', status, 277, { filled: status === 'Filled' ? 1 : 0 }), rejected('2', 277.1), ...(then === 'rejected' ? [rejected('3', 277.2)] : [])]
      const intents = then === 'pending' || then === 'unknown' ? [second(then)] : []
      expect(changedLine(live, { orders, intents })).toEqual({ text, tone: is })
      // the phone says the same in its own words
      const phone = followed('SIM0001', '1', { orders, intents })!
      expect(phone.tone).toBe(is)
      expect(phone.text.match(/change \d+ Rejected/g)).toHaveLength(then === 'rejected' ? 2 : 1)
      expect(phone.text.startsWith('Change sent, result not known yet')).toBe(is === 'wait')
    })

    it('follows a second change that took its place', () => {
      expect(line([old, rejected('2', 277.1), order('3', 'Live', 277.2, { replacesOrderId: '1' })])).toBe('Changed to 277.20 · Live · order #3, was #1')
    })

    it('waits no longer once the order of the change is listed, also before the change says so itself', () => {
      expect(line([order('1', 'Live', 277), rejected('2', 277.2, { externalIdentifier: 'td-c2' })], [second('unknown')], live)).toBe('Sent #1 · Live · change #2 Rejected')
    })

    it('names it after an earlier change too', () => {
      const orders = [old, order('2', 'Cancelled', 401, { replacesOrderId: '1' }), rejected('3', 402, { replacesOrderId: '2' })]
      expect(line(orders)).toBe('Changed to 401.00 · Cancelled · order #2, was #1 · change #3 Rejected')
      expect(tone(orders)).toBe('bad')
    })
  })

  it('says all of it filled only when it did, to the last decimal', () => {
    const quantity = 1.0000004
    expect(line([order('1', 'Cancelled', 400, { quantity }), order('2', 'Live', 401, { quantity, filled: 1, replacesOrderId: '1' })])).toBe('Changed to 401.00 · Live, 1 of 1.0000004 filled · order #2, was #1')
  })
})

describe('the ticket lines of the exits of a bracket', () => {
  const exit = (id: string, status: string, price: number, x: Partial<Order> = {}) =>
    order(id, status, price, { complexOrderId: '9', complexOrderTag: 'OTOCO::order', legs: [{ symbol: 'AAPL', instrumentType: 'Equity', quantity: 1, filled: 0, action: 'Sell to Close' }] as unknown as Order['legs'], ...x })
  const stop = (id: string, status: string, stopTrigger: number, x: Partial<Order> = {}) => exit(id, status, 0, { orderType: 'Stop', price: undefined, stopTrigger, ...x })
  const bracket = intent({
    operation: 'bracket',
    request: { 'trigger-order': request('277.00'), orders: [{ ...request('300.00') }, { ...request('0'), 'order-type': 'Stop', price: undefined, 'stop-trigger': '250.00' }] },
    broker: { orderId: '1', complexOrderId: '9', status: 'Filled', orders: [{ id: '1', status: 'Filled', quantity: 1 }] }
  })
  const entry = order('1', 'Filled', 277, { filled: 1, complexOrderId: '9', complexOrderTag: 'OTOCO::trigger-order' })
  const exits = (orders: Order[], intents: OrderIntent[] = []) => changedExits(bracket, { orders: [entry, ...orders], intents }).map((x) => x.text)

  it('a live exit without a type leaves the other exit on the ticket', () => {
    const changed = [exit('2', 'Cancelled', 300), exit('4', 'Live', 305, { replacesOrderId: '2' })]
    expect(exits([...changed, stop('3', 'Live', 250, { orderType: undefined })])).toEqual(['Take profit: Changed to 305.00 · Live · order #4, was #2'])
  })

  it('say what a changed exit is now, while the entry keeps its own result', () => {
    const orders = [exit('2', 'Cancelled', 300), stop('3', 'Live', 250), exit('4', 'Live', 305, { replacesOrderId: '2' })]
    expect(line([entry, ...orders], [], bracket)).toBeUndefined()
    expect(exits(orders)).toEqual(['Take profit: Changed to 305.00 · Live · order #4, was #2'])
    // the one it replaced is not listed any more
    expect(exits(orders.slice(1))).toEqual(['Take profit: Changed to 305.00 · Live · order #4, was #2'])
    expect(exits([...orders.slice(0, 1), stop('3', 'Cancelled', 250), orders[2]!, stop('5', 'Live', 255, { replacesOrderId: '3' })])[1]).toBe('Stop loss: Changed to 255.00 · Live · order #5, was #3')
  })

  it('say a change whose answer is not here, and nothing while both stand as they were sent', () => {
    const orders = [exit('2', 'Live', 300), stop('3', 'Live', 250)]
    expect(exits(orders)).toEqual([])
    expect(exits(orders, [intent({ id: 'c1', operation: 'replace', targetOrderId: '3', outcome: 'unknown' })])).toEqual(['Stop loss: Change sent, result not known yet · order #3'])
  })

  it('say a changed type and a rejected change, and are bad only when no exit filled', () => {
    const of = (...orders: Order[]) => changedExits(bracket, { orders: [entry, ...orders], intents: [] })
    const [profit, loss] = [exit('2', 'Live', 300), stop('3', 'Live', 250)]
    const refused = stop('4', 'Rejected', 255, { replacesOrderId: '3' })
    expect(of(profit, stop('3', 'Cancelled', 250), exit('4', 'Live', 0, { orderType: 'Market', price: undefined, replacesOrderId: '3' }))).toEqual([{ text: 'Stop loss: Changed to MKT · Live · order #4, was #3', tone: 'ok' }])
    expect(of(profit, loss, refused)).toEqual([{ text: 'Stop loss: Sent #3 · Live · change #4 Rejected', tone: 'ok' }])
    expect(of(profit, { ...loss, status: 'Cancelled' }, refused)).toEqual([{ text: 'Stop loss: Sent #3 · Cancelled · change #4 Rejected', tone: 'bad' }])
    // the take profit filled, which ends the stop
    expect(of(exit('2', 'Filled', 300), { ...loss, status: 'Cancelled' }, refused)).toEqual([{ text: 'Stop loss: Sent #3 · Cancelled · change #4 Rejected', tone: 'ok' }])
  })
})

it('an order in doubt is no success after a change either, and one that ended is still none', () => {
  const uncertain = 'the price is 850 in the last one'
  const now = (status: string, x = {}) => [old, order('2', status, 277.1, { replacesOrderId: '1', ...x })]
  const both = (orders: Order[]) => [line(orders), tone(orders), followed('SIM0001', '1', { orders, intents: [] })?.tone]
  expect(both(now('Live'))).toEqual(['Changed to 277.10 · Live · order #2, was #1', 'ok', 'ok'])
  expect(both(now('Live', { uncertain }))).toEqual(['Changed to 277.10 · Live, unconfirmed · order #2, was #1', 'wait', 'wait'])
  expect(both(now('Filled'))).toEqual(['Changed to 277.10 · Filled · order #2, was #1', 'ok', 'ok'])
  expect(both(now('Filled', { uncertain }))).toEqual(['Changed to 277.10 · Filled, unconfirmed · order #2, was #1', 'wait', 'wait'])
  expect(both(now('Cancelled', { uncertain, quantity: 10, filled: 4 }))).toEqual(['Changed to 277.10 · Cancelled, 4 filled, unconfirmed · order #2, was #1', 'bad', 'bad'])
})

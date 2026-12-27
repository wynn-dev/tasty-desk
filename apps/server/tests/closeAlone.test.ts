import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { instrumentTypeOfSymbol } from '@tasty-desk/core'
import type { LegAction, OrderIntent, OrderRequest } from '@tasty-desk/core/types'
import { canonicalJson, intentContent } from '@tasty-desk/protocol'
import { device, fixture, type Fixture } from './fakeBroker'

// `alone`: a close for all of a position, by the phone. It goes out only while
// no other order in its symbol works, is on its way or has an unknown outcome,
// whatever that order does. Without it nothing changes.

let f!: Fixture
beforeEach(() => {
  f = fixture()
  f.broker.store('A1').positions.set('MSFT', 40)
  f.broker.store('B2').positions.set('MSFT', 40)
  f.quotes.set('MSFT:bid', { price: 410 }).set('MSFT:ask', { price: 410.1 })
})
afterEach(() => f?.close())

const me = device()
const other = device('dev_b')
const order = (action: LegAction, quantity = 40, symbol = 'MSFT'): OrderRequest => ({
  orderType: 'Limit',
  timeInForce: 'Day',
  price: 410,
  priceEffect: action.startsWith('Buy') ? 'Debit' : 'Credit',
  legs: [{ instrumentType: instrumentTypeOfSymbol(symbol), symbol, quantity, action }]
})
const close = (over = {}) => f.engine.preview(me, { accountNumber: 'A1', order: order('Sell to Close'), closes: true, alone: true, ...over })
const send = (i: OrderIntent, p = me) => f.engine.submit(p, { intentId: i.id, accountNumber: i.accountNumber })
const review = (action: LegAction, over = {}, quantity = 1) => f.engine.preview(other, { accountNumber: 'A1', order: order(action, quantity), ...over })
const working = (action: LegAction, over: Record<string, unknown> = {}, symbol = 'MSFT', acct = 'A1') =>
  f.broker.hold(acct, { legs: [{ 'instrument-type': instrumentTypeOfSymbol(symbol), symbol, quantity: '1', 'remaining-quantity': '1', action, fills: [] }], ...over })

const ANY: LegAction[] = ['Sell to Open', 'Buy to Open', 'Sell to Close', 'Buy to Close']

it('alone in its symbol, a close is reviewed and sent once', async () => {
  working('Buy to Open', {}, 'AAPL')
  working('Buy to Open', {}, 'MSFT', 'B2')
  const i = await close()
  expect(i).toMatchObject({ review: 'reviewed', alone: true })
  expect((await send(i)).outcome).toBe('accepted')
  expect((await send(i)).outcome).toBe('accepted')
  expect(f.broker.transmits).toHaveLength(1)
})

describe('another order in the symbol', () => {
  it.each(ANY)('that works refuses the review: %s', async (action) => {
    const id = working(action).id
    // one that closes too is refused by the rule every close has
    await expect(close()).rejects.toThrow(action === 'Sell to Close' ? `order #${id} may already close 1` : `Order #${id} is working in MSFT. Closing the position needs MSFT to have no other order: wait for it to end or cancel it first.`)
  })

  it.each(ANY)('that came since the review refuses the send: %s', async (action) => {
    const i = await close()
    const id = working(action).id
    const r = await send(i)
    expect(r.outcome).toBe('refused')
    expect(r.error).toContain(action === 'Sell to Close' ? `order #${id} may already close 1` : `Order #${id} is working in MSFT`)
    expect(r.error).toContain('Nothing was sent')
    expect(f.broker.transmits).toHaveLength(0)
  })

  it.each(['Sell to Open', 'Buy to Open'] as const)('of a second device, accepted but told to nobody yet, refuses the send: %s', async (action) => {
    const [i, theirs] = [await close(), await review(action)]
    expect((await send(theirs, other)).outcome).toBe('accepted')
    f.broker.store('A1').orders.clear() // no report of it: only the answer to its send
    expect(await send(i)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/Order #\d+ is working in MSFT/) })
    expect(f.broker.transmits).toHaveLength(1)
  })

  it.each(['Sell to Open', 'Buy to Open'] as const)('of a second device, on its way, refuses the send: %s', async (action) => {
    const [i, theirs] = [await close(), await review(action)]
    let answer!: () => void
    f.broker.script = (op, b) => new Promise((r) => (answer = () => r(b.accept(op))))
    const sending = send(theirs, other)
    while (!answer) await Bun.sleep(1)
    const refused = await send(i)
    expect(refused).toMatchObject({ outcome: 'refused', error: expect.stringContaining('Another order in MSFT is being sent') })
    await expect(close()).rejects.toThrow('Another order in MSFT is being sent')
    answer()
    expect((await sending).outcome).toBe('accepted')
    expect(f.broker.transmits).toHaveLength(1)
  })

  it.each([false, true])('with an unknown outcome refuses both, dismissed: %s', async (dismissed) => {
    const [i, theirs] = [await close(), await review('Sell to Open')]
    f.broker.script = () => ({ kind: 'unknown', reason: 'no answer' })
    f.broker.scanScript = () => ({ live: { orders: [], complete: false }, history: { orders: [], complete: false } })
    const lost = await send(theirs, other)
    expect(lost.outcome).toBe('unknown')
    if (dismissed) f.engine.acknowledge(lost.id, 'dev_b', lost.broker?.updatedAt ?? 0, 'unknown')
    f.broker.script = null
    expect(await send(i)).toMatchObject({ outcome: 'refused', error: expect.stringContaining('The outcome of another order in MSFT is unknown') })
    await expect(close()).rejects.toThrow('The outcome of another order in MSFT is unknown')
    expect(f.broker.transmits).toHaveLength(1)
  })

  it('two devices press at once: only one of the two goes out', async () => {
    for (const first of ['close', 'open'] as const) {
      const [i, theirs] = [await close(), await review('Sell to Open')]
      const sends = { close: () => send(i), open: () => send(theirs, other) }
      const second = first === 'close' ? 'open' : 'close'
      const [a, b] = await Promise.all([sends[first](), sends[second]()])
      const closed = first === 'close' ? a : b
      const kinds = f.broker.transmits.map((t) => (t as any).body.legs[0].action)
      expect(kinds).toEqual([closed.outcome === 'accepted' ? 'Sell to Close' : 'Sell to Open'])
      f.close()
      f = fixture()
      f.broker.store('A1').positions.set('MSFT', 40)
      f.quotes.set('MSFT:bid', { price: 410 }).set('MSFT:ask', { price: 410.1 })
    }
  })

  // The rule holds the close back, not the owner's next order. One that sells what the close already sells was
  // refused before this rule too; one that buys more is theirs to send.
  it.each([
    ['Sell to Open', 'refused'],
    ['Buy to Open', 'accepted']
  ] as const)('sent while the close is on its way: %s is %s', async (action, outcome) => {
    const [i, theirs] = [await close(), await review(action)]
    let answer!: () => void
    f.broker.script = (op, b) => ((op as any).body.legs[0].action === 'Sell to Close' ? new Promise((r) => (answer = () => r(b.accept(op)))) : b.accept(op))
    const closing = send(i)
    while (!answer) await Bun.sleep(1)
    expect((await send(theirs, other)).outcome).toBe(outcome)
    answer()
    expect((await closing).outcome).toBe('accepted')
    expect(f.broker.transmits.map((t) => (t as any).body.legs[0].action)).toEqual(outcome === 'accepted' ? ['Sell to Close', action] : ['Sell to Close'])
  })

  it('without `alone` an opening order holds nothing back, as before', async () => {
    working('Sell to Open')
    const i = await close({ alone: undefined })
    expect(i.alone).toBeUndefined()
    expect((await send(i)).outcome).toBe('accepted')
  })
})

describe('the price it is reviewed at', () => {
  it.each([
    ['delayed', 'are delayed'],
    ['stale', 'have not moved'],
    ['crossed', 'cross each other'],
    ['missing', 'are not known'],
    ['no_timestamp', 'do not say when they are from'],
    ['disconnected', 'are not coming in']
  ] as const)('needs a live bid and ask: %s', async (reason, words) => {
    for (const side of ['bid', 'ask']) {
      f.quotes.set('MSFT:bid', { price: 410 }).set('MSFT:ask', { price: 410.1 }).set(`MSFT:${side}`, { reason })
      const refused = close()
      await expect(refused).rejects.toThrow(`The bid and ask of MSFT ${words}`)
    }
    expect((await close({ alone: undefined })).review).toBe('reviewed')
  })

  it('is what was reviewed, whatever the market does until it is sent', async () => {
    const i = await close()
    f.quotes.set('MSFT:bid', { price: 395 }).set('MSFT:ask', { price: 395.1 })
    await send(i)
    expect((f.broker.transmits[0] as any).body.price).toBe((i.request as any).price)
    expect(Number((i.request as any).price)).toBe(410)
  })
})

describe('what is frozen and signed', () => {
  it('says that it goes out alone, after a restart too', async () => {
    const i = await close()
    const plain = await close({ alone: undefined })
    expect(intentContent(i)).toMatchObject({ alone: true })
    // an order without it signs the very bytes it signed before
    expect(canonicalJson(intentContent(plain))).not.toContain('alone')
    const again = f.restart()
    working('Buy to Open')
    const r = await again.submit(me, { intentId: i.id, accountNumber: 'A1' })
    expect(r).toMatchObject({ outcome: 'refused', alone: true, error: expect.stringContaining('is working in MSFT') })
  })

  it('is one request with its key: the same key without it is refused', async () => {
    const i = await close({ clientRequestId: 'k1' })
    expect((await close({ clientRequestId: 'k1' })).id).toBe(i.id)
    await expect(close({ clientRequestId: 'k1', alone: undefined })).rejects.toThrow('already used for a different request')
  })

  it('is only for an order with one leg that closes', async () => {
    await expect(close({ closes: undefined })).rejects.toThrow('alone is for a close with one leg')
    await expect(f.engine.preview(me, { accountNumber: 'A1', orderId: '1', changes: { orderType: 'Limit', timeInForce: 'Day', price: 1 }, alone: true })).rejects.toThrow('alone is for a close with one leg')
  })
})

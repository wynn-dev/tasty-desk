import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { acknowledgement, shownVersion } from '@tasty-desk/core/cancels'
import { ApiError, instrumentTypeOfSymbol, isTerminal, mapOrder } from '@tasty-desk/core'
import { closedToday } from '@tasty-desk/core/pnl'
import { intentContent } from '@tasty-desk/protocol'
import type { LegAction, OrderIntent, OrderRequest, Position } from '@tasty-desk/core/types'
import { device, fixture, forgetSaved, type Fixture } from './fakeBroker'
import { pairClient, startServer, waitFor, type Harness } from './helpers'

// A review states what the order does to the position. An order that takes from
// it is sent only while that is still true, so a close never opens the opposite.

let f!: Fixture
let h: Harness | undefined
afterEach(async () => {
  f?.close()
  await h?.close()
  h = undefined
})

const ES = '/ESZ6'
/** Of each instrument one symbol. Only a single future is bought and sold without saying "to Open" or "to Close". */
const INSTRUMENTS = { future: ES, stock: 'AAPL', option: 'AAPL  270115C00105000', 'future option': './ESZ6 EZ6 261218C6000' } as const
const says = (symbol: string, action: 'Buy' | 'Sell', effect: 'Open' | 'Close'): LegAction => (symbol === ES ? action : `${action} to ${effect}`)
const me = device()
const order = (action: LegAction, quantity = 1, symbol = '/ES', price = 6000): OrderRequest => ({
  orderType: 'Limit',
  timeInForce: 'Day',
  price,
  priceEffect: action.startsWith('Buy') ? 'Debit' : 'Credit',
  legs: [{ instrumentType: instrumentTypeOfSymbol(symbol), symbol, quantity, action }]
})
const hold = (qty: number, symbol = ES) => f.broker.store('A1').positions.set(symbol, qty)
const close = (o: OrderRequest = order('Sell')) => f.engine.preview(me, { accountNumber: 'A1', order: o, closes: true })
const send = (i: OrderIntent, p = me) => f.engine.submit(p, { intentId: i.id, accountNumber: 'A1' })
/** a working order at tastytrade, as an order of `order()` would be there */
const working = (over: Record<string, unknown> = {}, action: LegAction = 'Sell', quantity = 1, remaining = quantity, symbol = ES) =>
  f.broker.hold('A1', { price: '6100.0', 'price-effect': 'Credit', legs: [{ 'instrument-type': instrumentTypeOfSymbol(symbol), symbol, quantity: String(quantity), 'remaining-quantity': String(remaining), action, fills: [] }], ...over })
const change = (id: unknown) => f.engine.preview(me, { accountNumber: 'A1', orderId: String(id), changes: { orderType: 'Limit', timeInForce: 'Day', price: 6050, priceEffect: 'Credit' } })

it('a close of a long future another device flattened meanwhile never opens a short (simulator)', async () => {
  h = await startServer()
  const { session } = h.server
  const accountNumber = '5WT00002'
  await new Promise<void>((r) => session.on({ status() {}, account() {}, resynced: (a: string) => a === accountNumber && r() } as never))
  const { client: desktop } = await pairClient(h, ['read', 'preview', 'trade'])
  const { client: phone } = await pairClient(h, ['read', 'preview', 'trade'])
  const sim = session.sim!
  const held = async () => (await session.brokerage!.positions(accountNumber)).find((p) => p.symbol.startsWith('/ES'))?.quantity ?? 0
  const market = (action: LegAction): OrderRequest => ({ orderType: 'Market', timeInForce: 'Day', legs: [{ instrumentType: 'Future', symbol: '/ES', quantity: 1, action }] })
  const sendFrom = async (c: typeof phone, o: OrderRequest, closes?: boolean) => {
    const i = await c.preview({ accountNumber, order: o, closes })
    const r = await c.submitIntent({ accountNumber, intentId: i.id })
    const id = Number(r.broker!.orderId)
    for (let n = 0; n < 200 && session.brokerage!.store(accountNumber).order(String(id))?.status !== 'Filled'; n++) await new Promise((x) => setTimeout(x, 20))
  }
  await sendFrom(phone, market('Buy'))
  expect(await held()).toBe(1)

  const reviewed = await desktop.preview({ accountNumber, order: market('Sell'), closes: true })
  expect(reviewed.review).toBe('reviewed')
  await sendFrom(phone, market('Sell'), true)
  expect(await held()).toBe(0)
  const sent = sim.mutations.length

  const r = await desktop.submitIntent({ accountNumber, intentId: reviewed.id })
  expect(sim.mutations).toHaveLength(sent)
  expect(r.outcome).toBe('refused')
  expect(r.error).toMatch(/You now hold 0 \/ES\w+, so this would open a short/)
  expect(await held()).toBe(0)
}, 30_000)

it('a position closed today counts in the day and still makes a second close refused (simulator)', async () => {
  h = await startServer()
  const { session } = h.server
  const accountNumber = '5WT00002'
  await new Promise<void>((r) => session.on({ status() {}, account() {}, resynced: (a: string) => a === accountNumber && r() } as never))
  const { client } = await pairClient(h, ['read', 'preview', 'trade'])
  const sim = session.sim! as any
  const order: OrderRequest = { orderType: 'Market', timeInForce: 'Day', legs: [{ instrumentType: 'Equity', symbol: 'MSFT', quantity: 40, action: 'Sell to Close' }] }
  const [first, second] = [await client.preview({ accountNumber, order, closes: true }), await client.preview({ accountNumber, order, closes: true })]
  expect((await client.submitIntent({ accountNumber, intentId: first.id })).outcome).toBe('accepted')
  const store = session.brokerage!.store(accountNumber)
  for (let n = 0; n < 200 && !(closedToday(store.snapshot().closedToday).gain && !store.quantityOf('MSFT')); n++) await new Promise((x) => setTimeout(x, 20))
  const fill = sim.allOrders().find((o: any) => o.legs[0].symbol === 'MSFT').legs[0].fills[0]
  const gain = expect.closeTo((Number(fill['fill-price']) - 410) * 40, 4)
  for (const reload of [false, true]) {
    if (reload) await store.resync()
    for (let n = 0; n < 200 && !store.snapshot().closedToday!.complete; n++) await new Promise((x) => setTimeout(x, 20))
    expect(closedToday(store.snapshot().closedToday)).toEqual({ gain, known: true })
    expect(store.snapshot().positions).toEqual([])
    expect(await session.brokerage!.positions(accountNumber)).toEqual([])
  }
  const sent = sim.mutations.length
  const r = await client.submitIntent({ accountNumber, intentId: second.id })
  expect(r.outcome).toBe('refused')
  expect(r.error).toMatch(/You now hold 0 MSFT/)
  await expect(client.preview({ accountNumber, order, closes: true })).rejects.toThrow(/You hold 0 MSFT/)
  expect(sim.mutations).toHaveLength(sent)
}, 30_000)

/** A desk that holds 1 /ES, and whose close of it got no answer: `lost`. `trader` sent it. */
async function lostClose() {
  h = await startServer()
  const { session } = h.server
  const accountNumber = '5WT00002'
  await new Promise<void>((r) => session.on({ status() {}, account() {}, resynced: (a: string) => a === accountNumber && r() } as never))
  const { client: trader, deviceId: traderId } = await pairClient(h, ['read', 'preview', 'trade'])
  const market = (action: LegAction): OrderRequest => ({ orderType: 'Market', timeInForce: 'Day', legs: [{ instrumentType: 'Future', symbol: '/ES', quantity: 1, action }] })
  const submit = async (o: OrderRequest, closes?: boolean, by = trader) => by.submitIntent({ accountNumber, intentId: (await by.preview({ accountNumber, order: o, closes })).id })
  const bought = await submit(market('Buy'))
  await waitFor(() => session.brokerage!.store(accountNumber).order(bought.broker!.orderId!)?.status === 'Filled')

  session.sim!.faults.push({ on: 'submit', kind: 'fail-before' })
  const told: OrderIntent[] = []
  const off = trader.on('intent', (i) => told.push(i))
  const lost = await submit(market('Sell'), true)
  // The first answer, the first word of it and a later look at it all say that it counts.
  expect(lost).toMatchObject({ outcome: 'unknown', stillCounts: true })
  await waitFor(() => told.some((i) => i.id === lost.id && i.outcome === 'unknown'))
  expect(told.find((i) => i.id === lost.id && i.outcome === 'unknown')!.stillCounts).toBe(true)
  expect((await trader.call('intents.get', { intentId: lost.id })).stillCounts).toBe(true)
  off()
  const close = (by = trader) => submit(market('Sell'), true, by)
  /** as both apps dismiss it */
  const dismiss = (by: typeof trader, i = lost) => by.call('intents.acknowledge', { intentId: i.id, seen: shownVersion(i), outcome: i.outcome })
  return { trader, traderId, lost, close, dismiss, blocked: /an order whose outcome is unknown .* may already close 1/ }
}

it('only a device that may send the close lifts the block of an unknown one, for everyone and for good (simulator)', async () => {
  const { lost, close, dismiss, blocked } = await lostClose()
  const { client: other, deviceId } = await pairClient(h!, ['read', 'preview', 'trade'])
  for (const permissions of [['read'], ['read', 'preview'], ['read', 'trade']] as const) {
    const { client, deviceId: by } = await pairClient(h!, [...permissions])
    const seen = await dismiss(client)
    expect(seen).toMatchObject({ stillCounts: true })
    expect(acknowledgement(seen, by)).toBeDefined()
    await expect(close()).rejects.toThrow(blocked)
  }
  // A phone sends nothing without its trade key, whatever it is allowed to: it only hides the warning there.
  const phone = await pairClient(h!, ['read', 'preview', 'trade'], 'ios')
  expect(acknowledgement(await dismiss(phone.client), phone.deviceId)).toBeDefined()
  await expect(close()).rejects.toThrow(blocked)
  h!.store.setTradeKey(phone.deviceId, 'a key')
  expect(acknowledgement(await phone.client.call('intents.get', { intentId: lost.id }), phone.deviceId)).toBeUndefined()

  expect((await dismiss(other)).stillCounts).toBeUndefined()
  // What it may do later changes nothing, nor does it when it says so again without `trade`.
  h!.store.setPermissions(deviceId, ['read'])
  await dismiss(other)
  expect((await close()).outcome).toBe('accepted')
}, 30_000)

it('hiding an unknown close never lifts its block, also when the device is given trade just before or just after; the warned dismissal does (simulator)', async () => {
  const { lost, close, dismiss, blocked } = await lostClose()
  const hide = (by: Awaited<ReturnType<typeof pairClient>>['client']) => by.call('intents.acknowledge', { intentId: lost.id, seen: shownVersion(lost), outcome: lost.outcome, hideOnly: true })
  const phones = []
  for (const given of ['before', 'after', 'never']) {
    const phone = await pairClient(h!, ['read', 'preview'], 'ios')
    h!.store.setTradeKey(phone.deviceId, 'a key')
    const grant = () => h!.store.setPermissions(phone.deviceId, ['read', 'preview', 'trade'])
    if (given === 'before') grant()
    const seen = await hide(phone.client)
    expect(seen).toMatchObject({ outcome: 'unknown', stillCounts: true })
    if (given === 'after') grant()
    await expect(close()).rejects.toThrow(blocked)
    // Hidden there, unless it may trade now: then the notice is back, with its warning.
    const now = await phone.client.call('intents.get', { intentId: lost.id })
    expect(now.stillCounts).toBe(true)
    expect(!!acknowledgement(now, phone.deviceId)).toBe(given === 'never')
    phones.push(phone.client)
  }
  const [trader, , reader] = phones
  await expect(trader.call('intents.acknowledge', { intentId: lost.id, hideOnly: 'yes' } as never)).rejects.toThrow('hideOnly must be true or false')
  // Without trade not even the dismissal lifts it.
  expect((await dismiss(reader)).stillCounts).toBe(true)
  await expect(close()).rejects.toThrow(blocked)
  expect((await dismiss(trader)).stillCounts).toBeUndefined()
  expect((await close()).outcome).toBe('accepted')
}, 30_000)

it('a device that dismissed an unknown close before it might trade is shown it again once it may, and lifts the block then (simulator)', async () => {
  const { trader, traderId, lost, close, dismiss, blocked } = await lostClose()
  // The server looks for changed permissions now and then: two changes between two looks are none to it.
  const noticed = new Promise((r) => trader.on('device', r))
  h!.store.setPermissions(traderId, ['read', 'preview'])
  await noticed
  expect(acknowledgement(await dismiss(trader), traderId)).toBeDefined()

  const told: OrderIntent[] = []
  trader.on('intent', (i) => told.push(i))
  h!.store.setPermissions(traderId, ['read', 'preview', 'trade'])
  // Word of the dismissal itself can still come in first, with this device's mark.
  await waitFor(() => told.some((i) => i.id === lost.id && !acknowledgement(i, traderId)))
  expect(told.at(-1)).toMatchObject({ id: lost.id, outcome: 'unknown', stillCounts: true })
  expect(acknowledgement(told.at(-1)!, traderId)).toBeUndefined()
  const [listed] = await trader.call('intents.list', { unresolved: true })
  expect(acknowledgement(listed, traderId)).toBeUndefined()
  // to be allowed to trade alone lifts nothing
  await expect(close()).rejects.toThrow(blocked)

  const lifted = await dismiss(trader, listed)
  expect(lifted.stillCounts).toBeUndefined()
  expect(acknowledgement(lifted, traderId)).toBeDefined()
  expect((await close()).outcome).toBe('accepted')
}, 30_000)

it('paired again after it dismissed an unknown close as a reader, the computer is shown it and lifts the block (simulator)', async () => {
  const { trader, traderId, close, dismiss, blocked } = await lostClose()
  h!.store.setPermissions(traderId, ['read', 'preview'])
  await dismiss(trader)
  h!.store.revokeDevice(traderId)
  const { client, deviceId } = await pairClient(h!, ['read', 'preview', 'trade'])
  const [listed] = await client.call('intents.list', { unresolved: true })
  expect(listed).toMatchObject({ outcome: 'unknown', stillCounts: true })
  expect(acknowledgement(listed, deviceId)).toBeUndefined()
  await expect(close(client)).rejects.toThrow(blocked)
  await dismiss(client, listed)
  expect((await close(client)).outcome).toBe('accepted')
}, 30_000)

describe('the server holds a close to the position it closes', () => {
  beforeEach(() => (f = fixture()))

  it('sends a close of what is held, and records and signs what it does', async () => {
    hold(2)
    const i = await close()
    expect(i.effects).toEqual([{ symbol: ES, action: 'Sell', quantity: 1, position: 2, effect: 'reduces' }])
    expect(i.summary).toContain('Closes 1 of long 2 /ESZ6')
    expect(intentContent(i)).toMatchObject({ summary: i.summary, effects: i.effects })
    expect(intentContent({ ...i, effects: undefined })).not.toEqual(intentContent(i))
    expect((await send(i)).outcome).toBe('accepted')
    expect(f.broker.transmits).toHaveLength(1)
  })

  const effects: [number, LegAction, number, string, string][] = [
    [0, 'Sell', 1, 'opens', 'Opens short 1 /ESZ6'],
    [-1, 'Sell', 1, 'adds', 'Adds 1 to short 1 /ESZ6'],
    [3, 'Sell', 1, 'reduces', 'Closes 1 of long 3 /ESZ6'],
    [-2, 'Buy', 2, 'closes', 'Closes short 2 /ESZ6'],
    [1, 'Sell', 3, 'reverses', 'Closes long 1 /ESZ6 and opens short 2']
  ]
  for (const [held, action, quantity, effect, words] of effects)
    it(`a plain ${action} of ${quantity} over ${held}, not said to be a close: ${effect}`, async () => {
      hold(held)
      const i = await f.engine.preview(me, { accountNumber: 'A1', order: order(action, quantity) })
      expect(i.effects).toEqual([{ symbol: ES, action, quantity, position: held, effect } as never])
      expect(i.summary).toContain(words)
      expect((await send(i)).outcome).toBe('accepted')
    })

  it('"to Open" that just opens needs no words, and is sent whatever the position is by then', async () => {
    const i = await f.engine.preview(me, { accountNumber: 'A1', order: order('Buy to Open', 1, 'AAPL', 100) })
    expect(i.effects?.[0].effect).toBe('opens')
    expect(i.summary.join()).not.toContain('Opens')
    hold(3, 'AAPL')
    expect((await send(i)).outcome).toBe('accepted')
  })

  const cases: [string, number, LegAction, number, number, RegExp][] = [
    ['gone', 1, 'Sell', 1, 0, /You now hold 0 \/ESZ6, so this would open a short/],
    ['on the other side', 1, 'Sell', 1, -1, /You now hold -1 \/ESZ6, so this would add to the short/],
    ['smaller than the order', 3, 'Sell', 3, 2, /You now hold 2 \/ESZ6, so this would open a short/],
    ['smaller but still enough', 3, 'Sell', 1, 2, /The \/ESZ6 position changed since review \(3 → 2\)/],
    ['larger', 1, 'Sell', 1, 4, /The \/ESZ6 position changed since review \(1 → 4\)/],
    ['a short that is gone', -1, 'Buy', 1, 0, /You now hold 0 \/ESZ6, so this would open a long/]
  ]
  for (const [what, before, action, quantity, after, why] of cases)
    for (const seen of ['here', 'by tastytrade only'])
      it(`the position is ${what} when it is sent, seen ${seen}`, async () => {
        hold(before)
        const i = await close(order(action, quantity))
        if (seen === 'here') hold(after)
        else f.broker.positions = async (accountNumber) => [{ accountNumber, symbol: ES, quantity: after }] as Position[]
        const r = await send(i)
        expect(f.broker.transmits).toHaveLength(0)
        expect(r.outcome).toBe('refused')
        expect(r.error).toMatch(why)
        expect(r.error).toMatch(/review it again/)
        // a retry of the same review sends nothing either, also once the position is back
        hold(before)
        f.broker.positions = async () => [{ accountNumber: 'A1', symbol: ES, quantity: before }] as Position[]
        expect((await send(i)).outcome).toBe('refused')
        expect(f.broker.transmits).toHaveLength(0)
      })

  it('a review refuses what is not held, what opens, and what is not loaded', async () => {
    await expect(close()).rejects.toThrow(/You hold 0 \/ESZ6, so this would open a short/)
    hold(1)
    await expect(close(order('Sell', 2))).rejects.toThrow(/You hold 1 \/ESZ6/)
    await expect(close(order('Sell to Open', 1, 'AAPL'))).rejects.toThrow(/opens a position/)
    f.broker.positions = async () => []
    await expect(close()).rejects.toThrow(/position here \(1\) is still catching up with tastytrade's \(0\)/)
    f.broker.positions = async () => {
      throw new Error('timeout')
    }
    await expect(close()).rejects.toThrow(/Could not read the positions of account A1.*timeout/)
    f.broker.unsynced.add('A1')
    await expect(close()).rejects.toThrow(/not synchronized/)
  })

  it('positions that cannot be read right before sending refuse it; a stale account keeps the review', async () => {
    hold(1)
    const i = await close()
    f.broker.unsynced.add('A1')
    await expect(send(i)).rejects.toThrow(/not synchronized/)
    f.broker.unsynced.clear()
    f.broker.positions = async () => {
      throw new Error('timeout')
    }
    expect(await send(i)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/Could not read the positions/) })
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('"to Close" says it by itself, whoever sends it', async () => {
    hold(5, 'AAPL')
    const i = await f.engine.preview(me, { accountNumber: 'A1', order: order('Sell to Close', 5, 'AAPL', 100) })
    hold(4, 'AAPL')
    expect((await send(i)).error).toMatch(/You now hold 4 AAPL/)
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('a dismissal by an older server lifts nothing after the upgrade, whatever that device may do by then; dismissed again, it does', async () => {
    hold(1)
    f.broker.script = () => ({ kind: 'unknown', reason: 'timeout' })
    const lost = await send(await close())
    f.broker.script = null
    expect(lost).toMatchObject({ outcome: 'unknown', stillCounts: true })
    // As 0.2.2 saves it, on a file that the new version has opened already (a `tdsrv` command does).
    f.store.db.query('UPDATE intents SET ack_by = ?, ack_at = ?, acks = ? WHERE id = ?').run('dev_a', Date.now(), JSON.stringify([{ by: 'dev_a', at: Date.now(), seen: 0, outcome: 'unknown' }]), lost.id)
    const e = f.restart()
    const again = () => e.preview(me, { accountNumber: 'A1', order: order('Sell'), closes: true })
    await expect(again()).rejects.toThrow(/an order whose outcome is unknown .* may already close 1/)
    // It may trade now, so it is shown the notice again.
    expect(e.view(lost.id)).toMatchObject({ stillCounts: true, acknowledgements: [] })
    expect(e.acknowledge(lost.id, 'dev_a', 0, 'unknown').stillCounts).toBeUndefined()
    expect((await again()).review).toBe('reviewed')
  })

  it('a dismissal while the close is still being sent lifts nothing once its answer is lost', async () => {
    hold(1)
    const asked = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<void>()
    f.broker.script = async () => {
      asked.resolve()
      await answer.promise
      return { kind: 'unknown', reason: 'timeout' }
    }
    const i = await close()
    const sending = send(i)
    await asked.promise
    f.engine.acknowledge(i.id, 'dev_a', 0)
    answer.resolve()
    expect(await sending).toMatchObject({ outcome: 'unknown', stillCounts: true, acknowledgements: [] })
    await expect(close()).rejects.toThrow(/may already close 1/)
  })

  it('other working closes count, a partly filled one with what is left', async () => {
    hold(3)
    const i = await close(order('Sell', 2))
    const other = working({}, 'Sell', 2, 1)
    expect((await send(await close(order('Sell', 2)))).outcome).toBe('accepted')
    expect(f.broker.transmits).toHaveLength(1)
    f.broker.store('A1').orders.delete(f.broker.held.get('A1')!.at(-1).id.toString())
    // now 2 are working next to it, as if entered on another device
    working({}, 'Sell', 1)
    const r = await send(i)
    expect(r.outcome).toBe('refused')
    expect(r.error).toContain(`order #${other.id} may already close 1`)
    expect(f.broker.transmits).toHaveLength(1)
  })

  for (const [before, after] of [[1, 2], [2, 1]])
    it(`a close with ${before} left and its waiting replacement with ${after} left count once for the larger`, async () => {
      hold(3)
      const original = working({}, 'Sell', 3, before)
      working({ status: 'Contingent', 'replaces-order-id': original.id }, 'Sell', 3, after)
      await expect(close(order('Sell', 2))).rejects.toThrow(/may already close 2/)
      expect((await send(await close())).outcome).toBe('accepted')
    })

  it('a waiting sale in a plain OCO can close the position without the buy filling', async () => {
    hold(1)
    const reviewed = await close()
    const pair = { 'complex-order-id': 9, 'complex-order-tag': 'OCO::order' }
    working(pair, 'Buy')
    const original = working({ ...pair, status: 'Cancelled' })
    working({ ...pair, 'replaces-order-id': original.id, status: 'Contingent' })
    const result = await send(reviewed)
    expect(f.broker.transmits).toHaveLength(0)
    expect(result.error).toMatch(/may already close 1/)
    await expect(close()).rejects.toThrow(/may already close 1/)
  })

  it('a waiting OCO replacement without its group ID counts once with its original', async () => {
    hold(2)
    const pair = { 'complex-order-id': 9, 'complex-order-tag': 'OCO::order' }
    working(pair, 'Buy')
    const original = working({ ...pair, status: 'Replace Requested' })
    const reviewed = await close()
    working({ status: 'Contingent', 'replaces-order-id': original.id })
    expect((await close()).review).toBe('reviewed')
    await expect(close(order('Sell', 2))).rejects.toThrow(/may already close 1/)
    expect((await send(reviewed)).outcome).toBe('accepted')
  })

  it('the exits of one group count once, waiting exits and orders the other way not at all', async () => {
    hold(2)
    working({ 'complex-order-id': 9, 'complex-order-tag': 'OCO::order' })
    working({ 'complex-order-id': 9, 'complex-order-tag': 'OCO::order' })
    working({ 'complex-order-id': 10, 'complex-order-tag': 'OTOCO::order', status: 'Contingent' })
    working({ 'complex-order-id': 10, 'complex-order-tag': 'OTOCO::trigger-order' }, 'Buy')
    working({}, 'Buy')
    expect((await send(await close())).outcome).toBe('accepted')
  })

  it('an order and its replacement count once, and the old one until its end is reported: it may have filled more than is known', async () => {
    hold(4)
    const old = working({}, 'Sell', 2)
    const next = working({ 'replaces-order-id': old.id }, 'Sell', 2)
    expect((await close(order('Sell', 2))).review).toBe('reviewed')
    f.broker.store('A1').orders.set(String(next.id), mapOrder({ ...next, status: 'Filled', legs: [{ ...next.legs[0], 'remaining-quantity': '0' }] }))
    hold(2)
    await expect(close()).rejects.toThrow(`You hold 2 ${ES} and order #${old.id} may already close 2, so this could open a short`)
    f.broker.store('A1').orders.set(String(old.id), mapOrder({ ...old, status: 'Cancelled' }))
    expect((await close(order('Sell', 2))).review).toBe('reviewed')
  })

  it('two devices closing the same position at once send one close', async () => {
    hold(1)
    const phone = device('dev_b')
    const mine = await close()
    const theirs = await f.engine.preview(phone, { accountNumber: 'A1', order: order('Sell'), closes: true })
    let answer = () => {}
    f.broker.script = async (op, b) => {
      await new Promise<void>((r) => (answer = r))
      return b.accept(op)
    }
    const first = send(theirs, phone)
    while (!f.broker.transmits.length) await new Promise((r) => setTimeout(r, 1))
    const r = await send(mine)
    expect(r.error).toMatch(/an order that is being sent may already close 1, so this could open a short/)
    answer()
    expect((await first).outcome).toBe('accepted')
    // accepted, and not listed yet
    await expect(close()).rejects.toThrow(/order #\d+ may already close 1/)
    expect(f.broker.transmits).toHaveLength(1)
  })

  it('a close with an unknown outcome counts until it is acknowledged', async () => {
    hold(1)
    f.broker.script = () => ({ kind: 'unknown', reason: 'timeout' })
    const lost = await send(await close())
    expect(lost.outcome).toBe('unknown')
    await expect(close()).rejects.toThrow(/an order whose outcome is unknown \(.*acknowledge it\) may already close 1/)
    f.engine.acknowledge(lost.id, 'dev_a', 0)
    f.broker.script = null
    expect((await send(await close())).outcome).toBe('accepted')
  })

  it('a fill the position does not show yet refuses it', async () => {
    hold(2)
    const other = working()
    const i = await close()
    Object.assign(other, { status: 'Filled', 'updated-at': Date.now() + 5 })
    other.legs[0]['remaining-quantity'] = '0'
    f.engine.onOrders('A1', [mapOrder(other)])
    expect((await send(i)).error).toMatch(/An order in \/ESZ6 filled since the review/)
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('a new price for a working close is still a close, and its own order does not count against it', async () => {
    hold(1)
    const placed = await send(await close())
    const id = placed.broker!.orderId!
    const raw = f.broker.held.get('A1')!.find((o) => String(o.id) === id)
    Object.assign(raw, { status: 'Live', 'price-effect': 'Credit', legs: [{ 'instrument-type': 'Future', symbol: ES, quantity: '1', 'remaining-quantity': '1', action: 'Sell', fills: [] }] })
    f.broker.store('A1').orders.set(id, mapOrder(raw))

    const i = await change(id)
    expect(i.effects).toEqual([{ symbol: ES, action: 'Sell', quantity: 1, position: 1, effect: 'closes' }])
    hold(0)
    expect((await send(i)).error).toMatch(/You now hold 0 \/ESZ6, so this would open a short/)
    expect(f.broker.transmits).toHaveLength(1)
    hold(1)
    // nor does another exit: the change closes no more than its order did
    working()
    expect((await send(await change(id))).outcome).toBe('accepted')
  })

  for (const purpose of ['close', 'exit', 'entry'] as const)
    it(`a bracket's or a close's order keeps what it is for (${purpose}) over a restart and a change of a change, also when tastytrade drops the bracket's tag`, async () => {
      let engine = f.engine
      const submit = (i: OrderIntent) => engine.submit(me, { intentId: i.id, accountNumber: 'A1' })
      const action: LegAction = purpose === 'entry' ? 'Buy' : 'Sell'
      f.broker.script = (op, b) => {
        const res = b.accept(op)
        if (res.kind !== 'acknowledged') return res
        for (const raw of b.held.get('A1')!.filter((o) => res.orders.some((x) => x.id === String(o.id)))) {
          raw.legs = [{ 'instrument-type': 'Future', symbol: ES, quantity: '1', 'remaining-quantity': '1', action: raw['complex-order-tag']?.endsWith('::order') ? 'Sell' : action, fills: [] }]
          raw.status = 'Live'
          b.store('A1').orders.set(String(raw.id), mapOrder(raw))
        }
        return { ...res, orders: res.orders.map((o) => b.store('A1').orders.get(o.id)!) }
      }
      let id: string
      if (purpose === 'close') {
        hold(1)
        id = (await submit(await close())).broker!.orderId!
      } else {
        const placed = await submit(await engine.preview(me, { accountNumber: 'A1', bracket: { entry: order('Buy'), takeProfit: 6100, stopLoss: 5900, exitTif: 'GTC' } }))
        id = placed.broker!.orderId!
        if (purpose === 'exit') {
          const entry = f.broker.held.get('A1')!.at(-1)
          Object.assign(entry, { status: 'Filled', 'updated-at': Date.now() + 5 })
          entry.legs[0]['remaining-quantity'] = '0'
          hold(1)
          const exit = working({ 'complex-order-id': 77, 'complex-order-tag': 'OTOCO::order' })
          engine.onOrders('A1', [mapOrder(entry), mapOrder(exit)])
          f.broker.store('A1').orders.set(id, mapOrder(entry))
          id = String(exit.id)
        }
      }
      const reprice = () => engine.preview(me, { accountNumber: 'A1', orderId: id, changes: { orderType: 'Limit', timeInForce: 'Day', price: 6050, priceEffect: purpose === 'entry' ? 'Debit' : 'Credit' } })
      for (let n = 0; n < 2; n++) {
        const r = await submit(await reprice())
        expect(r.error).toBeUndefined()
        id = r.broker!.orderId!
        engine.stop()
        engine = f.restart()
      }
      expect(f.broker.store('A1').order(id)!.complexOrderTag).toBeUndefined()
      const sent = f.broker.transmits.length
      hold(purpose === 'entry' ? -1 : 0)
      const why = purpose === 'entry' ? /must not close a position.*can be cancelled instead/ : /You hold 0 \/ESZ6, so this would open a short. Order #\d+ .*can be cancelled instead/
      await expect(reprice()).rejects.toThrow(why)
      expect(f.broker.transmits).toHaveLength(sent)
    })

  for (const known of [true, false])
    it(`a close that was changed elsewhere still only closes, ${known ? 'with' : 'also without'} the order before it in the account`, async () => {
      hold(1)
      const first = (await send(await close())).broker!.orderId!
      const elsewhere = working({ 'replaces-order-id': Number(first) })
      if (known) f.broker.store('A1').orders.set(first, mapOrder({ ...f.broker.held.get('A1')!.find((o) => String(o.id) === first), status: 'Cancelled', 'updated-at': Date.now() + 5 }))
      else f.forget(first)
      hold(0)
      await expect(change(elsewhere.id)).rejects.toThrow(/You hold 0 \/ESZ6, so this would open a short. Order #\d+ .*can be cancelled instead/)
    })

  it('a plain futures order that opens is not sent once it would close, or while a fill does not show in the position', async () => {
    const sell = () => f.engine.preview(me, { accountNumber: 'A1', order: order('Sell') })
    let i = await sell()
    expect(i.effects?.[0].effect).toBe('opens')
    hold(1)
    expect((await send(i)).error).toMatch(/You now hold 1 \/ESZ6, so this would close/)
    hold(0)
    i = await sell()
    f.broker.positions = async () => [{ accountNumber: 'A1', symbol: ES, quantity: 1 }] as Position[]
    expect((await send(i)).error).toMatch(/You now hold 1 \/ESZ6, so this would close/)
    f.broker.positions = async () => []
    i = await sell()
    f.engine.onOrders('A1', [mapOrder(working({ status: 'Filled' }, 'Buy', 1, 0))])
    expect((await send(i)).error).toMatch(/filled since the review, and the position does not show it/)
    expect(f.broker.transmits).toHaveLength(0)
    // more of the same side is no reason to stop
    f.broker.positions = async () => [{ accountNumber: 'A1', symbol: ES, quantity: -1 }] as Position[]
    i = await sell()
    hold(-1)
    expect((await send(i)).outcome).toBe('accepted')
  })

  it('the change of an exit that waits for its entry can be reviewed, but is not sent once the entry filled', async () => {
    const exit = working({ status: 'Contingent', 'complex-order-id': 9 })
    const i = await change(exit.id)
    expect(i.effects).toBeUndefined()
    hold(1)
    Object.assign(exit, { status: 'Live', 'updated-at': Date.now() + 5 })
    f.engine.onOrders('A1', [mapOrder(exit)])
    f.broker.store('A1').orders.set(String(exit.id), mapOrder(exit))
    expect((await send(i)).error).toMatch(/not known when it was reviewed/)
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('a plain order over a position other orders close too is warned about, and sent', async () => {
    hold(1)
    working()
    const i = await f.engine.preview(me, { accountNumber: 'A1', order: order('Sell') })
    expect(i.warnings).toContainEqual({ code: 'also_closing', message: expect.stringMatching(/order #\d+ may already close 1, so this could open a short/) })
    expect((await send(i)).outcome).toBe('accepted')
  })

  it('one request id is one answer to "is this a close"', async () => {
    hold(1)
    await f.engine.preview(me, { accountNumber: 'A1', order: order('Sell'), clientRequestId: 'r1' })
    await expect(f.engine.preview(me, { accountNumber: 'A1', order: order('Sell'), closes: true, clientRequestId: 'r1' })).rejects.toThrow(/different request/)
  })
})

// Effect at review × what happened by the send × every way an order goes out.
describe('an order that reduced at review never ends beyond zero', () => {
  beforeEach(() => (f = fixture()))

  const exit = { 'complex-order-id': 9, 'complex-order-tag': 'OTOCO::order' }
  const ways: Record<string, (q: number) => Promise<OrderIntent>> = {
    'a plain sell': (q) => f.engine.preview(me, { accountNumber: 'A1', order: order('Sell', q) }),
    'a close': (q) => close(order('Sell', q)),
    'a change of a working sell': (q) => change(working({}, 'Sell', q).id),
    'a change of a bracket exit': (q) => {
      working(exit, 'Sell', q)
      return change(working(exit, 'Sell', q).id)
    }
  }
  /** `by` contracts leave a position of `before`; `last` of them while the positions are read for the send */
  const events: Record<string, (before: number, by: number) => void> = {
    'shown here and by tastytrade': (before, by) => hold(before - by),
    'shown here only': (before, by) => {
      f.broker.positions = async () => [{ accountNumber: 'A1', symbol: ES, quantity: before }] as Position[]
      hold(before - by)
    },
    'shown by tastytrade only': (before, by) => (f.broker.positions = async () => [{ accountNumber: 'A1', symbol: ES, quantity: before - by }] as Position[]),
    'known from the fill only': (_, by) => filled(by),
    'known from a fill while the positions are read': (before, by) => {
      f.broker.positions = async () => {
        filled(by)
        return [{ accountNumber: 'A1', symbol: ES, quantity: before }] as Position[]
      }
    },
    'the last one known from a fill while the positions are read, the others shown': (before, by) => {
      const shown = before - by + Math.sign(by)
      hold(shown)
      f.broker.positions = async () => {
        filled(Math.sign(by))
        return [{ accountNumber: 'A1', symbol: ES, quantity: shown }] as Position[]
      }
    }
  }
  /** another order for it, heard of only as filled */
  const filled = (by: number) => {
    const o = working({ status: 'Filled' }, by > 0 ? 'Sell' : 'Buy', Math.abs(by), 0)
    f.engine.onOrders('A1', [mapOrder(o)])
  }

  for (const [way, review] of Object.entries(ways))
    for (const [event, happen] of Object.entries(events))
      it(`${way}; a change of the position ${event}`, async () => {
        const before = 2
        for (const quantity of [1, 2])
          for (const by of [0, 1, 2, 3, -1]) {
            f.close()
            f = fixture()
            hold(before)
            const i = await review(quantity)
            expect(i.effects?.[0]).toMatchObject({ position: before, effect: quantity === before ? 'closes' : 'reduces' })
            if (by) happen(before, by)
            const r = await send(i)
            const at = `${quantity} of ${before}, ${by} gone: ${r.outcome} ${r.error}`
            const sent = f.broker.transmits.length
            if (sent) expect(before - by - quantity, at).toBeGreaterThanOrEqual(0)
            expect(sent, at).toBe(by ? 0 : 1)
          }
      })
})

// What the entry of a bracket filled is for its exits to close, also while those still wait for the rest of it.
describe('a close leaves what other orders and the exits of a half-filled bracket will close', () => {
  beforeEach(() => (f = fixture()))

  for (const [side, sign, enter, exit, symbol] of Object.entries(INSTRUMENTS).flatMap(([name, symbol]) => [
    [`${name}, long`, 1, says(symbol, 'Buy', 'Open'), says(symbol, 'Sell', 'Close'), symbol] as const,
    [`${name}, short`, -1, says(symbol, 'Sell', 'Open'), says(symbol, 'Buy', 'Close'), symbol] as const
  ])) {
    const buys = exit.startsWith('Buy')
    const there = (over: Record<string, unknown>, action: LegAction, quantity: number, remaining = quantity) => working(over, action, quantity, remaining, symbol)
    const part = (name: string) => ({ 'complex-order-id': 88, 'complex-order-tag': `OTOCO::${name}` })
    /** a bracket for 2 whose exits wait, as tastytrade lists it and the server heard */
    const bracket = (filled: number, status = 'Live') => {
      const entry = there({ ...part('trigger-order'), status }, enter, 2, 2 - filled)
      const exits = [1, 2].map(() => there({ ...part('order'), status: 'Contingent' }, exit, 2))
      f.engine.onOrders('A1', [entry, ...exits].map(mapOrder))
      return { entry, exits }
    }
    /** tastytrade has a newer version of an order; `told`: the server has heard */
    const now = (raw: any, over: Record<string, unknown>, remaining: number | undefined, told = true) => {
      Object.assign(raw, over, { 'updated-at': Number(raw['updated-at']) + 5 })
      raw.legs = [{ ...raw.legs[0], 'remaining-quantity': remaining === undefined ? undefined : String(remaining) }]
      if (!told) return
      f.broker.store('A1').orders.set(String(raw.id), mapOrder(raw))
      f.engine.onOrders('A1', [mapOrder(raw)])
    }
    const held = (n: number) => hold(sign * n, symbol)
    const review = (n: number) => close(order(exit, n, symbol))
    const refused = (n: number, why: RegExp) => expect(review(n)).rejects.toThrow(why)
    const exitsHold = /the exits of bracket #88 will close 1, so this could open a (short|long)\. Cancel bracket #88 first\./

    for (const first of [true, false])
      for (const status of ['Live', 'Rejected', 'Cancelled'])
        it(`${side}: the original ends ${first ? 'before' : 'after'} its waiting replacement becomes ${status}`, async () => {
          held(2)
          const reviewed = await review(2)
          const original = there({}, exit, 1)
          const next = there({ 'replaces-order-id': original.id, status: 'Contingent' }, exit, 1)
          const end = () => now(original, { status: 'Cancelled' }, 1)
          const oneTaken = async () => {
            await refused(2, /may already close 1/)
            expect((await review(1)).review).toBe('reviewed')
          }
          if (first) {
            await oneTaken()
            end()
          }
          await oneTaken()
          expect((await send(reviewed)).error).toMatch(/may already close 1/)
          now(next, { status }, 1)
          if (!first) {
            await oneTaken()
            end()
          }
          if (status === 'Live') await oneTaken()
          else expect((await send(await review(2))).outcome).toBe('accepted')
          expect(f.broker.transmits).toHaveLength(status === 'Live' ? 0 : 1)
        })

    it(`${side}: a waiting exit without its tag reserves only what the bracket entry filled`, async () => {
      const entry = there(part('trigger-order'), enter, 2, 1)
      const sibling = there({ ...part('order'), status: 'Contingent' }, exit, 2)
      const untagged = there({ 'complex-order-id': 88, status: 'Contingent' }, exit, 2)
      f.engine.onOrders('A1', [entry, sibling, untagged].map(mapOrder))
      held(3)
      await refused(3, exitsHold)
      expect((await send(await review(2))).outcome).toBe('accepted')
    })

    it(`${side}: a waiting replacement still belongs to the bracket even when only the original names it`, async () => {
      const { exits } = bracket(1)
      for (const o of exits) now(o, { status: 'Cancelled' }, 2)
      there({ 'replaces-order-id': exits[0].id, status: 'Contingent' }, exit, 2)
      held(3)
      await refused(3, exitsHold)
      expect((await send(await review(2))).outcome).toBe('accepted')
    })

    it(`${side}: 1 of 2 filled is not there to close, once for both exits, and the rest is`, async () => {
      bracket(1)
      held(1)
      await refused(1, exitsHold)
      held(3)
      await refused(3, exitsHold)
      expect((await send(await review(2))).outcome).toBe('accepted')
      expect(f.broker.transmits).toHaveLength(1)
    })

    for (const [status, left, n] of [
      ['Live', 1, 1],
      ['Filled', 0, 2]
    ] as const)
      it(`${side}: reports that leave out what instrument it is take no order of the bracket away, its entry ${status}`, async () => {
        const { entry, exits } = bracket(1)
        for (const o of [entry, ...exits] as any[]) delete o.legs[0]['instrument-type']
        now(entry, { status }, left)
        for (const o of exits) now(o, {}, 2)
        held(n)
        await refused(n, new RegExp(`the exits of bracket #88 will close ${n}`))
      })

    it(`${side}: nothing filled takes nothing`, async () => {
      bracket(0)
      held(1)
      expect((await send(await review(1))).outcome).toBe('accepted')
    })

    it(`${side}: an order over it ${symbol === ES ? 'that does not say it closes is warned' : 'says that it closes, and is refused'}`, async () => {
      bracket(1)
      held(1)
      const review = f.engine.preview(me, { accountNumber: 'A1', order: order(exit, 1, symbol) })
      if (symbol !== ES) return void (await expect(review).rejects.toThrow(exitsHold))
      const i = await review
      expect(i.warnings).toContainEqual({ code: 'also_closing', message: expect.stringMatching(exitsHold) })
    })

    it(`${side}: an entry that filled completely counts until its exits are live, and then those count, never both`, async () => {
      const b = bracket(2, 'Filled')
      held(3)
      await refused(2, /bracket #88 will close 2/)
      for (const o of b.exits) now(o, { status: 'Live' }, 2)
      await refused(2, /order #\d+ may already close 2/)
      expect((await send(await review(1))).outcome).toBe('accepted')
    })

    it(`${side}: exits that are live while the entry still works do not count twice`, async () => {
      const b = bracket(1)
      for (const o of b.exits) {
        o.legs[0].quantity = '1'
        now(o, { status: 'Live' }, 1)
      }
      held(2)
      await refused(2, exitsHold)
      expect((await send(await review(1))).outcome).toBe('accepted')
    })

    it(`${side}: an entry cancelled after 1 of 2 counts while its exits wait, and nothing does once they are gone`, async () => {
      const b = bracket(1, 'Cancelled')
      held(1)
      // nothing more will be bought, and an exit still says 2
      await refused(1, /bracket #88 will close 2/)
      for (const o of b.exits) now(o, { status: 'Cancelled' }, 2)
      expect((await send(await review(1))).outcome).toBe('accepted')
    })

    it(`${side}: what filled before the entry was changed counts too`, async () => {
      const b = bracket(1)
      now(b.entry, { status: 'Cancelled' }, 1)
      const changed = there({ ...part('trigger-order'), 'replaces-order-id': b.entry.id }, enter, 1, 1)
      held(1)
      await refused(1, exitsHold)
      now(changed, { status: 'Filled' }, 0)
      held(3)
      await refused(2, /bracket #88 will close 2/)
      expect((await send(await review(1))).outcome).toBe('accepted')
    })

    it(`${side}: with every exit cancelled nothing is reserved, with one left it is`, async () => {
      const { exits } = bracket(1)
      held(1)
      now(exits[0], { status: 'Cancelled' }, 2)
      await refused(1, exitsHold)
      now(exits[1], { status: 'Cancel Requested' }, 2)
      await refused(1, /Cancel bracket #88 first/)
      now(exits[1], { status: 'Cancelled' }, 2)
      expect((await send(await review(1))).outcome).toBe('accepted')
    })

    it(`${side}: what an exit already closed is no longer reserved`, async () => {
      const { exits } = bracket(2, 'Filled')
      // one exit works and closed 1; the other is not known to work yet, and can still close 2
      now(exits[0], { status: 'Live' }, 1)
      held(2)
      await refused(1, /bracket #88 will close 2/)
      exits[1].legs[0].quantity = '1'
      now(exits[1], {}, 1)
      await refused(2, /bracket #88 will close 1/)
      expect((await send(await review(1))).outcome).toBe('accepted')
    })

    for (const [first, filling, sibling] of [
      ['take-profit', 0, 1],
      ['stop', 1, 0]
    ] as const)
      it(`${side}: the ${first} closed 1 while the entry still works: what its sibling can close beyond that is reserved`, async () => {
        const { exits } = bracket(1)
        now(exits[filling], { status: 'Cancelled' }, 1)
        held(1)
        await refused(1, exitsHold)
        held(2)
        expect((await send(await review(1))).outcome).toBe('accepted')
        now(exits[sibling], {}, 1)
        // made smaller by its sibling's fill, it closes only what is still to fill: beside the close above, 1 is left
        expect((await send(await review(1))).outcome).toBe('accepted')
      })

    it(`${side}: no more is reserved than its largest exit can close`, async () => {
      const { exits } = bracket(2)
      for (const o of exits) {
        o.legs[0].quantity = '1'
        now(o, {}, 1)
      }
      held(2)
      await refused(2, exitsHold)
      expect((await send(await review(1))).outcome).toBe('accepted')
    })

    it(`${side}: an answer that lists no exit does not free what the entry filled`, async () => {
      const { exits } = bracket(1)
      f.broker.held.set('A1', f.broker.held.get('A1')!.filter((o) => !exits.includes(o)))
      for (const o of exits) f.broker.store('A1').orders.delete(String(o.id))
      held(1)
      await refused(1, exitsHold)
    })

    it(`${side}: an entry changed twice: all it filled counts`, async () => {
      const b = bracket(1)
      // tastytrade's answer about the group leaves out the ones before
      now(b.entry, { status: 'Cancelled', 'complex-order-id': undefined }, 1)
      const second = there({ ...part('trigger-order'), 'complex-order-id': undefined, 'replaces-order-id': b.entry.id, status: 'Cancelled' }, enter, 2, 1)
      there({ ...part('trigger-order'), 'replaces-order-id': second.id }, enter, 1, 1)
      held(1)
      await refused(1, /filled while its position was being read/)
      held(3)
      await refused(2, /bracket #88 will close 2/)
      expect((await send(await review(1))).outcome).toBe('accepted')
    })

    for (const status of ['Rejected', 'Cancelled'])
      it(`${side}: tastytrade no longer has the last exit, and the order that was to take its place is ${status}: ${status === 'Rejected' ? 'it may still work, so no close' : 'nothing is left to close it'}`, async () => {
        const { exits } = bracket(1)
        now(exits[0], { status: 'Cancelled' }, 2)
        const orders = f.broker.held.get('A1')!
        orders.splice(orders.indexOf(exits[1]), 1)
        const next = there({ ...part('order'), 'replaces-order-id': exits[1].id, status }, exit, 2)
        f.engine.onOrders('A1', [mapOrder(next)])
        const get = f.broker.getOrder.bind(f.broker)
        f.broker.getOrder = async (acct, id) => (id === String(exits[1].id) ? Promise.reject(new ApiError('Order not found', 404)) : get(acct, id))
        held(1)
        if (status === 'Rejected') await refused(1, exitsHold)
        else expect((await send(await review(1))).outcome).toBe('accepted')
      })

    for (const stored of ['ended', 'still working', undefined] as const)
      it(`${side}: tastytrade no longer has the entry before a change, ${stored ? `which our record shows ${stored}` : 'nor do we'}`, async () => {
        const b = bracket(1)
        const orders = f.broker.held.get('A1')!
        if (stored === 'ended') now(b.entry, { status: 'Cancelled' }, 1)
        if (!stored) f.forget(b.entry.id)
        orders.splice(orders.indexOf(b.entry), 1)
        there({ ...part('trigger-order'), 'replaces-order-id': b.entry.id }, enter, 1, 1)
        const get = f.broker.getOrder.bind(f.broker)
        f.broker.getOrder = async (acct, id) => (id === String(b.entry.id) ? Promise.reject(new ApiError('Order not found', 404)) : get(acct, id))
        held(1)
        await refused(1, stored === 'ended' ? exitsHold : /how much of bracket #88 has filled, for its exits to close, is not known.*Cancel bracket #88 first/)
        // as the message says
        await send(await f.engine.prepareCancel(me, { accountNumber: 'A1', complexOrderId: '88', clientRequestId: crypto.randomUUID() }))
        expect(f.broker.transmits.map((t) => t.kind)).toEqual(['cancelComplex'])
        for (const o of b.exits) now(o, { status: 'Cancelled' }, 2)
        expect((await send(await review(1))).outcome).toBe('accepted')
      })

    // the entry fills between the review and the send, while someone else closes 1
    for (const told of [true, false])
      it(`${side}: the entry fills while the user confirms, ${told ? 'as the server heard' : 'which only tastytrade knows yet'}`, async () => {
        const { entry } = bracket(0)
        held(1)
        const i = await review(1)
        now(entry, {}, 1, told)
        expect((await send(i)).outcome).toBe('refused')
        expect(f.broker.transmits).toHaveLength(0)
        await refused(1, exitsHold)
      })

    it(`${side}: a position that shows the fill before the order does is not there to close`, async () => {
      const { entry } = bracket(0)
      held(1)
      now(entry, {}, 1, false)
      await refused(1, /filled while its position was being read/)
      await refused(1, exitsHold)
    })

    const unknown: Record<string, () => unknown> = {
      'how much of the entry remains is not said': () => now(bracket(0).entry, {}, undefined),
      'the bracket cannot be read': () => (bracket(0), (f.broker.getComplexOrder = async () => Promise.reject(new Error('timeout')))),
      'the bracket has no entry': () => there({ ...part('order'), status: 'Contingent' }, exit, 2),
      'an entry it replaced is gone': () => (bracket(0), there({ ...part('trigger-order'), 'replaces-order-id': 1 }, enter, 1))
    }
    for (const [what, happen] of Object.entries(unknown))
      it(`${side}: nothing is closed when ${what}`, async () => {
        held(5)
        const i = await review(1)
        happen()
        expect((await send(i)).error).toMatch(/how much of bracket #88 has filled, for its exits to close, is not known.*Cancel bracket #88 first\. Nothing was sent/)
        expect(f.broker.transmits).toHaveLength(0)
        await refused(1, /how much of bracket #88 has filled, for its exits to close, is not known/)
      })

    it(`${side}: a bracket whose outcome is unknown may have filled, until it is acknowledged`, async () => {
      f.broker.script = () => ({ kind: 'unknown', reason: 'timeout' })
      const [takeProfit, stopLoss] = [6000 + sign * 100, 6000 - sign * 100]
      const lost = await send(await f.engine.preview(me, { accountNumber: 'A1', bracket: { entry: order(enter, 2, symbol), takeProfit, stopLoss, exitTif: 'GTC' } }))
      expect(lost.outcome).toBe('unknown')
      held(1)
      await refused(1, /how much of an entry whose outcome is unknown \(.*acknowledge it\) has filled/)
      f.engine.acknowledge(lost.id, 'dev_a', 0)
      f.broker.script = null
      expect((await send(await review(1))).outcome).toBe('accepted')
    })

    it(`${side}: a working close cannot be changed into what the exits will close, at the review and at the send`, async () => {
      held(1)
      const mine = await send(await review(1))
      const raw = f.broker.held.get('A1')!.find((o) => String(o.id) === mine.broker!.orderId)
      raw.legs = [{ 'instrument-type': instrumentTypeOfSymbol(symbol), symbol, quantity: '1', 'remaining-quantity': '1', action: exit, fills: [] }]
      now(raw, { status: 'Live', 'price-effect': buys ? 'Debit' : 'Credit' }, 1)
      const reprice = () => f.engine.preview(me, { accountNumber: 'A1', orderId: String(raw.id), changes: { orderType: 'Limit', timeInForce: 'Day', price: 6050, priceEffect: buys ? 'Debit' : 'Credit' } })
      const { entry } = bracket(0)
      const i = await reprice()
      now(entry, {}, 1, false)
      expect((await send(i)).outcome).toBe('refused')
      expect(f.broker.transmits).toHaveLength(1)
      await expect(reprice()).rejects.toThrow(/the exits of bracket #88 will close 1.*Cancel bracket #88 first\. Order #\d+ was there to close that position; it can be cancelled instead/)
      // with enough for both it can
      held(2)
      expect((await send(await reprice())).outcome).toBe('accepted')
    })
  }
})

/** The part of an order that asks tastytrade to refuse a close of nothing. */
const STRICT = { 'advanced-instructions': { 'strict-position-effect-validation': true } }

// Every kind of order × what is held × instrument: what the server lets out, and which of it asks tastytrade to refuse a close of nothing.
describe('what goes out with something to close', () => {
  beforeEach(() => (f = fixture()))

  const opensShort = /^You hold 0 .*, so this would open a short/
  const forExits = /You hold 1 .* and the exits of bracket #88 will close 1, so this could open a short\. Cancel bracket #88 first/
  const insteadOf = (why: RegExp) => new RegExp(`${why.source}.*Order #\\d+ was there to close that position; it can be cancelled instead`)
  /** 'sent', or why not. A future's plain Sell says nothing of closing, so in a roll it may open; as a single close its client says so (`closes`). */
  const TABLE: Record<string, (future: boolean) => Record<'flat' | 'held' | 'half-filled bracket', 'sent' | RegExp>> = {
    single: () => ({ flat: opensShort, held: 'sent', 'half-filled bracket': forExits }),
    roll: (future) => ({ flat: future ? 'sent' : opensShort, held: 'sent', 'half-filled bracket': future ? 'sent' : forExits }),
    'bracket exit': (future) => ({ flat: 'sent', held: future ? /must open from flat/ : 'sent', 'half-filled bracket': future ? /must open from flat/ : /There are working orders/ }),
    'price change': () => ({ flat: insteadOf(opensShort), held: 'sent', 'half-filled bracket': insteadOf(forExits) })
  }

  for (const [instrument, symbol] of Object.entries(INSTRUMENTS)) {
    const [buy, sell] = [says(symbol, 'Buy', 'Open'), says(symbol, 'Sell', 'Close')]
    const other = symbol.startsWith('.') || symbol === ES ? './ESH7 ESH7 270319C6000' : 'AAPL  270319C00105000'
    /** a close of ours that works, for the price change */
    let mine: string | undefined
    const reviews: Record<string, () => Promise<OrderIntent>> = {
      single: () => close(order(sell, 1, symbol)),
      roll: () => f.engine.preview(me, { accountNumber: 'A1', order: { ...order(sell, 1, symbol), legs: [...order(sell, 1, symbol).legs, ...order('Sell to Open', 1, other).legs] } }),
      'bracket exit': () => f.engine.preview(me, { accountNumber: 'A1', bracket: { entry: order(buy, 1, symbol), takeProfit: 7000, stopLoss: 5000, exitTif: 'GTC' } }),
      'price change': () => change(mine)
    }
    for (const [kind, expected] of Object.entries(TABLE))
      for (const [position, goes] of Object.entries(expected(symbol === ES)))
        it(`${instrument}, ${kind}, ${position}: ${goes === 'sent' ? 'sent' : 'refused'}`, async () => {
          if (kind === 'price change') {
            hold(1, symbol)
            mine = (await send(await reviews.single())).broker!.orderId
            f.broker.transmits.length = f.broker.dryRuns.length = 0
          }
          hold(position === 'flat' ? 0 : 1, symbol)
          if (position === 'half-filled bracket') {
            const part = (name: string) => ({ 'complex-order-id': 88, 'complex-order-tag': `OTOCO::${name}` })
            f.engine.onOrders('A1', [working(part('trigger-order'), buy, 2, 1, symbol), working({ ...part('order'), status: 'Contingent' }, sell, 2, 2, symbol)].map(mapOrder))
          }
          if (goes !== 'sent') {
            await expect(reviews[kind]()).rejects.toThrow(goes)
            return expect(f.broker.transmits).toEqual([])
          }
          expect(await send(await reviews[kind]())).toMatchObject({ outcome: 'accepted' })
          const [{ body }] = f.broker.transmits as { body: any }[]
          expect(f.broker.dryRuns.map((x) => x.body)).toEqual([body])
          const closes = symbol !== ES && (kind === 'single' || kind === 'roll')
          expect({ 'advanced-instructions': body['advanced-instructions'] }).toEqual(closes ? STRICT : { 'advanced-instructions': undefined })
          expect(JSON.stringify([body['trigger-order'], body.orders, body.legs])).not.toContain('advanced-instructions')
        })

    if (symbol === ES) continue
    const none = 'You cannot route a closing order without an existing position to close.'
    for (const kind of ['single', 'roll'])
      for (const when of ['dry-run', 'send'] as const)
        it(`${instrument}, ${kind}: the position goes just before the ${when}: tastytrade refuses it, in words, and nothing opens`, async () => {
          hold(1, symbol)
          if (when === 'dry-run') {
            const dryRun = f.broker.dryRun.bind(f.broker)
            f.broker.dryRun = async (...a) => (hold(0, symbol), dryRun(...a))
            const i = await reviews[kind]()
            expect(i).toMatchObject({ outcome: 'denied', error: `Dry-run failed: ${none}`, dryRun: { ok: false, errors: [{ message: none }] } })
            return expect(f.broker.transmits).toEqual([])
          }
          f.broker.script = (op, b) => (hold(0, symbol), b.accept(op))
          expect(await send(await reviews[kind]())).toMatchObject({ outcome: 'rejected', error: none })
          expect(f.broker.transmits).toHaveLength(1)
          expect(f.broker.held.get('A1')).toEqual([])
        })
  }
})

for (const kind of ['stock', 'option', 'future option'] as const)
  it(`${kind}: a close that a server from before the update reviewed, without that part, is not sent after it but reviewed again`, async () => {
    f = fixture()
    const symbol = INSTRUMENTS[kind]
    hold(1, symbol)
    const old = await close(order('Sell to Close', 1, symbol))
    f.store.db.query("UPDATE intents SET request = json_remove(request, '$.advanced-instructions') WHERE id = ?").run(old.id)
    f.engine.stop()
    const updated = f.restart()
    // The position goes while the order is on its way: without that part tastytrade would open a short.
    f.broker.script = (op, b) => (hold(0, symbol), b.accept(op))
    const sent = await updated.submit(me, { intentId: old.id, accountNumber: 'A1' })
    expect(f.broker.transmits).toEqual([])
    expect(sent).toMatchObject({ outcome: 'refused', error: 'The server was updated since review; nothing was sent. Review it again.' })
  })

describe('against the simulator', () => {
  const flat = '5WT00002'
  /** Asked for one of `lost`, tastytrade says it has no such order, and its answers about a bracket leave out one of `omitted`; its lists have them, but for the `unlisted`. */
  const loses = (sim: { request: Function }, lost: Set<number>, omitted = lost, unlisted = new Set<number>()) => {
    const request = sim.request.bind(sim)
    sim.request = async (method: string, path: string, ...rest: unknown[]) => {
      const id = Number(/\/orders\/(\d+)$/.exec(path)?.[1])
      if (method === 'GET' && lost.has(id)) throw new ApiError('Order not found', 404)
      const res = structuredClone(await request(method, path, ...rest))
      if (method === 'GET' && /\/orders(\/live)?$/.test(path)) {
        res.data.items = res.data.items.filter((o: { id: number }) => !unlisted.has(o.id))
        if (res.pagination) res.pagination['total-items'] = res.pagination['current-item-count'] = res.data.items.length
      }
      if (method !== 'GET' || !/\/complex-orders\/\d+$/.test(path)) return res
      if (omitted.has(res.data['trigger-order']?.id)) delete res.data['trigger-order']
      res.data.orders = res.data.orders.filter((o: { id: number }) => !omitted.has(o.id))
      return res
    }
  }
  const start = async (admin = false) => {
    const own = (h = await startServer())
    h.config.limits.orderActionsPerMinute = 1e6
    const { session } = h.server
    const synced = () => new Promise<void>((r) => session.on({ status() {}, account() {}, resynced: (a: string) => a === flat && r() } as never))
    await synced()
    const { client } = await pairClient(own, admin ? ['read', 'preview', 'trade', 'modify', 'admin'] : ['read', 'preview', 'trade', 'modify'])
    const sim = session.sim!
    const broker = session.brokerage!
    sim.matching = false
    const submit = (i: OrderIntent) => client.submitIntent({ accountNumber: i.accountNumber, intentId: i.id })
    return {
      client,
      sim,
      broker,
      submit,
      stop: own.close,
      /** The server begins anew: it has heard of no order but those that tastytrade still tells of. What was reviewed before may be sent, as its connection is the first again. */
      restart: async () => {
        const again = synced()
        ;(session as unknown as { lifeGen: number }).lifeGen--
        await session.restart()
        await again
      },
      resync: () => session.brokerage!.store(flat).resync(),
      /** Nothing is known of an order any more, nor saved. A check under way ends first: its answers, from before, would tell of the order again. */
      forget: async (id: unknown) => {
        const { scans } = (own.server.engine as unknown as { reconciler: { scans: Map<string, Promise<void>> } }).reconciler
        while (scans.has(flat)) await scans.get(flat)
        const { orders, dropped } = session.brokerage!.store(flat) as unknown as Record<'orders' | 'dropped', Map<string, unknown>>
        for (const known of [orders, dropped]) known.delete(String(id))
        forgetSaved(own.store, id)
      },
      held: async (acct: string, symbol: string) => (await session.brokerage!.positions(acct)).find((p) => p.symbol === symbol)?.quantity ?? 0,
      fill: async (acct: string, id: number, fraction?: number) => {
        sim.fillNow(id, fraction)
        await session.brokerage!.store(acct).resync()
      },
      /** a filled bracket: its two exits work */
      bracket: async (symbol: string, action: LegAction, price: number, takeProfit: number, stopLoss: number) => {
        const entry = order(action, 1, symbol, price)
        const r = await submit(await client.preview({ accountNumber: flat, bracket: { entry, takeProfit, stopLoss, exitTif: 'GTC' } }))
        sim.fillNow(Number(r.broker!.orderId))
        await broker.store(flat).resync()
        const [, tp, sl] = sim.allOrders().filter((o) => o['account-number'] === flat)
        return { tp, sl, symbol: tp.legs[0].symbol as string }
      },
      reprice: (id: unknown, price: number) => client.preview({ accountNumber: flat, orderId: String(id), changes: { orderType: 'Limit', timeInForce: 'GTC', price, priceEffect: 'Credit' } })
    }
  }
  /** Asks for these orders now; tastytrade's answers, as they are now, arrive only once the returned function is called. */
  const asks = async ({ sim, broker }: Awaited<ReturnType<typeof start>>, ids: number[]) => {
    const { request } = sim
    let give = () => {}
    const given = new Promise<void>((r) => (give = r))
    let all = () => {}
    const asked = new Promise<void>((r) => (all = r))
    let left = ids.length
    sim.request = async <T,>(...of: Parameters<typeof request>) => {
      const res = structuredClone(await request.apply(sim, of)) as T
      if (!--left) all()
      await given
      return res
    }
    const answers = ids.map((id) => broker.getOrder(flat, String(id)).catch(() => {}))
    await asked
    sim.request = request
    return async () => (give(), void (await Promise.all(answers)))
  }
  const market = (action: LegAction, quantity: number, symbol = '/ES'): OrderRequest => ({ orderType: 'Market', timeInForce: 'Day', legs: [{ instrumentType: instrumentTypeOfSymbol(symbol), symbol, quantity, action }] })

  const names = { future: '/ES', stock: 'AAPL', option: INSTRUMENTS.option } as const
  const actions = (name: string, enter: 'Buy' | 'Sell', exit: 'Buy' | 'Sell'): [LegAction, LegAction] => (name === '/ES' ? [enter, exit] : [`${enter} to Open`, `${exit} to Close`])

  for (const agent of [false, true])
    it(`a waiting price change stops a second futures close from ${agent ? 'an approved agent' : 'a paired device'}`, async () => {
      const { client, sim, broker, submit, held } = await start(agent)
      const accountNumber = '5WT00001'
      const request = { accountNumber, closes: true, order: order('Sell', 1, '/ES', 6500) }
      let approvals = 0
      let preview = async () => (await client.preview(request)).id
      let place = async (intentId: string) => client.submitIntent({ accountNumber, intentId })
      if (agent) {
        client.on('approval', (a) => {
          approvals++
          void client.call('approvals.respond', { id: a.id, approved: true })
        })
        const { settings } = await client.call('agent.status')
        await client.call('agent.update', {
          patch: {
            enabled: true,
            requireApproval: true,
            accounts: [accountNumber],
            maxNotional: 500000,
            allowedInstrumentTypes: ['Future'],
            permissions: { ...settings.permissions, 'orders:preview': true, 'orders:place': true }
          }
        })
        const { token } = await client.call('agent.token')
        const tool = async (name: string, args: unknown) => {
          const res = await fetch(`${h!.url}/mcp`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
          })
          const { result } = await res.json()
          if (result.isError) throw new Error(result.content[0].text)
          return JSON.parse(result.content[0].text)
        }
        preview = async () => (await tool('preview_order', request)).intentId
        place = (intentId) => tool('place_order', { accountNumber, intentId })
      }

      const earlier = await preview()
      const orderId = (await submit(await client.preview(request))).broker!.orderId!
      const change = await client.preview({ accountNumber, orderId, changes: { orderType: 'Limit', timeInForce: 'Day', price: 6499, priceEffect: 'Credit' } })
      const transport = sim as unknown as { createOrder(a: string, body: unknown, extra: object): unknown; setStatus(o: unknown, status: string): void }
      const make = transport.createOrder.bind(sim)
      transport.createOrder = (a, body, extra) => make(a, body, { ...extra, status: 'Contingent' })
      const changed = await submit(change)
      transport.createOrder = make
      await broker.getOrder(accountNumber, orderId)
      const next = sim.allOrders().find((o) => o.id === Number(changed.broker!.orderId))
      expect(next.status).toBe('Contingent')
      expect(broker.store(accountNumber).recordOf(orderId)?.status).toBe('Cancelled')

      const why = /may already close 1, so this could open a short/
      await expect(preview()).rejects.toThrow(why)
      if (agent) await expect(place(earlier)).rejects.toThrow(why)
      else expect((await place(earlier)).error).toMatch(why)
      expect(approvals).toBe(agent ? 1 : 0)
      expect(await held(accountNumber, next.legs[0].symbol)).toBe(1)
      transport.setStatus(next, 'Live')
      await broker.getOrder(accountNumber, String(next.id))
      await expect(preview()).rejects.toThrow(why)
      expect(sim.mutations.map((m) => m.method)).toEqual(['POST', 'PUT'])
      sim.fillNow(next.id)
      expect(await held(accountNumber, next.legs[0].symbol)).toBe(0)
    })

  it('another close that finishes during the last position read is not missed', async () => {
    const s = await start()
    const acct = '5WT00001'
    const place = async (action: LegAction, n: number) => Number((await s.submit(await s.client.preview({ accountNumber: acct, order: market(action, n) }))).broker!.orderId)
    // the account starts with one long
    await s.fill(acct, await place('Buy', 2))
    const i = await s.client.preview({ accountNumber: acct, order: market('Sell', 1), closes: true })
    const symbol = i.effects![0].symbol
    expect(i.effects![0].position).toBe(3)
    const other = await place('Sell', 3)
    await s.fill(acct, other, 1 / 3)
    const read = s.broker.positions.bind(s.broker)
    s.broker.positions = async (a) => {
      const held = await read(a)
      s.broker.positions = read
      Object.assign(s.sim, { push() {} })
      s.sim.fillNow(other)
      await s.client.call('account.todayOrders', { accountNumber: acct })
      return held
    }
    const sent = s.sim.mutations.length
    expect((await s.submit(i)).outcome).toBe('refused')
    expect(s.sim.mutations).toHaveLength(sent)
    expect(await s.held(acct, symbol)).toBe(0)
  }, 30_000)

  it('a new price for the exit of a futures bracket is not sent once the position is gone', async () => {
    const s = await start()
    const { tp, symbol } = await s.bracket('/ES', 'Buy', 6000, 7000, 5000)
    const i = await s.reprice(tp.id, 1)
    expect(i.effects).toEqual([{ symbol, action: 'Sell', quantity: 1, position: 1, effect: 'closes' }])
    const out = await s.submit(await s.client.preview({ accountNumber: flat, order: market('Sell', 1) }))
    await s.fill(flat, Number(out.broker!.orderId))
    expect(await s.held(flat, symbol)).toBe(0)
    expect((await s.submit(i)).error).toMatch(/You now hold 0 \/ES\w+, so this would open a short/)
    expect(await s.held(flat, symbol)).toBe(0)
  }, 30_000)

  for (const [side, enter, exit, takeProfit, stopLoss] of [
    ['long', 'Buy', 'Sell', 7000, 5000],
    ['short', 'Sell', 'Buy', 5000, 7000]
  ] as const)
    for (const reviewed of ['once 1 of 2 filled', 'before anything filled'] as const)
      it(`a ${side} bracket half fills, is closed (reviewed ${reviewed}), fills and is stopped out: the position never crosses zero`, async () => {
        const s = await start()
        const placed = await s.submit(await s.client.preview({ accountNumber: flat, bracket: { entry: order(enter, 2), takeProfit, stopLoss, exitTif: 'GTC' } }))
        const [entry, tp, sl] = s.sim.allOrders().filter((o) => o['account-number'] === flat)
        const symbol = entry.legs[0].symbol as string
        const history = [0]
        const fill = async (id: number, fraction?: number) => {
          await s.fill(flat, id, fraction)
          history.push(await s.held(flat, symbol))
        }
        const review = () => s.client.preview({ accountNumber: flat, order: market(exit, 1), closes: true })
        const sign = side === 'long' ? 1 : -1
        let i: OrderIntent | Error
        if (reviewed === 'before anything filled') {
          // 1 held from another order, closed elsewhere just as the entry fills 1
          await fill(Number((await s.submit(await s.client.preview({ accountNumber: flat, order: market(enter, 1) }))).broker!.orderId))
          i = await review()
          await fill(Number((await s.submit(await s.client.preview({ accountNumber: flat, order: market(exit, 1) }))).broker!.orderId))
          await fill(entry.id, 0.5)
        } else {
          await fill(entry.id, 0.5)
          i = await review().catch((e: Error) => e)
        }
        expect(history.at(-1)).toBe(sign)
        const r = i instanceof Error ? undefined : await s.submit(i)
        if (r?.outcome === 'accepted') await fill(Number(r.broker!.orderId))
        await fill(entry.id)
        await fill(sl.id)
        expect(history.every((n) => n * sign >= 0), history.join(' → ')).toBe(true)
        expect(history.at(-1)).toBe(0)
        expect(tp.status).toBe('Cancelled')
        if (i instanceof Error) expect(i.message).toMatch(/You hold -?1 \/ES\w+ and the exits of bracket #(\d+) will close 1.*Cancel bracket #\1 first/)
        else expect(r!.outcome).toBe('refused')
        expect(placed.outcome).toBe('accepted')
      }, 30_000)

  for (const [side, enter, exit, stopLoss] of [
    ['long', 'Buy', 'Sell', 5000],
    ['short', 'Sell', 'Buy', 7000]
  ] as const) {
    const sign = side === 'long' ? 1 : -1
    const credit = (a: LegAction) => (a === 'Buy' ? 'Debit' : 'Credit')
    /** an entry for 2 with a stop, nothing filled */
    const oto = async () => {
      const s = await start()
      const placed = await s.submit(await s.client.preview({ accountNumber: flat, bracket: { entry: order(enter, 2), stopLoss, exitTif: 'GTC' } }))
      const [entry, stop] = s.sim.allOrders().filter((o) => o['account-number'] === flat)
      const symbol = entry.legs[0].symbol as string
      const change = (id: unknown, action: LegAction) => s.client.preview({ accountNumber: flat, orderId: String(id), changes: { orderType: 'Limit', timeInForce: 'Day', price: 6010, priceEffect: credit(action) } })
      const cancel = (target: { orderId: string } | { complexOrderId: string }) => s.client.prepareCancel({ accountNumber: flat, ...target, clientRequestId: crypto.randomUUID() })
      const ended = async (id: unknown) => {
        while (!isTerminal(s.sim.allOrders().find((o) => o.id === Number(id))?.status ?? 'Cancelled')) await new Promise((r) => setTimeout(r, 20))
        await s.resync()
      }
      return { ...s, entry, stop, symbol, group: placed.broker!.complexOrderId!, change, cancel, ended, close: (n = 1) => s.client.preview({ accountNumber: flat, order: market(exit, n), closes: true }) }
    }

    it(`${side}: a plain order that opened, given a new price once a bracket half filled, warns like a new one`, async () => {
      const s = await oto()
      const mine = await s.submit(await s.client.preview({ accountNumber: flat, order: order(exit) }))
      await s.fill(flat, s.entry.id, 0.5)
      const warning = { code: 'also_closing', message: expect.stringMatching(/the exits of bracket #(\d+) will close 1, so this could open a (short|long)\. Cancel bracket #\1 first\./) }
      expect((await s.client.preview({ accountNumber: flat, order: order(exit) })).warnings).toContainEqual(warning)
      expect((await s.change(mine.broker!.orderId, exit)).warnings).toContainEqual(warning)
    }, 30_000)

    it(`${side}: with the only exit of a half-filled bracket cancelled, what it filled can be closed`, async () => {
      const s = await oto()
      await s.fill(flat, s.entry.id, 0.5)
      await expect(s.close()).rejects.toThrow(/Cancel bracket #\d+ first/)
      expect((await s.submit(await s.cancel({ orderId: String(s.stop.id) }))).outcome).toBe('accepted')
      await s.ended(s.stop.id)
      expect(s.entry.status).toBe('Live')
      await s.fill(flat, Number((await s.submit(await s.close())).broker!.orderId))
      expect(await s.held(flat, s.symbol)).toBe(0)
    }, 30_000)

    it(`${side}: an answer about the bracket from before its entry half filled does not undo the fill`, async () => {
      const s = await oto()
      const before = await s.broker.getComplexOrder(flat, s.group)
      await s.fill(flat, s.entry.id, 0.5)
      s.broker.getComplexOrder = async () => structuredClone(before)
      await expect(s.close()).rejects.toThrow(/You hold -?1 \/ES\w+ and the exits of bracket #(\d+) will close 1.*Cancel bracket #\1 first/)
    }, 30_000)

    it(`${side}: a half-filled bracket that a list of the open orders left out still keeps what its exits will close`, async () => {
      const s = await oto()
      await s.fill(flat, s.entry.id, 0.5)
      const { orders, dropped } = s.broker.store(flat) as unknown as { orders: Map<string, unknown>; dropped: Map<string, unknown> }
      for (const [id, order] of orders) dropped.set(id, { order, at: Date.now() })
      orders.clear()
      await expect(s.close()).rejects.toThrow(/You hold -?1 \/ES\w+ and the exits of bracket #(\d+) will close 1.*Cancel bracket #\1 first/)
    }, 30_000)

    for (const which of ['the exit that works', 'the entry'] as const)
      it(`${side}: a half-filled bracket, one exit cancelled, and tastytrade's lists have ${which} but it is not found: no close, and the other exit can be cancelled`, async () => {
        const s = await start()
        await s.submit(await s.client.preview({ accountNumber: flat, bracket: { entry: order(enter, 2), takeProfit: 12000 - stopLoss, stopLoss, exitTif: 'GTC' } }))
        const [entry, tp, sl] = s.sim.allOrders().filter((o) => o['account-number'] === flat)
        const submitCancel = async (id: number) => {
          const i = await s.client.prepareCancel({ accountNumber: flat, orderId: String(id), clientRequestId: crypto.randomUUID() })
          expect((await s.submit(i)).outcome).toBe('accepted')
          while (!isTerminal(s.sim.allOrders().find((o) => o.id === id)!.status)) await new Promise((r) => setTimeout(r, 20))
          await s.broker.store(flat).resync()
          return i.summary.join()
        }
        const close = () => s.client.preview({ accountNumber: flat, order: market(exit, 1), closes: true })
        await s.fill(flat, entry.id, 0.5)
        await submitCancel(tp.id)
        await expect(close()).rejects.toThrow(/the exits of bracket #(\d+) will close 1.*Cancel bracket #\1 first/)
        const lost = new Set([which === 'the entry' ? entry.id : sl.id])
        loses(s.sim, lost)
        await expect(close()).rejects.toThrow(which === 'the entry' ? /how much of bracket #(\d+) has filled, for its exits to close, is not known.*Cancel bracket #\1 first/ : /the exits of bracket #(\d+) will close 1.*Cancel bracket #\1 first/)
        expect(await s.held(flat, entry.legs[0].symbol)).toBe(sign)
        // Nobody is locked out of the last exit, and with it gone the position can be closed.
        if (which !== 'the entry') lost.clear()
        const said = await submitCancel(sl.id)
        expect(said).toContain(which === 'the entry' ? `The entry #${entry.id} filled at least 1 of 2; the rest couldn't be read (tastytrade no longer has that order): after this cancel` : `The entry #${entry.id} filled 1 of 2: after this cancel`)
        await s.fill(flat, Number((await s.submit(await close())).broker!.orderId))
        expect(await s.held(flat, entry.legs[0].symbol)).toBe(0)
      }, 30_000)

    /** A bracket for 2 that filled 1, its take-profit cancelled, and then tastytrade never tells of its stop again. */
    const lastExitGone = async () => {
      const s = await start()
      await s.submit(await s.client.preview({ accountNumber: flat, bracket: { entry: order(enter, 2), takeProfit: 12000 - stopLoss, stopLoss, exitTif: 'GTC' } }))
      const [entry, tp, stop] = s.sim.allOrders().filter((o) => o['account-number'] === flat)
      await s.fill(flat, entry.id, 0.5)
      const cancel = (what: object) => s.client.prepareCancel({ accountNumber: flat, ...what, clientRequestId: crypto.randomUUID() } as never)
      await s.submit(await cancel({ orderId: String(tp.id) }))
      while (tp.status !== 'Cancelled') await new Promise((r) => setTimeout(r, 20))
      await s.resync()
      const gone = new Set([stop.id as number])
      loses(s.sim, gone, gone, gone)
      return { ...s, entry, stop, cancel, group: String(entry['complex-order-id']) }
    }

    it(`${side}: after a restart, an exit that tastytrade never tells of again still counts: no close beside it`, async () => {
      const s = await lastExitGone()
      await s.restart()
      await expect(s.client.preview({ accountNumber: flat, order: market(exit, 1), closes: true })).rejects.toThrow(/the exits of bracket #(\d+) will close 1.*Cancel bracket #\1 first/)
      await s.fill(flat, s.entry.id)
      await s.fill(flat, s.stop.id)
      expect(await s.held(flat, s.entry.legs[0].symbol)).toBe(0)
    }, 30_000)

    it(`${side}: after a restart, the review of a bracket's cancel names an exit that tastytrade never tells of again, and it can be sent`, async () => {
      const s = await lastExitGone()
      await s.restart()
      const review = await s.cancel({ complexOrderId: s.group })
      expect(review.summary).toEqual([
        `Cancel complex order ${s.group}: 2 open orders`,
        expect.stringMatching(new RegExp(`^#${s.entry.id} entry of `)),
        expect.stringMatching(new RegExp(`^#${s.stop.id} stop loss of .* Contingent, unconfirmed, as last seen; tastytrade doesn't show it now$`)),
        `The entry #${s.entry.id} filled 1 of 2: after this cancel that position is without these exits`,
        'Account 5WT00002'
      ])
      expect((await s.submit(review)).outcome).toBe('accepted')
      while (s.stop.status !== 'Cancelled') await new Promise((r) => setTimeout(r, 20))
    }, 30_000)

    // A restart changes nothing: whatever tastytrade no longer tells of, the server answers as it would have without one.
    type Bracket = { entry: any; tp: any; stop: any }
    const states: Record<string, (s: Awaited<ReturnType<typeof start>>, b: Bracket, cancel: (id: number) => Promise<void>) => Promise<number[]>> = {
      nothing: async (s, { entry }) => (await s.fill(flat, entry.id, 0.5), []),
      'the last exit': async (s, { entry, tp, stop }, cancel) => (await s.fill(flat, entry.id, 0.5), await cancel(tp.id), [stop.id]),
      'both exits': async (s, { entry, tp, stop }) => (await s.fill(flat, entry.id, 0.5), [tp.id, stop.id]),
      'both exits of a filled entry': async (s, { entry, tp, stop }) => (await s.fill(flat, entry.id), [tp.id, stop.id]),
      'the entry': async (s, { entry }) => (await s.fill(flat, entry.id, 0.5), [entry.id]),
      'the entry before a price change': async (s, { entry }) => {
        s.sim.faults.push({ on: 'replace', kind: 'fill-first' })
        await s.submit(await s.client.preview({ accountNumber: flat, orderId: String(entry.id), changes: { orderType: 'Limit', timeInForce: 'Day', price: 6010, priceEffect: credit(enter) } }))
        await s.resync()
        return [entry.id]
      },
      'an exit whose size could not be read': async (s, { entry, tp, stop }, cancel) => {
        await s.fill(flat, entry.id, 0.5)
        await cancel(tp.id)
        stop.legs[0].quantity = 'soon'
        await s.forget(stop.id)
        await s.resync()
        return [stop.id]
      },
      'an exit of which nothing says what it is': async (s, { entry, tp, stop }, cancel) => {
        await s.fill(flat, entry.id, 0.5)
        await cancel(tp.id)
        // All that tells of it is an order that was to take its place.
        ;(s.sim as unknown as { orders: Map<number, unknown> }).orders.set(1, { ...structuredClone(stop), id: 1, status: 'Rejected', 'replaces-order-id': stop.id })
        await s.resync()
        await s.forget(stop.id)
        return [stop.id]
      }
    }
    for (const [missing, happens] of Object.entries(states))
      for (const lists of missing === 'nothing' ? ['tell all'] : ['still have it', 'leave it out'])
        for (const target of ['the bracket', 'an exit'] as const)
          it(`${side}: not found: ${missing}; the lists ${lists}; ${target} is cancelled: the same with a restart before the review or before the send, and with answers that arrive only after it`, async () => {
            const run = async (restart?: 'review' | 'send', late = false) => {
              const s = await start()
              try {
                await s.submit(await s.client.preview({ accountNumber: flat, bracket: { entry: order(enter, 2), takeProfit: 12000 - stopLoss, stopLoss, exitTif: 'GTC' } }))
                const [entry, tp, stop] = s.sim.allOrders().filter((o) => o['account-number'] === flat)
                const cancel = (what: object) => s.client.prepareCancel({ accountNumber: flat, ...what, clientRequestId: crypto.randomUUID() } as never)
                // What the session before the restart asked for when nothing had happened yet. Of an exit that is made unknown it would say what it is.
                const arrive = late ? await asks(s, [entry.id, tp.id, ...(missing.startsWith('an exit') ? [] : [stop.id])]) : async () => {}
                const lost = new Set(
                  await happens(s, { entry, tp, stop }, async (id) => {
                    await s.submit(await cancel({ orderId: String(id) }))
                    while (!isTerminal(s.sim.allOrders().find((o) => o.id === id)!.status)) await new Promise((r) => setTimeout(r, 20))
                    await s.resync()
                  })
                )
                loses(s.sim, lost, lost, lists === 'leave it out' ? lost : undefined)
                await s.resync()
                if (restart === 'review') await s.restart().then(arrive)
                const said = (i: Promise<OrderIntent>) => i.then((x) => [...(x.summary ?? []), ...(x.warnings ?? []).map((w) => w.message)], (e: Error) => e.message)
                const close = await said(s.client.preview({ accountNumber: flat, order: market(exit, 1), closes: true }))
                const others = [await said(cancel({ orderId: String(entry.id) })), await said(s.reprice(stop.id, stopLoss))]
                const i = await cancel(target === 'the bracket' ? { complexOrderId: String(entry['complex-order-id']) } : { orderId: String(stop.id) }).catch((e: Error) => e)
                if (restart === 'send') await s.restart().then(arrive)
                const sent = i instanceof Error ? undefined : await s.submit(i)
                // Of the two exits of one bracket either may be named.
                return { close: String(close).replace(new RegExp(`#(${tp.id}|${stop.id}) may`), 'an exit may'), others, review: i instanceof Error ? i.message : i.summary, sent: sent && { outcome: sent.outcome, error: sent.error }, deletes: s.sim.mutations.filter((m) => m.method === 'DELETE').map((m) => m.path) }
              } finally {
                await s.stop()
              }
            }
            const [without, ...restarted] = await Promise.all([run(), run('review'), run('send'), run('review', true), run('send', true)]).finally(() => (h = undefined))
            expect(without.close).toMatch(/so this could open a|can't be read \(quantity of #\d+\)/)
            expect(restarted).toEqual([without, without, without, without])
          }, 30_000)

    for (const fills of [0, 1])
      it(`${side}: tastytrade's lists have an entry that filled ${fills} of 2 but it is not found, and it fills 1 after the review of its exit's cancel: not sent, until a review says so`, async () => {
        const s = await oto()
        if (fills) await s.fill(flat, s.entry.id, 0.5)
        loses(s.sim, new Set([s.entry.id]))
        const cancel = () => s.cancel({ orderId: String(s.stop.id) })
        const missing = '(tastytrade no longer has that order)'
        const without = 'after this cancel that position is without this exit'
        const review = await cancel()
        expect(review.summary).toContain(fills ? `The entry #${s.entry.id} filled at least 1 of 2; the rest couldn't be read ${missing}: ${without}` : `What the entry #${s.entry.id} filled couldn't be read ${missing}. If it filled, ${without}`)
        await s.fill(flat, s.entry.id, fills ? 1 : 0.5)
        const said = fills ? `The entry #${s.entry.id} filled 2 of 2 by this server's stored record ${missing}: ${without}` : `The entry #${s.entry.id} filled at least 1 of 2; the rest couldn't be read ${missing}: ${without}`
        expect(await s.submit(review)).toMatchObject({ outcome: 'refused', error: expect.stringContaining(said) })
        expect(s.sim.mutations.filter((m) => m.method === 'DELETE')).toEqual([])
        const next = await cancel()
        expect(next.summary).toContain(said)
        expect((await s.submit(next)).outcome).toBe('accepted')
      }, 30_000)

    for (const target of ['the bracket', 'its exit, then its entry', 'its entry, then its exit'] as const)
      it(`${side}: a half-filled entry whose order before a price change is gone: ${target} can be cancelled, and then the position closed`, async () => {
        const s = await oto()
        const id = (await s.submit(await s.change(s.entry.id, enter))).broker!.orderId!
        await s.fill(flat, Number(id), 0.5)
        ;(s.sim as unknown as { orders: Map<number, unknown> }).orders.delete(s.entry.id)
        await s.forget(s.entry.id)
        await expect(s.close()).rejects.toThrow(/how much of bracket #(\d+) has filled, for its exits to close, is not known.*Cancel bracket #\1 first/)
        const one = { entry: { orderId: id }, exit: { orderId: String(s.stop.id) } }
        const cancels = target === 'the bracket' ? [{ complexOrderId: s.group }] : target.startsWith('its exit') ? [one.exit, one.entry] : [one.entry, one.exit]
        for (const what of cancels) {
          const i = await s.cancel(what)
          if (what !== one.entry) expect(i.summary.join()).toContain(`What the entry #${s.entry.id} filled before the price change couldn't be read`)
          expect((await s.submit(i)).outcome).toBe('accepted')
          for (const x of 'orderId' in what ? [what.orderId] : [id, s.stop.id]) await s.ended(x)
        }
        await s.fill(flat, Number((await s.submit(await s.close())).broker!.orderId))
        expect(await s.held(flat, s.symbol)).toBe(0)
      }, 30_000)

    for (const [first, second] of [
      ['take-profit', 'stop'],
      ['stop', 'take-profit']
    ] as const)
      it(`${side}: the ${first} fills in part while it is cancelled and the entry still works: a close leaves what the ${second} can close`, async () => {
        const s = await start()
        const submitted = async (o: OrderRequest, closes?: true) => Number((await s.submit(await s.client.preview({ accountNumber: flat, order: o, ...(closes && { closes }) }))).broker!.orderId)
        await s.submit(await s.client.preview({ accountNumber: flat, bracket: { entry: order(enter, 2), takeProfit: 12000 - stopLoss, stopLoss, exitTif: 'GTC' } }))
        const [entry, tp, sl] = s.sim.allOrders().filter((o) => o['account-number'] === flat)
        const [filling, sibling] = first === 'stop' ? [sl, tp] : [tp, sl]
        const history = [0]
        const now = async () => history.push((await s.held(flat, entry.legs[0].symbol)) * sign + 0)
        const fill = async (id: number, fraction?: number) => (await s.fill(flat, id, fraction), await now())
        await fill(entry.id, 0.5)
        await fill(await submitted(market(enter, 1)))
        s.sim.faults.push({ on: 'cancel', kind: 'fill-first' })
        await s.submit(await s.client.prepareCancel({ accountNumber: flat, orderId: String(filling.id), clientRequestId: crypto.randomUUID() }))
        while (filling.status !== 'Cancelled') await new Promise((r) => setTimeout(r, 20))
        await s.broker.store(flat).resync()
        await now()
        expect(history).toEqual([0, 1, 2, 1])
        expect([entry, sibling].map((o) => [o.status, o.legs[0]['remaining-quantity']])).toEqual([['Live', '1'], ['Contingent', '2']])
        const refused = await submitted(market(exit, 1), true).catch((e: Error) => e)
        if (!(refused instanceof Error)) await fill(refused)
        await fill(entry.id)
        await fill(sibling.id)
        expect(history.every((n) => n >= 0), history.join(' → ')).toBe(true)
        expect(history.at(-1)).toBe(0)
        expect(String(refused)).toMatch(/the exits of bracket #(\d+) will close 1, so this could open a (short|long)\. Cancel bracket #\1 first/)
      }, 30_000)

    for (const [instrument, name] of Object.entries(names))
      it(`${instrument}, ${side}: whatever happens to a bracket, a close never takes the position past flat, and a cancel always goes through`, async () => {
        const [opening, closing] = actions(name, enter, exit)
        const s = await start()
        quick()
        const orders = (s.sim as unknown as { orders: Map<number, any> }).orders
        const store = s.broker.store(flat)
        let seed = side === 'long' ? 55 : 5777
        const pick = (n: number) => (seed = (seed * 48271) % 2147483647) % n
        const seen = { closed: 0, refused: 0, gone: 0, cancelled: 0, partial: 0, lost: 0 }
        const lost = new Set<number>()
        loses(s.sim, lost)
        for (let round = 0; round < 10; round++) {
          const log: string[] = []
          const target = 2 + pick(3)
          const two = pick(2) === 0
          const placed = await s.submit(await s.client.preview({ accountNumber: flat, bracket: { entry: order(opening, target, name), stopLoss, takeProfit: two ? 12000 - stopLoss : undefined, exitTif: 'GTC' } }))
          const complexOrderId = placed.broker!.complexOrderId!
          const group = () => [...orders.values()].filter((o) => String(o['complex-order-id']) === complexOrderId)
          const open = () => group().filter((o) => !isTerminal(o.status))
          const entry = () => open().find((o) => o['complex-order-tag'].endsWith('trigger-order'))
          const exits = () => open().filter((o) => o !== entry())
          const symbol = group()[0].legs[0].symbol as string
          const closes: number[] = []
          const check = async () => {
            const now = await s.held(flat, symbol)
            log.push(`held ${now}`)
            expect(now * sign, `round ${round}: ${log.join(', ')}`).toBeGreaterThanOrEqual(0)
            return now * sign
          }
          const fill = async (id: number, fraction = 1) => {
            await s.fill(flat, id, fraction)
            log.push(`#${id} fills`)
            await check()
          }
          const cancel = async (what: { orderId: string } | { complexOrderId: string }) => {
            const ids = 'orderId' in what ? [Number(what.orderId)] : open().map((o) => o.id)
            log.push(`cancel ${JSON.stringify(what)}`)
            const r = await s.submit(await s.client.prepareCancel({ accountNumber: flat, ...what, clientRequestId: crypto.randomUUID() }))
            expect(r.outcome, `round ${round}: ${log.join(', ')}: ${r.error}`).toBe('accepted')
            while (ids.some((id) => !isTerminal(orders.get(id)?.status ?? 'Cancelled'))) await new Promise((x) => setTimeout(x, 20))
            await store.resync()
            seen.cancelled++
            await check()
          }
          const close = async () => {
            const n = 1 + pick(2)
            // for a while tastytrade's lists have the exits, and nothing else of it does
            if (pick(2)) for (const o of exits()) lost.add(o.id)
            if (lost.size) seen.lost++
            const i = await s.client.preview({ accountNumber: flat, order: market(closing, n, name), closes: true }).catch((e: Error) => e)
            const r = i instanceof Error ? undefined : await s.submit(i)
            if (lost.size) log.push(`#${[...lost]} not found`)
            lost.clear()
            log.push(`close ${n}: ${r?.outcome ?? (i as Error).message}`)
            if (r?.outcome !== 'accepted') return void seen.refused++
            seen.closed++
            closes.push(Number(r.broker!.orderId))
          }
          const more = async () => fill(Number((await s.submit(await s.client.preview({ accountNumber: flat, order: market(opening, 1, name) }))).broker!.orderId))
          const left = (o: any) => (o ? Number(o.legs[0]['remaining-quantity']) : 0)
          // an exit fills in part during its own cancel, while the entry still works
          const partial = async () => {
            if (!entry() || !exits().length) return
            const o = exits()[pick(exits().length)]
            const sells = Math.floor(left(o) / 2)
            // the exits alone could then close more than the bracket made: that is held from elsewhere
            const beyond = Math.max(0, ...exits().map((x) => (x === o ? 0 : left(x) - left(entry()))))
            while ((await check()) - closes.reduce((a, id) => a + left(orders.get(id)), 0) < sells + beyond) await more()
            s.sim.faults.push({ on: 'cancel', kind: 'fill-first' })
            await cancel({ orderId: String(o.id) })
            s.sim.faults.length = 0
            seen.partial++
          }
          const steps: (() => Promise<unknown>)[] = [
            async () => entry() && fill(entry().id, 0.5),
            async () => exits().length && cancel({ orderId: String(exits()[pick(exits().length)].id) }),
            async () => {
              const e = entry()
              if (!e || e.legs[0].fills?.length) return
              if (pick(3)) s.sim.faults.push({ on: 'replace', kind: 'fill-first' })
              const i = await s.client.preview({ accountNumber: flat, orderId: String(e.id), changes: { orderType: 'Limit', timeInForce: 'Day', price: 6000 + pick(50), priceEffect: credit(enter) } }).catch((x: Error) => x)
              log.push(`reprice #${e.id}: ${i instanceof Error ? i.message : (await s.submit(i)).outcome}`)
              s.sim.faults.length = 0
              await store.resync()
            },
            async () => {
              const before = group().find((o) => isTerminal(o.status) && group().some((x) => x['replaces-order-id'] === o.id))
              if (!before) return
              log.push(`#${before.id} gone`)
              orders.delete(before.id)
              if (pick(2)) await s.forget(before.id)
              seen.gone++
            },
            // a position of its own, beside the bracket's
            more,
            partial,
            close,
            close,
            async () => closes.length && fill(closes.splice(pick(closes.length), 1)[0])
          ]
          // most rounds the entry fills in part, maybe an exit too, and someone tries to close that; in others it gets a new price
          const first = [steps.slice(2, 4), [steps[0], close], [steps[0], partial, close], [steps[0], partial, close]][pick(4)]
          for (let n = 0; n < 9; n++) {
            if (n < first.length) await first[n]()
            else await steps[pick(steps.length)]()
            if (open().length) await s.client.prepareCancel({ accountNumber: flat, complexOrderId, clientRequestId: crypto.randomUUID() })
          }
          // then what still works fills, or the owner gives up on it
          const rest = [...closes.map((id) => () => fill(id)), async () => entry() && fill(entry().id)]
          while (rest.length) await rest.splice(pick(rest.length), 1)[0]()
          if (pick(5) && exits().some((o) => o.status === 'Live')) await fill(exits()[0].id)
          if (open().length) await cancel({ complexOrderId })
          const rested = await check()
          if (rested) await fill(Number((await s.submit(await s.client.preview({ accountNumber: flat, order: market(closing, rested, name), closes: true }))).broker!.orderId))
          expect(await s.held(flat, symbol)).toBe(0)
        }
        for (const [what, n] of Object.entries(seen)) expect(n, what).toBeGreaterThan(0)
      }, 120_000)
  }

  for (const [instrument, name] of Object.entries(names))
    it(`${instrument}: of a bracket for 2 that bought 1, that 1 can be closed once the bracket is cancelled, and not before`, async () => {
      const s = await start()
      const [buy, sell] = actions(name, 'Buy', 'Sell')
      const placed = await s.submit(await s.client.preview({ accountNumber: flat, bracket: { entry: order(buy, 2, name), takeProfit: 7000, stopLoss: 5000, exitTif: 'GTC' } }))
      const group = s.sim.allOrders().filter((o) => o['account-number'] === flat)
      await s.fill(flat, group[0].id, 0.5)
      const review = () => s.client.preview({ accountNumber: flat, order: market(sell, 1, name), closes: true })
      await expect(review()).rejects.toThrow(/^You hold 1 \S.* and the exits of bracket #(\d+) will close 1, so this could open a short\. Cancel bracket #\1 first/)
      await s.submit(await s.client.prepareCancel({ accountNumber: flat, complexOrderId: placed.broker!.complexOrderId!, clientRequestId: crypto.randomUUID() }))
      while (group.some((o) => o.status !== 'Cancelled')) await new Promise((r) => setTimeout(r, 20))
      await s.broker.store(flat).resync()
      await s.fill(flat, Number((await s.submit(await review())).broker!.orderId))
      expect(await s.held(flat, group[0].legs[0].symbol)).toBe(0)
    }, 30_000)

  it('two spellings of one option are one leg twice', async () => {
    const s = await start()
    const symbol = (await s.broker.positions('5WT00001')).find((p) => p.symbol.startsWith('NVDA') && p.quantity === -2)!.symbol
    const legs = [symbol, symbol.toLowerCase()].map((x) => ({ symbol: x, instrumentType: 'Equity Option' as const, action: 'Buy to Close' as const, quantity: 2 }))
    await expect(s.client.preview({ accountNumber: '5WT00001', order: { orderType: 'Limit', timeInForce: 'Day', price: 1000, priceEffect: 'Debit', legs } })).rejects.toThrow(/Duplicate leg/)
  }, 30_000)

  for (const moved of ['tp', 'sl'] as const)
    it(`a bracket's ${moved === 'tp' ? 'take-profit' : 'stop'} with a new price still cancels the other exit when it fills, and the other way round`, async () => {
      for (const first of ['the changed one', 'the other']) {
        const s = await start()
        const b = await s.bracket('AAPL', 'Buy to Open', 290, 320, 230)
        const r = await s.submit(await s.reprice(b[moved].id, 310))
        const id = Number(r.broker!.orderId)
        const other = moved === 'tp' ? b.sl : b.tp
        const now = () => s.sim.allOrders().find((o) => o.id === id)!
        expect(now()['complex-order-id']).toBe(other['complex-order-id'])
        const group = await s.client.call('account.todayOrders', { accountNumber: flat })
        expect(group.find((o) => o.id === String(id))?.complexOrderId).toBe(String(other['complex-order-id']))
        s.sim.fillNow(first === 'the changed one' ? id : other.id)
        expect((first === 'the changed one' ? other : now()).status).toBe('Cancelled')
        expect(await s.held(flat, 'AAPL')).toBe(0)
        await h!.close()
        h = undefined
      }
    }, 60_000)

  // Order kind × how it goes out × position at review × position at send. Every order is for 2.
  const TABLE = [2, 0, -1, 1, 3]
  const wait = globalThis.setTimeout
  afterEach(() => void (globalThis.setTimeout = wait))
  /** the simulator answers at once: its 15 to 45 ms a request add up over the table */
  const quick = () => (globalThis.setTimeout = ((fn: () => void, ms = 0, ...a: []) => wait(fn, ms >= 15 && ms < 45 ? 0 : ms, ...a)) as typeof setTimeout)
  const kinds = {
    plain: { action: 'Sell', from: 0 },
    closes: { action: 'Sell', from: 2 },
    'take profit': { action: 'Sell', from: 2 },
    stop: { action: 'Sell', from: 2 },
    'bracket entry': { action: 'Buy', from: 0 }
  } as const
  type Kind = keyof typeof kinds
  const isExit = (kind: Kind) => kind === 'take profit' || kind === 'stop'
  for (const kind of Object.keys(kinds) as Kind[])
    for (const [how, changes] of [['placed', 0], ['changed', 1], ['a change changed', 2]] as const) {
      // an exit is placed by its bracket
      if (isExit(kind) && !changes) continue
      it(`${kind}, ${how}: goes out only while it does what its review said`, async () => {
        const s = await start()
        quick()
        const sim = s.sim as unknown as { placeOrder(acct: string, body: unknown): { order: { id: number } }; setStatus(o: unknown, status: string): void }
        const symbol = (await s.client.preview({ accountNumber: flat, order: market('Sell', 1) })).effects![0].symbol
        const held = () => s.held(flat, symbol)
        /** someone else's orders bring the position there */
        const move = async (to: number) => {
          const by = to - (await held())
          if (by) await s.fill(flat, sim.placeOrder(flat, { 'order-type': 'Market', 'time-in-force': 'Day', legs: [{ symbol, 'instrument-type': 'Future', quantity: String(Math.abs(by)), action: by > 0 ? 'Buy' : 'Sell' }] }).order.id)
        }
        const { action, from } = kinds[kind]
        const place = () =>
          kind === 'bracket entry' || isExit(kind)
            ? s.client.preview({ accountNumber: flat, bracket: { entry: order('Buy', 2), takeProfit: 7000, stopLoss: 5000, exitTif: 'GTC' } })
            : s.client.preview({ accountNumber: flat, order: order(action, 2), closes: kind === 'closes' })
        const reprice = (id: number, price: number) =>
          s.client.preview({
            accountNumber: flat,
            orderId: String(id),
            changes: kind === 'stop' ? { orderType: 'Stop', timeInForce: 'GTC', stopTrigger: price } : { orderType: 'Limit', timeInForce: 'GTC', price, priceEffect: action === 'Buy' ? 'Debit' : 'Credit' }
          })
        const idOf = (i: OrderIntent) => Number(i.broker!.orderId)
        const isType = (o: { 'order-type': string }) => o['order-type'].startsWith('Stop') === (kind === 'stop')

        for (const atReview of TABLE)
          for (const atSend of TABLE) {
            for (const o of s.sim.allOrders()) if (['Live', 'Contingent'].includes(o.status)) sim.setStatus(o, 'Cancelled')
            await s.broker.store(flat).resync()
            await move(isExit(kind) ? 0 : from)
            let review = place
            if (changes) {
              let id = idOf(await s.submit(await place()))
              if (isExit(kind)) {
                await s.fill(flat, id)
                id = s.sim.allOrders().find((o) => o['account-number'] === flat && o.status === 'Live' && isType(o))!.id
              }
              for (let n = 1; n < changes; n++) id = idOf(await s.submit(await reprice(id, 5500 + n)))
              await s.broker.store(flat).resync()
              review = () => reprice(id, 5600)
            }
            await move(atReview)
            const at = `${atReview} at review, ${atSend} at send`
            const sent = s.sim.mutations.length
            const i = await review().catch((e: Error) => e)
            const closes = kind !== 'plain' && kind !== 'bracket entry'
            const allowed = closes ? atReview >= 2 : kind === 'plain' || atReview === 0
            if (i instanceof Error) {
              expect(allowed, `${at}: ${i.message}`).toBe(false)
              if (changes) expect(i.message, at).toMatch(/can be cancelled instead/)
              continue
            }
            expect(allowed, `${at}: ${i.summary.join(' / ')}`).toBe(true)
            await move(atSend)
            const r = await s.submit(i)
            const opens = ['opens', 'adds'].includes(i.effects![0].effect)
            expect(opens, at).toBe(kind === 'bracket entry' || atReview <= 0)
            const goes = opens && kind === 'plain' ? atSend <= 0 : atSend === atReview
            expect(r.outcome, `${at}: ${r.error}`).toBe(goes ? 'accepted' : 'refused')
            if (!goes) {
              expect(s.sim.mutations, at).toHaveLength(sent)
              continue
            }
            await s.fill(flat, idOf(r))
            const after = await held()
            expect(after, at).toBe(atSend + (action === 'Buy' ? 2 : -2))
            // what was marked as a close never opens; the summary is what happened
            if (closes) expect(after, at).toBeGreaterThanOrEqual(0)
            const words = opens ? (action === 'Buy' ? /Opens long 2|Exits/ : /Opens short 2|Adds 2 to short/) : after === 0 ? /Closes long 2 / : after > 0 ? /Closes 2 of long 3/ : /Closes long 1 .* and opens short 1/
            expect(i.summary.join('\n'), at).toMatch(words)
            // an entry's exits work only with the position they are for
            const exits = s.sim.allOrders().filter((o) => o['account-number'] === flat && o.status === 'Live')
            expect(exits, at).toHaveLength(kind === 'bracket entry' ? 2 : 0)
          }
      }, 120_000)
    }

  for (const kind of ['a futures close', 'a bracket exit'] as const)
    it(`${kind} cannot be changed once the position is gone`, async () => {
      const s = await start()
      let id: number
      if (kind === 'a bracket exit') id = (await s.bracket('/ES', 'Buy', 6000, 7000, 5000)).tp.id
      else {
        await s.fill(flat, Number((await s.submit(await s.client.preview({ accountNumber: flat, order: market('Buy', 1) }))).broker!.orderId))
        id = Number((await s.submit(await s.client.preview({ accountNumber: flat, order: order('Sell', 1, '/ES', 7000), closes: true }))).broker!.orderId)
      }
      await s.fill(flat, Number((await s.submit(await s.client.preview({ accountNumber: flat, order: market('Sell', 1) }))).broker!.orderId))
      await expect(s.reprice(id, 1)).rejects.toThrow(/You hold 0 \/ES\w+, so this would open a short. Order #\d+ was there to close that position; it can be cancelled instead/)
    }, 30_000)

  it('the entry of a futures bracket cannot be changed over a position, so its exits never work without theirs', async () => {
    const s = await start()
    const placed = await s.submit(await s.client.preview({ accountNumber: flat, bracket: { entry: order('Buy', 1, '/ES', 5000), takeProfit: 7000, stopLoss: 4000, exitTif: 'GTC' } }))
    await s.fill(flat, Number((await s.submit(await s.client.preview({ accountNumber: flat, order: market('Sell', 1) }))).broker!.orderId))
    const reprice = s.client.preview({ accountNumber: flat, orderId: placed.broker!.orderId!, changes: { orderType: 'Limit', timeInForce: 'Day', price: 6900, priceEffect: 'Debit' } })
    await expect(reprice).rejects.toThrow(/must not close a position: the account is short 1 \/ES\w+.*can be cancelled instead/)
  }, 30_000)

  it('a futures sell reviewed as opening a short never sells a long that came since', async () => {
    const s = await start()
    const i = await s.client.preview({ accountNumber: flat, order: market('Sell', 1) })
    await s.fill(flat, Number((await s.submit(await s.client.preview({ accountNumber: flat, order: market('Buy', 1) }))).broker!.orderId))
    const r = await s.submit(i)
    expect(r.error).toMatch(/You now hold 1 \/ES\w+, so this would close from that position instead of opening one/)
    expect(await s.held(flat, i.effects![0].symbol)).toBe(1)
  }, 30_000)
})

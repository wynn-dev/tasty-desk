import { afterEach, beforeEach, expect, it } from 'bun:test'
import type { EnginePrincipal } from '../src/orders/engine'
import { device, fixture, until, type Fixture, type TransmitScript } from './fakeBroker'

// A change waits until the change or cancel of the same order that was sent
// before it is settled. A cancel waits for no change.

let f: Fixture
beforeEach(() => void (f = fixture()))
afterEach(() => f.close())

const [mac, phone] = [device('dev_mac'), device('dev_phone')]
const agent: EnginePrincipal = { ...device('agent'), ref: { kind: 'agent', id: 'agent' }, owns: (r) => r.principal.kind === 'agent' }
const hold = (over: Record<string, unknown> = {}) => String(f.broker.hold('A1', over).id)
const change = (orderId: string, price: number, who = mac) =>
  f.engine.preview(who, { accountNumber: 'A1', operation: 'replace', orderId, changes: { orderType: 'Limit', timeInForce: 'Day', price, priceEffect: 'Debit' } })
const send = (i: { id: string }, who = mac) => f.engine.submit(who, { intentId: i.id, accountNumber: 'A1' })
const cancel = async (orderId: string) => send(await f.engine.prepareCancel(mac, { accountNumber: 'A1', orderId }))
const kinds = () => f.broker.transmits.map((t) => t.kind)
const lost: TransmitScript = () => ({ kind: 'unknown', reason: 'timeout' })
/** tastytrade answers when the test says so. */
function slow() {
  let answer!: () => void
  const asked = new Promise<void>((r) => (answer = r))
  f.broker.script = async (op, b) => (await asked, b.accept(op))
  return answer
}

it('two devices change one order at the same moment: one change goes out', async () => {
  const id = hold()
  const [a, b] = [await change(id, 2), await change(id, 3, phone)]
  const done = await Promise.all([send(a), send(b, phone)])
  expect(kinds()).toEqual(['replace'])
  expect(done.map((i) => i.outcome).sort()).toEqual(['accepted', 'refused'])
})

it('a change does not go out while a cancel of the order is on its way', async () => {
  const id = hold()
  const b = await change(id, 3, phone)
  const answer = slow()
  const sent = cancel(id)
  await until(() => f.broker.transmits.length)
  const refused = await send(b, phone)
  expect(refused).toMatchObject({ outcome: 'refused' })
  expect(refused.error).toMatch(new RegExp(`Order ${id} has an earlier cancel that is still being sent \\(intent .*This change was not sent`))
  answer()
  expect((await sent).outcome).toBe('accepted')
  expect(kinds()).toEqual(['cancel'])
})

it("an agent's change waits for a person's", async () => {
  const id = hold()
  const b = await change(id, 3, agent)
  const answer = slow()
  const sent = send(await change(id, 2))
  await until(() => f.broker.transmits.length)
  expect(await send(b, agent)).toMatchObject({ outcome: 'refused', error: expect.stringContaining('an earlier change that is still being sent') })
  answer()
  await sent
  expect(kinds()).toEqual(['replace'])
})

it('a change whose outcome is unknown holds back the next until it is settled, also when dismissed and after a restart, but no cancel', async () => {
  const id = hold()
  f.broker.script = lost
  const first = await send(await change(id, 2))
  expect(first.outcome).toBe('unknown')
  f.engine.acknowledge(first.id, 'dev_mac', 0)
  f.restart()
  expect(await send(await change(id, 3))).toMatchObject({ outcome: 'refused', error: expect.stringContaining('an earlier change whose outcome is unknown') })
  expect(kinds()).toEqual(['replace'])
  // It shows up after all, rejected: the order is as it was, and can be changed again.
  f.broker.script = null
  f.broker.hold('A1', { 'external-identifier': `td-${first.id}`, status: 'Rejected' })
  await f.engine.recheck(first.id)
  expect(f.engine.view(first.id)!.outcome).toBe('rejected')
  expect((await send(await change(id, 3))).outcome).toBe('accepted')

  const other = hold()
  f.broker.script = lost
  expect((await send(await change(other, 2))).outcome).toBe('unknown')
  f.broker.script = null
  expect((await cancel(other)).outcome).toBe('accepted')
  expect(kinds()).toEqual(['replace', 'replace', 'replace', 'cancel'])
})

it('a cancel of the order it replaced, without an answer, holds back a change of the replacement', async () => {
  const id = hold()
  f.broker.script = lost
  expect((await cancel(id)).outcome).toBe('unknown')
  // Someone else's change took the order's place, and the old order's end is not reported.
  const next = hold({ 'replaces-order-id': id })
  expect(await send(await change(next, 3))).toMatchObject({ outcome: 'refused', error: expect.stringContaining(`Order ${id} has an earlier cancel whose outcome is unknown`) })
  expect(kinds()).toEqual(['cancel'])
})

it('an order of a group waits for a cancel of the whole group, and not for a change of another order in it', async () => {
  const [one, two] = [0, 1].map(() => hold({ 'complex-order-id': 88, 'complex-order-tag': 'OCO::order' }))
  f.broker.script = lost
  expect((await send(await change(two, 2))).outcome).toBe('unknown')
  expect((await send(await change(one, 2))).outcome).toBe('unknown')
  expect(kinds()).toEqual(['replace', 'replace'])
  const [three] = [0, 1].map(() => hold({ 'complex-order-id': 99, 'complex-order-tag': 'OCO::order' }))
  const b = await change(three, 3, phone)
  const all = await f.engine.prepareCancel(mac, { accountNumber: 'A1', complexOrderId: '99' })
  expect((await send(all)).outcome).toBe('unknown')
  expect(await send(b, phone)).toMatchObject({ outcome: 'refused', error: expect.stringContaining('Complex order 99 has an earlier cancel whose outcome is unknown') })
  expect(kinds()).toEqual(['replace', 'replace', 'cancelComplex'])
})

it('an answer that came after the second change read the order counts too', async () => {
  const id = hold()
  const [a, b] = [await change(id, 2), await change(id, 3, phone)]
  // The second has read the order and waits for the live list while the first goes out and is answered.
  const read = f.broker.readLiveOrders.bind(f.broker)
  let go!: () => void
  let asked = false
  const wait = new Promise<void>((r) => (go = r))
  f.broker.readLiveOrders = async (acct) => ((asked = true), await wait, read(acct))
  const second = send(b, phone)
  await until(() => asked)
  f.broker.readLiveOrders = read
  expect((await send(a)).outcome).toBe('accepted')
  go()
  expect((await second).outcome).toBe('refused')
  expect(kinds()).toEqual(['replace'])
})

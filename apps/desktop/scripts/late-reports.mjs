// A simulator server whose broker reports late, for the tests of both apps
// (e2e/replacedOrders.spec.ts and the phone's tests/replaced.one.test.ts). Run
// with bun. Its first line is two pairing links. Nothing fills by itself: each
// line on stdin is something that happens at the broker, to the order that works
// (or to the one of that type), and is answered with a line once it did:
//   fill [type]                    it fills
//   part [type]                    four tenths of it fill
//   change <type> <new type> <price>   it is changed on tastytrade's own site
//   refuse [type] [incomplete]     a change is rejected, optionally with its status missing
//   end [type]                     it is cancelled there
//   lose                           the next change sent from an app gets no answer, and never arrives
//   hold                           the report of the next cancelled order is held back
//   release                        and now arrives, as it was
//   miss                           the report that the next new order works is lost
//   blur <type> <status> [new type] [price]   from now on tastytrade lists it so, without its legs
//   forget                         the live list omits the latest order, its own read answers 404, and the original still works
//   book                           nothing: the answer lists every order as the broker has it
import { createInterface } from 'node:readline'
import { formatPairingLink } from '../../../packages/protocol/src/pairing'
import { createPairingCode } from '../../server/src/auth'
import { startServer } from '../../server/tests/helpers'

const ACCOUNT = '5WT00001'
const h = await startServer()
try {
  const { session } = h.server
  await new Promise((r) => session.on({ status() {}, account() {}, resynced: (a) => a === ACCOUNT && r() }))
  const { sim } = session
  sim.matching = false
  const push = sim.push.bind(sim)
  const held = []
  const next = new Set()
  sim.push = (kind, data) => {
    if (kind === 'Order' && data.status === 'Cancelled' && next.delete('hold')) held.push(structuredClone(data))
    else if (kind !== 'Order' || data.status !== 'Live' || !data['replaces-order-id'] || !next.delete('miss')) push(kind, data)
  }
  const link = () => formatPairingLink({ url: h.url, code: createPairingCode(h.store, { ttlMs: 600_000, permissions: ['read', 'preview', 'trade', 'modify'] }) })
  const works = (type) => sim.allOrders().find((o) => o.status === 'Live' && (!type || o['order-type'] === type))
  const happens = {
    fill: (type) => sim.fillNow(works(type).id, 1),
    part: (type) => sim.fillNow(works(type).id, 0.4),
    change: (type, to, price) => {
      const o = works(type)
      const body = { 'order-type': to, 'time-in-force': o['time-in-force'], ...(to === 'Stop' ? { 'stop-trigger': price } : { price, 'price-effect': o.legs[0].action.startsWith('Buy') ? 'Debit' : 'Credit' }) }
      return sim.request('PUT', `/accounts/${ACCOUNT}/orders/${o.id}`, { body })
    },
    refuse: (type, incomplete) => {
      const o = works(type)
      const id = sim.number('order', 1000)
      const refused = { ...o, id, 'external-identifier': undefined, status: 'Rejected', 'reject-reason': 'Exchange closed', 'replaces-order-id': o.id, 'updated-at': Date.now() + 1 }
      if (incomplete) {
        delete refused.status
        delete refused['reject-reason']
        refused.cancellable = refused.editable = false
        refused.legs = o.legs.map((l) => ({ ...l, 'remaining-quantity': '0' }))
      }
      sim.orders.set(id, refused)
      push('Order', refused)
    },
    end: (type) => sim.setStatus(works(type), 'Cancelled'),
    lose: () => sim.faults.unshift({ on: 'replace', kind: 'fail-before' }),
    hold: () => next.add('hold'),
    miss: () => next.add('miss'),
    release: () => held.splice(0).forEach((data) => push('Order', data)),
    blur: (type, status, to = type, price) => {
      const o = works(type)
      const said = { ...o, status, 'order-type': to, ...(price && { price, 'price-effect': 'Credit' }), legs: [], 'updated-at': Date.now() + 1 }
      sim.orders.set(o.id, said)
      push('Order', said)
    },
    forget: async () => {
      const o = works()
      sim.orders.delete(o.id)
      const original = sim.orders.get(o['replaces-order-id'])
      if (original) sim.setStatus(original, 'Live')
      await session.brokerage.store(ACCOUNT).resync()
    },
    book: () => {}
  }
  console.log(JSON.stringify([link(), link()]))
  for await (const line of createInterface({ input: process.stdin })) {
    const [what, ...args] = line.trim().split(' ')
    await happens[what](...args)
    console.log(JSON.stringify(sim.allOrders().map((o) => `${o.id} ${o['order-type']} ${o.status}`)))
  }
} finally {
  await h.close()
}

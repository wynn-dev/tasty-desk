// A simulator server for the desktop's orderResults.spec.ts, where nothing fills
// by itself: a cancel fills five of its ten first, and each line on stdin is a
// later report: `more` of one more fill of that order, `part` of a third of the one that works, `fillAll` of all that do, `fill` or `reject` of the
// one that still works (`reject Stop`: the one of that type), `short` a report of
// it without its price, `elsewhere` that one (`elsewhere Stop`) or all orders
// (`elsewhere all`) were cancelled on tastytrade's own site, `moveStop` or
// `moveEntry` that the working one was changed there, `retype Stop` or `retype
// Market` that it was changed to that type there, `refuse` that a change made there
// was rejected (`refuse gone`: and the order it was for ended too), `nextDay` that more than 24
// hours went by, `trade MSFT 5000` that MSFT traded at that price, `plain` that no cancel fills anything first any more,
// `lose` that the next order (`lose cancel`, `lose replace`: the next cancel or change) gets no answer and
// only `arrive` has it reach the broker.
import { formatPairingLink } from '../../../packages/protocol/src/pairing'
import { createPairingCode } from '../src/auth'
import { startServer } from './helpers'

const h = await startServer()
try {
  const { session } = h.server
  await new Promise<void>((r) => session.on({ status() {}, account() {}, resynced: (a: string) => a === '5WT00001' && r() } as never))
  const sim = session.sim!
  sim.matching = false
  sim.faults.push({ on: 'cancel', kind: 'fill-first' })
  const link = () => formatPairingLink({ url: h.url, code: createPairingCode(h.store, { ttlMs: 600_000, permissions: ['read', 'preview', 'trade', 'modify'] }) })
  console.log(JSON.stringify({ link: link(), again: link() }))
  for await (const chunk of Bun.stdin.stream()) {
    const [command, type, price] = new TextDecoder().decode(chunk).trim().split(' ')
    if (command === 'lose' || command === 'arrive') {
      if (command === 'lose') sim.faults.unshift({ on: type === 'cancel' || type === 'replace' ? type : 'submit', kind: 'fail-before' })
      else {
        const { method, path, body } = sim.mutations.at(-1)!
        await sim.request(method, path, { body })
      }
      console.log(JSON.stringify(command))
      continue
    }
    if (command === 'nextDay') {
      const now = Date.now
      Date.now = () => now() + 25 * 3600_000
      console.log(JSON.stringify(command))
      continue
    }
    if (command === 'trade') {
      sim.server!.pushTrade({ eventSymbol: type!, price: Number(price), time: Date.now() })
      console.log(JSON.stringify(command))
      continue
    }
    if (command === 'fillAll') {
      for (const o of sim.allOrders()) if (o.status === 'Live') sim.fillNow(o.id)
      console.log(JSON.stringify(command))
      continue
    }
    if (command === 'moveStop' || command === 'moveEntry') {
      const [type, changes] = command === 'moveStop' ? ['Stop', { 'time-in-force': 'GTC', 'stop-trigger': '295' }] : ['Limit', { 'time-in-force': 'Day', price: '550', 'price-effect': 'Debit' }]
      const order = sim.allOrders().find((o) => o.status === 'Live' && o['order-type'] === type)!
      await sim.request('PUT', `/accounts/5WT00001/orders/${order.id}`, { body: { 'order-type': type, ...changes } })
      console.log(JSON.stringify(command))
      continue
    }
    if (command === 'retype' || command === 'refuse') {
      const order = sim.allOrders().find((o) => o.status === 'Live')!
      if (command === 'retype') await sim.request('PUT', `/accounts/5WT00001/orders/${order.id}`, { body: { 'order-type': type, 'time-in-force': 'Day', ...(type === 'Stop' && { 'stop-trigger': '295' }) } })
      else {
        const id = (sim as any).number('order', 1000)
        const refused = { ...order, id, status: 'Rejected', 'reject-reason': 'Exchange closed', 'replaces-order-id': order.id, 'updated-at': Date.now() + 1 }
        ;(sim as any).orders.set(id, refused)
        if (type === 'gone') (sim as any).setStatus(order, 'Cancelled')
        ;(sim as any).push('Order', refused)
      }
      console.log(JSON.stringify(command))
      continue
    }
    if (command === 'plain' || type === 'all') {
      if (command === 'plain') sim.faults.length = 0
      else for (const o of sim.allOrders()) (sim as any).setStatus(o, 'Cancelled')
      console.log(JSON.stringify(command))
      continue
    }
    const order = sim.allOrders().find((o) => o.status === (command === 'more' ? 'Cancelled' : 'Live') && (!type || o['order-type'] === type))!
    if (command === 'short') {
      ;(sim as any).push('Order', { ...order, price: undefined, 'updated-at': Date.now() + 1 })
      console.log(JSON.stringify(command))
      continue
    }
    if (command === 'elsewhere') (sim as any).setStatus(order, 'Cancelled')
    else if (command === 'reject') {
      ;(order as any)['reject-reason'] = 'Exchange closed'
      ;(sim as any).setStatus(order, 'Rejected')
    } else sim.fillNow(order.id, command === 'more' ? 0.2 : command === 'part' ? 0.3 : 1)
    console.log(JSON.stringify(command === 'more' ? order.legs[0]!['remaining-quantity'] : order.status))
  }
} finally {
  await h.close()
}

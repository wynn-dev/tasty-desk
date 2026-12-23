// A simulator server for the desktop's orderResults.spec.ts, where nothing fills
// by itself: a cancel fills five of its ten first, and each line on stdin is a
// later report: `more` of one more fill of that order, `fill` or `reject` of the
// one that still works.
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
    const command = new TextDecoder().decode(chunk).trim()
    const order = sim.allOrders().find((o) => o.status === (command === 'more' ? 'Cancelled' : 'Live'))!
    if (command === 'reject') {
      ;(order as any)['reject-reason'] = 'Exchange closed'
      ;(sim as any).setStatus(order, 'Rejected')
    } else sim.fillNow(order.id, command === 'more' ? 0.2 : 1)
    console.log(JSON.stringify(command === 'more' ? order.legs[0]!['remaining-quantity'] : order.status))
  }
} finally {
  await h.close()
}

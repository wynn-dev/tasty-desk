// A simulator server for the desktop's orderResults.spec.ts: a cancel fills five
// of its ten first, and each line on stdin is a later report of one more fill.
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
  for await (const _ of Bun.stdin.stream()) {
    const order = sim.allOrders().find((o) => o.status === 'Cancelled')!
    sim.fillNow(order.id, 0.2)
    console.log(JSON.stringify(order.legs[0]!['remaining-quantity']))
  }
} finally {
  await h.close()
}

import { connect, createServer, type Socket } from 'node:net'
import type { SimServer } from '../scripts/sim-server.mjs'

/**
 * A TCP proxy in front of the simulator server that can lose traffic, so an
 * order request reaches the server (or not) and its answer never comes back, or late.
 */
export async function dropProxy(server: SimServer) {
  const target = new URL(server.url)
  const live = new Set<Socket>()
  let mode: 'pass' | 'lose-answers' | 'lose-requests' = 'pass'
  let refuse = false
  let late = 0
  const proxy = createServer((inn) => {
    if (refuse) return void inn.destroy()
    const out = connect(Number(target.port), target.hostname)
    for (const s of [inn, out]) {
      live.add(s)
      s.on('error', () => {})
      s.on('close', () => (live.delete(s), inn.destroy(), out.destroy()))
    }
    // The server only answers to its own host name: the upgrade request (the first chunk) must name it.
    inn.once('data', (first) => {
      out.write(Buffer.from(first.toString('latin1').replace(/^host: .*$/im, `Host: ${target.host}`), 'latin1'))
      inn.on('data', (d) => mode !== 'lose-requests' && out.write(d))
    })
    out.on('data', (d) => {
      if (mode !== 'pass') return
      if (late) setTimeout(() => inn.write(d), late)
      else inn.write(d)
    })
  })
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`
  return {
    /** the environment that pairs the app through this proxy */
    env: () => {
      const link = new URL(server.pair('all').link)
      link.searchParams.set('url', url)
      return { TASTY_DESK_PAIR: link.toString() }
    },
    lose: (what: 'answers' | 'requests') => void (mode = `lose-${what}`),
    /** from now on every answer takes this long */
    slow: (ms: number) => void (late = ms),
    /** cut every connection and refuse new ones */
    cut() {
      refuse = true
      for (const s of live) s.destroy()
    },
    restore() {
      mode = 'pass'
      refuse = false
    },
    async stop() {
      for (const s of live) s.destroy()
      await new Promise((r) => proxy.close(r))
    }
  }
}

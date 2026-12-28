import type { AddressInfo } from 'node:net'
import type { ServerUpdate } from '@tasty-desk/protocol'
import { WebSocket, WebSocketServer } from 'ws'
import type { SimServer } from '../scripts/sim-server.mjs'

/**
 * Stands in front of the simulator server and speaks for its updates: the test
 * says what its state is, and when it goes for a restart and comes back.
 */
export async function updateProxy(server: SimServer, version: string, first: Partial<ServerUpdate> | null) {
  const asked: string[] = []
  let runs = version
  let state = first && ({ version, state: 'current', requested: false, canUpdate: true, automatic: true, ...first } as ServerUpdate)
  let away = false
  /** what the server says to a press */
  let held: { method: string; calls: { go: () => void; refuse: (why: string) => void }[] } | undefined
  let onPress: () => void = () => {}
  /** what a look at the releases finds, or why there is no answer */
  let onCheck: () => void | string = () => {}
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', verifyClient: () => !away })
  await new Promise((r) => wss.on('listening', r))
  const say = () => wss.clients.forEach((c) => c.send(JSON.stringify({ t: 'evt', name: 'serverUpdate', data: state })))
  wss.on('connection', (app, req) => {
    const up = new WebSocket(server.url.replace('http', 'ws') + req.url)
    const queue: string[] = []
    up.on('open', () => queue.splice(0).forEach((m) => up.send(m)))
    up.on('message', (d, binary) => {
      if (binary) return void app.send(d, { binary })
      const m = JSON.parse(String(d))
      if (m.t === 'hello') m.server.version = runs
      if (m.t === 'ready') m.features = [...m.features.filter((f: string) => f !== 'server.update'), ...(state ? ['server.update'] : [])]
      app.send(JSON.stringify(m))
    })
    app.on('message', (d) => {
      const text = String(d)
      const m = JSON.parse(text)
      if (held && m.method === held.method)
        return void held.calls.push({
          go: () => up.send(text),
          refuse: (message) => app.send(JSON.stringify({ t: 'res', id: m.id, ok: false, error: { code: 'internal', message } }))
        })
      if (!/^server\.(updateStatus|checkUpdate|update)$/.test(m.method)) return void (up.readyState === WebSocket.OPEN ? up.send(text) : queue.push(text))
      asked.push(m.method)
      if (m.method === 'server.update') onPress()
      const refused = m.method === 'server.checkUpdate' && onCheck()
      if (refused) return void app.send(JSON.stringify({ t: 'res', id: m.id, ok: false, error: { code: 'internal', message: refused } }))
      app.send(JSON.stringify({ t: 'res', id: m.id, ok: true, result: state }))
    })
    for (const s of [app, up]) {
      s.on('error', () => {})
      s.on('close', () => (app.terminate(), up.terminate()))
    }
  })
  const url = `http://127.0.0.1:${(wss.address() as AddressInfo).port}`
  return {
    asked,
    env: (permissions = 'all') => {
      const link = new URL(server.pair(permissions).link)
      link.searchParams.set('url', url)
      return { TASTY_DESK_PAIR: link.toString() }
    },
    onPress: (what: () => void) => void (onPress = what),
    onCheck: (what: () => void | string) => void (onCheck = what),
    /** A slow connection: calls of `method` wait here until the test lets one through or refuses it. */
    hold(method: string) {
      const calls: NonNullable<typeof held>['calls'] = []
      held = { method, calls }
      return calls
    },
    set(patch: Partial<ServerUpdate>) {
      state = { ...state!, ...patch }
      say()
    },
    /** the restart: no connection until `back` */
    go() {
      away = true
      wss.clients.forEach((c) => c.close(4001, 'The server is restarting'))
    },
    back(now: string, patch: Partial<ServerUpdate>) {
      runs = now
      state = { ...state!, reason: undefined, requested: false, latest: undefined, version: now, ...patch }
      away = false
    },
    stop: () => new Promise((r) => (wss.clients.forEach((c) => c.terminate()), wss.close(r)))
  }
}

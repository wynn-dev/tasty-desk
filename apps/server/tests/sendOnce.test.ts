import { afterEach, describe, expect, it } from 'bun:test'
import { createServer, type Server, type Socket } from 'node:net'
import { HttpTransport } from '@tasty-desk/core'

// Bun's fetch repeats a PUT or DELETE by itself when the pooled keep-alive
// socket it went out on closes before an answer. The broker then handles the
// first request and answers the repeat with a 422, and a change or cancel that
// happened is recorded as rejected. Only the wire shows this, so the broker
// here is a raw socket server, and it must run under Bun (not vitest/Node).

let server: Server | undefined
afterEach(() => server?.close())

/** Answers reads; reads the first mutation whole and closes the socket; answers 422 to any repeat. */
async function broker() {
  const requests: { method: string; path: string; socket: number }[] = []
  let sockets = 0
  const isMutation = (r: { method: string; path: string }) => r.method !== 'GET' && r.path !== '/oauth/token'
  const reply = (s: Socket, status: string, body: string) =>
    s.write(`HTTP/1.1 ${status}\r\nConnection: keep-alive\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`)
  server = createServer((s) => {
    const socket = ++sockets
    let buf = ''
    s.on('error', () => {})
    s.on('data', (d) => {
      buf += d.toString('latin1')
      const head = buf.indexOf('\r\n\r\n')
      if (head < 0 || buf.length < head + 4 + Number(/content-length: (\d+)/i.exec(buf)?.[1] ?? 0)) return
      const [method, path] = buf.split(' ')
      buf = ''
      const r = { method, path, socket }
      requests.push(r)
      if (path === '/oauth/token') reply(s, '200 OK', '{"access_token":"sim","expires_in":900}')
      else if (!isMutation(r)) reply(s, '200 OK', '{"data":{}}')
      else if (requests.filter(isMutation).length === 1) s.end()
      else reply(s, '422 Unprocessable Entity', '{"error":{"code":"order_not_editable","message":"already changed"}}')
    })
  })
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
  const { port } = server.address() as { port: number }
  const t = new HttpTransport('sandbox', { clientSecret: 'sim', refreshToken: 'sim' }, () => {}, { base: `http://127.0.0.1:${port}` })
  return { t, requests, mutations: () => requests.filter(isMutation) }
}

describe('a mutation is on the wire at most once', () => {
  for (const [method, path, body] of [
    ['POST', '/accounts/SIM/orders', { price: '12.20' }],
    ['PUT', '/accounts/SIM/orders/42', { price: '12.20' }],
    ['DELETE', '/accounts/SIM/orders/42', undefined]
  ] as const) {
    it(`${method}: a pooled socket that closes without an answer is an unknown outcome, not a repeat`, async () => {
      const { t, requests, mutations } = await broker()
      await t.prepareMutation()
      await t.request('GET', '/warm')
      await t.request('GET', '/warm')
      // Reads share one connection, so there is a pooled socket to go wrong.
      expect(requests.map((r) => r.socket)).toEqual([1, 1, 1])

      const err = await t.request(method, path, { body, prepared: true }).catch((e) => e)
      expect(mutations().map((r) => r.method)).toEqual([method])
      expect(err).toMatchObject({ status: 0, code: 'network', uncertain: true })
    })
  }
})

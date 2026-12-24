import { afterEach, expect, it } from 'bun:test'
import { createServer, type Server } from 'node:net'
import { HttpTransport } from '@tasty-desk/core'

// After a Wi-Fi or VPN switch the pooled connections to tastytrade say nothing
// more, without being closed, while new ones work. Only real sockets under Bun
// (not vitest/Node) show which connection a request goes out on.

let server: Server | undefined
afterEach(() => server?.close())

async function broker() {
  const requests: { method: string; path: string; socket: number }[] = []
  const state = { sockets: 0, silent: 0, answerMs: 20 }
  server = createServer((s) => {
    const socket = ++state.sockets
    s.on('error', () => {})
    s.on('data', (d) => {
      const [method, path] = d.toString('latin1').split(' ')
      requests.push({ method, path, socket })
      if (socket <= state.silent) return
      const body = path === '/oauth/token' ? '{"access_token":"sim","expires_in":900}' : '{"data":{}}'
      setTimeout(() => s.write(`HTTP/1.1 200 OK\r\nConnection: keep-alive\r\nContent-Length: ${body.length}\r\n\r\n${body}`), state.answerMs)
    })
  })
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
  const { port } = server.address() as { port: number }
  const t = new HttpTransport('sandbox', { clientSecret: 'sim', refreshToken: 'sim' }, () => {}, { base: `http://127.0.0.1:${port}` })
  await t.prepareMutation()
  // Several at once, so that several connections are pooled.
  await Promise.all(Array.from({ length: 6 }, (_, i) => t.request('GET', `/warm${i}`)))
  requests.length = 0
  return { t, requests, state }
}

it('reads and a cancel work within seconds after every open connection goes silent', async () => {
  const { t, requests, state } = await broker()
  state.silent = state.sockets
  const t0 = Date.now()
  // As a cancel does: read the order, make sure of the token, read again, send.
  await t.request('GET', '/accounts/A/orders/1')
  await t.prepareMutation()
  await t.request('GET', '/accounts/A/orders/1')
  await t.request('GET', '/accounts/A/orders/live')
  await t.request('DELETE', '/accounts/A/orders/1', { prepared: true })
  expect(Date.now() - t0).toBeLessThan(5000)
  expect(requests.filter((r) => r.method === 'DELETE')).toHaveLength(1)
})

it('a token refresh does not wait on a silent connection', async () => {
  const { t, state } = await broker()
  state.silent = state.sockets
  const t0 = Date.now()
  await t.accessToken(true)
  expect(Date.now() - t0).toBeLessThan(2000)
})

it('a mutation without an answer is not asked again', async () => {
  const { t, requests, state } = await broker()
  state.answerMs = 3500
  await t.request('DELETE', '/accounts/A/orders/1', { prepared: true })
  expect(requests.map((r) => r.method)).toEqual(['DELETE'])
})

it('a slow tastytrade answers as soon as it did, for one more request a minute', async () => {
  const { t, requests, state } = await broker()
  state.answerMs = 4000
  const t0 = Date.now()
  await t.request('GET', '/slow')
  expect(Date.now() - t0).toBeLessThan(5000)
  await Promise.all([t.request('GET', '/slow2'), t.request('GET', '/slow3')])
  expect(Date.now() - t0).toBeLessThan(9500)
  expect(requests.map((r) => r.path).sort()).toEqual(['/slow', '/slow', '/slow2', '/slow3'])
})

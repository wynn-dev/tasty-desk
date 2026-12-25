import { afterEach, expect, it } from 'bun:test'
import { createServer, type Server } from 'node:net'
import { HttpTransport, USER_AGENT } from '@tasty-desk/core'

// After a Wi-Fi or VPN switch the pooled connections to tastytrade say nothing
// more, without being closed, while new ones work. Only real sockets under Bun
// (not vitest/Node) show which connection a request goes out on.

let server: Server | undefined
afterEach(() => server?.close())

async function broker() {
  const requests: { method: string; path: string; socket: number; auth?: string }[] = []
  const state = { sockets: 0, silent: 0, cutOff: 0, answerMs: 20, limit: Infinity, retryAfter: '', outageUntil: 0, fault: '', tokens: 0 }
  server = createServer((s) => {
    const socket = ++state.sockets
    s.on('error', () => {})
    s.on('data', (d) => {
      const text = d.toString('latin1')
      // Another program on this computer can knock on this port, looking for a server of its own: that request must not use up the one fault.
      if (!text.includes(`\r\nUser-Agent: ${USER_AGENT}\r\n`)) return
      const [method, path] = text.split(' ')
      requests.push({ method, path, socket, auth: /^authorization: (.*)\r$/im.exec(text)?.[1] })
      if (socket <= state.silent) return
      const body = path === '/oauth/token' ? `{"access_token":"sim${++state.tokens}","expires_in":900}` : '{"data":{}}'
      const answer = (status: string, text = body) => s.write(`HTTP/1.1 ${status}\r\n${state.retryAfter}Connection: keep-alive\r\nContent-Length: ${body.length}\r\n\r\n${text}`)
      const { fault } = state
      if (fault && method === 'GET') {
        state.fault = ''
        return void (fault === 'reset' ? s.resetAndDestroy() : answer(fault))
      }
      if (requests.length > state.limit) return void answer('429 Too Many Requests')
      if (Date.now() < state.outageUntil) return void setTimeout(() => answer('504 Gateway Timeout'), 5000)
      if (socket <= state.cutOff) return void answer('200 OK', body.slice(0, 1))
      setTimeout(() => answer('200 OK'), state.answerMs)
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

it('a connection that goes silent in the middle of an answer does not hold up a read', async () => {
  const { t, state } = await broker()
  state.cutOff = state.sockets
  const t0 = Date.now()
  await t.request('GET', '/accounts/A/orders/1')
  expect(Date.now() - t0).toBeLessThan(5000)
})

it('a slow answer still counts when asking again is refused with "too many requests"', async () => {
  const { t, requests, state } = await broker()
  state.answerMs = 4000
  state.limit = 3
  const t0 = Date.now()
  // As loading an account does, with the last requests tastytrade allows.
  await Promise.all(['balances', 'positions', 'orders/live'].map((x) => t.request('GET', `/accounts/A/${x}`)))
  expect(Date.now() - t0).toBeLessThan(5000)
  // Three each at most on top of the three, however long it goes on.
  expect(requests.length).toBeLessThanOrEqual(12)
})

for (const fault of ['429 Too Many Requests', '503 Service Unavailable', '401 Unauthorized', 'reset'])
  it(`a cancel goes through within seconds when every open connection is silent and the first new one gets: ${fault}`, async () => {
    const { t, requests, state } = await broker()
    state.silent = state.sockets
    state.fault = fault
    const t0 = Date.now()
    await t.request('GET', '/accounts/A/orders/1')
    await t.prepareMutation()
    await t.request('GET', '/accounts/A/orders/1')
    await t.request('DELETE', '/accounts/A/orders/1', { prepared: true })
    expect(Date.now() - t0).toBeLessThan(5000)
    // The silent one, the refused one, its repeat and the second read.
    expect(requests.filter((r) => r.method === 'GET')).toHaveLength(4)
    expect(requests.filter((r) => r.method === 'DELETE')).toHaveLength(1)
    // Only a refused token is renewed, once, and used from then on.
    const token = fault.startsWith('401') ? 'sim2' : 'sim1'
    expect(state.tokens).toBe(token === 'sim2' ? 2 : 1)
    expect(requests.at(-1)!.auth).toBe(`Bearer ${token}`)
  })

// The silent read times out after 15 seconds, within the 13 seconds' wait.
for (const seconds of [1, 2, 13])
  it(`a cancel goes through right after the pause when every open connection is silent and the first new one gets a 429 with Retry-After ${seconds}`, async () => {
    const { t, requests, state } = await broker()
    state.silent = state.sockets
    state.fault = `429 Too Many Requests\r\nRetry-After: ${seconds}`
    const t0 = Date.now()
    await t.request('GET', '/accounts/A/orders/1')
    await t.prepareMutation()
    await t.request('GET', '/accounts/A/orders/1')
    await t.request('DELETE', '/accounts/A/orders/1', { prepared: true })
    const ms = Date.now() - t0 - 3000 - seconds * 1000
    expect(ms).toBeGreaterThan(-50)
    expect(ms).toBeLessThan(1000)
    expect(requests.map((r) => r.method)).toEqual(['GET', 'GET', 'GET', 'GET', 'DELETE'])
  }, 25_000)

it('a read on a silent connection ends in words, without asking early, when tastytrade asks for a long wait', async () => {
  const { t, requests, state } = await broker()
  state.silent = state.sockets
  state.fault = '429 Too Many Requests\r\nRetry-After: 60'
  // The cancel stops at this first read, so no DELETE goes out.
  await expect(t.request('GET', '/accounts/A/orders/1')).rejects.toMatchObject({ status: 429, message: expect.stringMatching(/^Too many requests: tastytrade asked for a wait, 4\d more seconds$/) })
  expect(requests.map((r) => r.method)).toEqual(['GET', 'GET'])
}, 25_000)

it('the extra read is not repeated while tastytrade asks for a longer wait', async () => {
  const { t, requests, state } = await broker()
  state.answerMs = 4500
  state.limit = 1
  state.retryAfter = 'Retry-After: 60\r\n'
  await t.request('GET', '/slow')
  expect(requests).toHaveLength(2)
})

it('a cancel does not wait for the extra read once the first one failed for a gateway outage', async () => {
  const { t, requests, state } = await broker()
  const t0 = Date.now()
  // Everything asked in the first five seconds gets a 504 after five seconds.
  state.outageUntil = t0 + 5000
  await t.request('GET', '/accounts/A/orders/1')
  await t.prepareMutation()
  await t.request('GET', '/accounts/A/orders/1')
  await t.request('DELETE', '/accounts/A/orders/1', { prepared: true })
  expect(Date.now() - t0).toBeLessThan(6500)
  expect(requests.map((r) => r.method)).toEqual(['GET', 'GET', 'GET', 'GET', 'DELETE'])
}, 15_000)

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

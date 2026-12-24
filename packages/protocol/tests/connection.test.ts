import { afterEach, expect, it, vi } from 'vitest'
import { CLOSE, PROTOCOL_VERSION, TastyDeskClient, type WebSocketLike } from '../src/index'

function connection() {
  vi.useFakeTimers()
  const sockets: WebSocketLike[] = []
  const client = new TastyDeskClient({
    url: 'http://desk.test',
    deviceId: 'dev',
    signer: { publicKey: 'key', sign: async () => new Uint8Array(64) },
    client: { name: 'test', platform: 'test', version: '1' },
    createSocket() {
      const ws: WebSocketLike = {
        binaryType: '', readyState: 1, send: vi.fn(), close: vi.fn(),
        onopen: null, onmessage: null, onclose: null, onerror: null
      }
      sockets.push(ws)
      return ws
    }
  })
  client.connect()
  const ws = sockets[0]
  ws.onopen?.({})
  const hello = async () => {
    ws.onmessage?.({ data: JSON.stringify({
      t: 'hello', protocol: PROTOCOL_VERSION, minProtocol: PROTOCOL_VERSION,
      server: { id: 's', name: 'desk', version: '0.2.1' }, nonce: 'n'
    }) })
    await Promise.resolve()
    expect(ws.send).toHaveBeenCalledOnce()
  }
  return { client, sockets, ws, hello }
}

afterEach(() => { vi.useRealTimers() })

it.each(['before hello', 'after auth'])('reconnects with backoff if the connection goes silent %s', async (when) => {
  const { client, sockets, ws, hello } = connection()
  if (when === 'after auth') await hello()
  vi.advanceTimersByTime(30_000)
  expect(client.state).toBe('offline')
  expect(ws.close).toHaveBeenCalledOnce()
  expect(sockets).toHaveLength(1)
  vi.advanceTimersByTime(750)
  expect(sockets).toHaveLength(2)
  client.close()
})

it('cancels the deadline when the app disconnects', () => {
  const { client, sockets } = connection()
  client.close()
  vi.advanceTimersByTime(60_000)
  expect(client.state).toBe('idle')
  expect(sockets).toHaveLength(1)
  expect(vi.getTimerCount()).toBe(0)
})

it('allows a slow sign-in and clears the deadline on ready', async () => {
  const { client, sockets, ws, hello } = connection()
  vi.advanceTimersByTime(7_000)
  await hello()
  vi.advanceTimersByTime(14_000)
  ws.onmessage?.({ data: JSON.stringify({ t: 'ready', device: { id: 'dev' }, status: {}, heartbeatMs: 15_000 }) })
  vi.advanceTimersByTime(10_000)
  expect(client.state).toBe('ready')
  expect(sockets).toHaveLength(1)
  expect(ws.close).not.toHaveBeenCalled()
  client.close()
})

it.each([
  [CLOSE.timeout, 'Authentication timed out', true],
  [CLOSE.authFailed, 'Authentication timed out', true], // 0.2.1 server
  [CLOSE.authFailed, 'Bad signature', false],
  [CLOSE.revoked, 'Device revoked', false]
] as const)('handles %i %s during sign-in', async (code, reason, retry) => {
  const { client, sockets, ws, hello } = connection()
  await hello()
  ws.onclose?.({ code, reason })
  expect(client.state).toBe(retry ? 'offline' : 'failed')
  expect(sockets).toHaveLength(1)
  vi.advanceTimersByTime(retry ? 750 : 60_000)
  expect(sockets).toHaveLength(retry ? 2 : 1)
  client.close()
})

/** Signed in, over a line that hands each answer over `delay` ms after what was asked, and nothing before `busyUntil`. */
async function signedIn() {
  const c = connection()
  const line = { delay: 50, silent: false, busyUntil: 0 }
  const receive = (ws: WebSocketLike, msg: object) => ws.onmessage?.({ data: JSON.stringify(msg) })
  const ready = (ws: WebSocketLike) => receive(ws, { t: 'ready', device: { id: 'dev' }, status: {}, heartbeatMs: 15_000 })
  const requests: { id: number; method: string; params: any }[] = []
  const pings: number[] = []
  const serve = (ws: WebSocketLike) => {
    ws.send = (data) => {
      const m = JSON.parse(data as string)
      if (m.t === 'req') requests.push(m)
      if (m.t !== 'ping') return
      pings.push(Date.now())
      if (!line.silent) setTimeout(() => receive(ws, { t: 'pong', ts: m.ts }), Math.max(line.delay, line.busyUntil - Date.now()))
    }
  }
  await c.hello()
  serve(c.ws)
  ready(c.ws)
  return { ...c, line, pings, requests, receive, ready, serve }
}

it.each([0, 1, 1500, 2999])('notices a connection that goes silent %i ms after a ping within 12 to 15 s', async (after) => {
  const { client, line, receive, ws } = await signedIn()
  vi.advanceTimersByTime(60_000 + after)
  receive(ws, { t: 'ping', ts: 0 })
  line.silent = true
  vi.advanceTimersByTime(11_999)
  expect(client.state).toBe('ready')
  vi.advanceTimersByTime(3001)
  expect(client.state).toBe('offline')
  expect(ws.close).toHaveBeenCalledOnce()
  client.close()
})

it('keeps a slow connection: 3 s round trips, and 9 s in which one long message holds up all others', async () => {
  const { client, sockets, line } = await signedIn()
  line.delay = 3000
  vi.advanceTimersByTime(300_000)
  for (let i = 0; i < 30; i++) {
    // Starts at any moment between two pings.
    vi.advanceTimersByTime(20_000 + i * 100)
    line.busyUntil = Date.now() + 9000
    vi.advanceTimersByTime(9000)
  }
  expect(client.state).toBe('ready')
  expect(sockets).toHaveLength(1)
  client.close()
})

it('counts any message as life, also when no ping is answered', async () => {
  const { client, line, receive, ws } = await signedIn()
  line.silent = true
  for (let i = 0; i < 20; i++) {
    vi.advanceTimersByTime(11_000)
    receive(ws, { t: 'evt', name: 'status', data: {} })
  }
  expect(client.state).toBe('ready')
  client.close()
})

const underlying = { symbol: 'SPX' } as never

it('waits for an option chain that takes 25 s to arrive, and not once that call has timed out', async () => {
  const { client, line, receive, requests, ws } = await signedIn()
  vi.advanceTimersByTime(10_000)
  const chain = client.call('chain.get', { underlying })
  line.silent = true
  vi.advanceTimersByTime(25_000)
  expect(client.state).toBe('ready')
  receive(ws, { t: 'res', id: requests.at(-1)!.id, ok: true, result: { underlying: 'SPX' } })
  expect(await chain).toEqual({ underlying: 'SPX' })

  const lost = client.call('chain.get', { underlying }).catch((e) => e.code)
  vi.advanceTimersByTime(33_000)
  expect(client.state).toBe('offline')
  expect(await lost).toBe('timeout')
  client.close()
})

it('does not wait longer for a chain asked for when the connection was already silent, or for other calls', async () => {
  const { client, line } = await signedIn()
  vi.advanceTimersByTime(10_000)
  void client.call('intents.list', {}).catch(() => {})
  line.silent = true
  vi.advanceTimersByTime(4000)
  void client.call('chain.get', { underlying }).catch(() => {})
  vi.advanceTimersByTime(11_000)
  expect(client.state).toBe('offline')
  client.close()
})

it.each([true, false])('after sleep asks once more before it gives up (server still there: %s)', async (there) => {
  const { client, line, pings } = await signedIn()
  vi.advanceTimersByTime(30_000)
  // Almost given up on when the device falls asleep.
  line.silent = true
  vi.advanceTimersByTime(12_000)
  expect(client.state).toBe('ready')
  vi.setSystemTime(Date.now() + 8 * 3600_000)
  line.silent = !there
  const before = pings.length
  vi.advanceTimersByTime(3000)
  expect(client.state).toBe('ready')
  expect(pings).toHaveLength(before + 1)
  vi.advanceTimersByTime(11_999)
  expect(client.state).toBe('ready')
  vi.advanceTimersByTime(1)
  expect(client.state).toBe(there ? 'ready' : 'offline')
  client.close()
})

it('an order being sent when the connection goes silent is asked about again by the same id', async () => {
  const { client, line, receive, ready, requests, serve, sockets } = await signedIn()
  vi.advanceTimersByTime(10_000)
  line.silent = true
  const sent = client.submitIntent({ intentId: 'i1', accountNumber: 'A1' })
  vi.advanceTimersByTime(15_000)
  expect(client.state).toBe('offline')
  await vi.advanceTimersByTimeAsync(750)
  line.silent = false
  const again = sockets[1]
  serve(again)
  again.onopen?.({})
  ready(again)
  await vi.advanceTimersByTimeAsync(0)
  const sends = requests.filter((r) => r.method === 'orders.submit')
  expect(sends.map((r) => r.params)).toEqual([{ intentId: 'i1', accountNumber: 'A1' }, { intentId: 'i1', accountNumber: 'A1' }])
  receive(again, { t: 'res', id: sends[1].id, ok: true, result: { id: 'i1', outcome: 'accepted' } })
  expect(await sent).toMatchObject({ outcome: 'accepted' })
  client.close()
})

it('a confirmed order being sent when the connection goes silent has an unknown outcome and is not sent again', async () => {
  const { client, line, requests } = await signedIn()
  vi.advanceTimersByTime(10_000)
  line.silent = true
  const sent = client.submitConfirmed({ id: 'i1', accountNumber: 'A1' } as never, async () => new Uint8Array(64), 'Buy 1').catch((e) => e)
  await vi.advanceTimersByTimeAsync(15_000)
  expect(await sent).toMatchObject({ code: 'connection_lost', message: expect.stringContaining('unknown') })
  await vi.advanceTimersByTimeAsync(5000)
  expect(requests.filter((r) => r.method === 'orders.submit')).toHaveLength(1)
  expect(client.pendingIntents).toEqual(['i1'])
  client.close()
})

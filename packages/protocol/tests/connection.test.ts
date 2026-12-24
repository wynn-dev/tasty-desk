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
  vi.advanceTimersByTime(15_000)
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

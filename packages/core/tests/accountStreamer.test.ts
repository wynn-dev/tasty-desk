import { describe, expect, it } from 'vitest'
import { AccountStreamer } from '../src/stream/accountStreamer'

// Finding #15: an account streamer that is connected-but-dead must notice,
// and a REST resync must follow every (re)subscription, including the first.

class FakeSocket {
  static OPEN = 1
  readyState = 0
  sent: any[] = []
  onopen: ((e: unknown) => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onerror: ((e: unknown) => void) | null = null
  onclose: ((e: unknown) => void) | null = null
  closed = false
  constructor(readonly behavior: 'ack' | 'silent' | 'deaf-heartbeat' | 'wrong-ack' | 'no-id-ack' | 'no-value-ack') {
    setTimeout(() => {
      this.readyState = 1
      this.onopen?.({})
    }, 1)
  }
  send(s: string) {
    const m = JSON.parse(s)
    this.sent.push(m)
    if (this.behavior === 'silent') return
    if (m.action === 'heartbeat' && this.behavior === 'deaf-heartbeat') return
    if (m.action === 'connect' && this.behavior === 'no-id-ack') {
      setTimeout(() => this.onmessage?.({ data: JSON.stringify({ action: 'connect', status: 'ok', value: m.value }) }), 1)
      return
    }
    if (m.action === 'connect' && this.behavior === 'no-value-ack') {
      setTimeout(() => this.onmessage?.({ data: JSON.stringify({ action: 'connect', status: 'ok', 'request-id': m['request-id'] }) }), 1)
      return
    }
    if (m.action === 'connect' && this.behavior === 'wrong-ack') {
      setTimeout(() => this.onmessage?.({ data: JSON.stringify({ action: 'connect', status: 'ok', value: ['OTHER'], 'request-id': m['request-id'] }) }), 1)
      return
    }
    setTimeout(() => this.onmessage?.({ data: JSON.stringify({ action: m.action, status: 'ok', value: m.value, 'request-id': m['request-id'] }) }), 1)
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.readyState = 3
    setTimeout(() => this.onclose?.({}), 1)
  }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

function make(behaviors: FakeSocket['behavior'][], opts: { ackTimeoutMs?: number; heartbeatMs?: number; heartbeatAckMs?: number } = {}) {
  const sockets: FakeSocket[] = []
  const synced: string[][] = []
  const states: string[] = []
  ;(globalThis as any).WebSocket ??= FakeSocket
  const s = new AccountStreamer(
    'ws://fake',
    async () => 'tok',
    () => {},
    (st) => states.push(st),
    (a) => synced.push(a),
    {
      ...opts,
      createSocket: () => {
        const ws = new FakeSocket(behaviors[Math.min(sockets.length, behaviors.length - 1)])
        sockets.push(ws)
        return ws as unknown as WebSocket
      }
    }
  )
  return { s, sockets, synced, states }
}

describe('AccountStreamer', () => {
  it('resyncs after the first acknowledged connect, with Bearer auth', async () => {
    const { s, sockets, synced } = make(['ack'])
    s.start(['B2', 'A1'])
    await wait(30)
    expect(synced).toEqual([['A1', 'B2']])
    expect(sockets[0].sent[0]).toMatchObject({ action: 'connect', value: ['A1', 'B2'], 'auth-token': 'Bearer tok' })
    expect(s.subscribed).toEqual(['A1', 'B2'])
    s.stop()
  })

  it('gives up on a socket that never acknowledges the subscription and reconnects', async () => {
    const { s, sockets, synced } = make(['silent', 'ack'], { ackTimeoutMs: 30 })
    s.start(['A1'])
    await wait(80)
    expect(sockets[0].closed).toBe(true)
    // reconnect backoff is ≥ 250 ms
    await wait(900)
    expect(sockets.length).toBeGreaterThanOrEqual(2)
    expect(synced).toEqual([['A1']])
    s.stop()
  })

  it('refuses an ack for a different account set', async () => {
    const { s, sockets, synced } = make(['wrong-ack'], { ackTimeoutMs: 1000 })
    s.start(['A1'])
    await wait(30)
    expect(sockets[0].closed).toBe(true)
    expect(synced).toEqual([])
    s.stop()
  })

  it('closes a socket whose heartbeats go unanswered', async () => {
    const { s, sockets } = make(['deaf-heartbeat', 'ack'], { heartbeatMs: 20, heartbeatAckMs: 40 })
    s.start(['A1'])
    await wait(200)
    expect(sockets[0].sent.some((m) => m.action === 'heartbeat')).toBe(true)
    expect(sockets[0].closed).toBe(true)
    s.stop()
  })

  it('an ack without the request id or the account list does not count (M6)', async () => {
    for (const b of ['no-id-ack', 'no-value-ack'] as const) {
      const { s, sockets, synced } = make([b], { ackTimeoutMs: 1000 })
      s.start(['A1'])
      await wait(30)
      expect(sockets[0].closed).toBe(true)
      expect(synced).toEqual([])
      expect(s.subscribed).toEqual([])
      s.stop()
    }
  })
})

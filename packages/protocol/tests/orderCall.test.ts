import type { OrderIntent } from '@tasty-desk/core/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ERR, PROTOCOL_VERSION, RpcError, STOPPED, TastyDeskClient, type WebSocketLike } from '../src/index'

// Finding 13: once an order request may have reached the server, nothing that
// happens later (no reconnect, a locked app, a refused retry) proves it was not sent.

type Reply = 'drop' | 'silent' | { error: { code: string; message: string } } | { result: unknown }

/** A server that answers each order request with the next scripted reply. */
function fakeServer(replies: Reply[], opts: { refuseReconnect?: boolean } = {}) {
  const seen: { method: string; params: unknown }[] = []
  const reads: string[] = []
  let stored: OrderIntent | undefined
  let sockets = 0
  let cut = () => {}
  const createSocket = (): WebSocketLike => {
    const n = ++sockets
    const ws: WebSocketLike & { readyState: number } = {
      binaryType: '',
      readyState: 1,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      close: () => {},
      send(raw) {
        const m = JSON.parse(String(raw))
        if (m.t === 'auth') return emit({ t: 'ready', device: { id: 'dev', name: 'd', permissions: [] }, status: {}, heartbeatMs: 60_000 })
        if (m.t !== 'req') return
        if (m.method === 'intents.get' && stored) {
          reads.push(m.params.intentId)
          return emit({ t: 'res', id: m.id, ok: true, result: stored })
        }
        if (!String(m.method).startsWith('orders.')) return
        seen.push({ method: m.method, params: m.params })
        const r = replies.shift() ?? 'drop'
        if (r === 'silent') return
        if (r === 'drop') return drop()
        emit('result' in r ? { t: 'res', id: m.id, ok: true, result: r.result } : { t: 'res', id: m.id, ok: false, error: r.error })
      }
    }
    const emit = (msg: unknown) => setTimeout(() => ws.onmessage?.({ data: JSON.stringify(msg) }), 0)
    const drop = () =>
      setTimeout(() => {
        ws.readyState = 3
        ws.onclose?.({ code: 1006, reason: '' })
      }, 0)
    cut = drop
    setTimeout(() => {
      if (n > 1 && opts.refuseReconnect) return ws.onclose?.({ code: 1006, reason: '' })
      ws.onopen?.({})
      emit({ t: 'hello', protocol: PROTOCOL_VERSION, minProtocol: PROTOCOL_VERSION, nonce: 'n', server: { id: 's', name: 's', version: '1' } })
    }, 0)
    return ws
  }
  return { createSocket, seen, reads, cut: () => cut(), store: (i: OrderIntent) => (stored = i) }
}

let c: TastyDeskClient | undefined
afterEach(() => c?.close())

async function connect(s: ReturnType<typeof fakeServer>, orderRetryMs = 5000) {
  c = new TastyDeskClient({
    url: 'http://desk.test',
    deviceId: 'dev',
    signer: { publicKey: 'k', sign: async () => new Uint8Array(64) } as never,
    client: { name: 't', version: '1', platform: 'test' },
    createSocket: s.createSocket,
    orderRetryMs
  })
  const ready = new Promise<void>((r) => c!.on('ready', () => r()))
  c.connect()
  await ready
  return c
}

const failure = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error('expected a failure')
    },
    (e) => e as RpcError
  )
const submit = { intentId: 'i1', accountNumber: 'A' }

it('explains an old server refusal without retrying or hiding other errors', async () => {
  const unknown = { code: ERR.unknownMethod, message: 'Unknown method orders.prepareCancel' }
  const denied = { code: ERR.forbidden, message: 'This device cannot cancel orders.' }
  const s = fakeServer([{ error: unknown }, { error: denied }, { error: unknown }])
  const client = await connect(s)
  const cancel = () => client.prepareCancel({ accountNumber: 'A', orderId: '7', clientRequestId: 'r' })
  expect(await failure(cancel())).toMatchObject({
    code: ERR.unknownMethod, message: 'Nothing was sent. Update the server to 0.2.1 to cancel from this app.'
  })
  expect(await failure(cancel())).toMatchObject(denied)
  expect(await failure(client.call('orders.submit', submit))).toMatchObject({
    code: ERR.unknownMethod, message: 'Nothing was sent. Update the server to use this.'
  })
  expect(s.seen).toHaveLength(3)
})

it.each(['iPhone', 'desktop'])('%s reads an accepted order by id on reconnect and emits a late rejection', async (platform) => {
  const intent: OrderIntent = {
    id: 'i1', accountNumber: 'A', operation: 'place', env: 'mock', request: {}, principal: { kind: 'device', id: 'dev' },
    createdAt: 0, expiresAt: 120_000, updatedAt: 0, review: 'reviewed', outcome: 'reviewed', summary: ['Buy JPM'], warnings: []
  }
  const accepted: OrderIntent = { ...intent, outcome: 'accepted', broker: { orderId: '7', status: 'Live', orders: [{ id: '7', status: 'Live' }] } }
  const s = fakeServer([{ result: accepted }])
  const client = await connect(s)
  if (platform === 'iPhone') await client.submitConfirmed(intent, async () => new Uint8Array(64), 'Buy JPM')
  else await client.submitIntent(submit)

  // Neither unresolved nor in a recent page. Only the id lookup can return it.
  async function reconnect(result: OrderIntent) {
    client.close()
    s.store(result)
    const event = new Promise<OrderIntent>((resolve) => client.on('intent', resolve))
    const ready = new Promise<void>((resolve) => client.on('ready', () => resolve()))
    client.connect()
    await ready
    expect(s.reads.splice(0)).toEqual(['i1'])
    expect(await event).toEqual(result)
  }
  await reconnect(accepted)
  await reconnect({ ...intent, outcome: 'rejected', error: 'Rejected by broker' })
  expect(client.pendingIntents).toEqual([])
  expect(s.seen).toHaveLength(1)
})

describe('order calls after a lost answer', () => {
  it('says unknown when the app locks before the retry', async () => {
    const s = fakeServer(['drop'])
    const e = await failure(
      (await connect(s)).submitIntent(submit, {
        beforeRetry: () => {
          throw new Error('Tasty Desk is locked')
        }
      })
    )
    expect(e.code).toBe(ERR.connectionLost)
    expect(e.message).toContain('unknown')
    expect(s.seen).toHaveLength(1)
  })

  it.each([ERR.forbidden, ERR.unknownMethod])('still says unknown when a retry is refused with %s', async (code) => {
    const s = fakeServer(['drop', { error: { code, message: 'Refused' } }])
    const e = await failure((await connect(s)).submitIntent(submit))
    expect(e.code).toBe(ERR.connectionLost)
    expect(e.message).toContain('unknown')
    expect(e.message).not.toContain('Nothing was sent')
    expect(s.seen.map((x) => x.params)).toEqual([s.seen[0].params, s.seen[0].params])
  })

  it('says unknown when the server never comes back', async () => {
    const e = await failure((await connect(fakeServer(['drop'], { refuseReconnect: true }), 300)).submitIntent(submit))
    expect(e.code).toBe(ERR.connectionLost)
    expect(e.message).toContain('unknown')
  })

  it.each([['without an outcome', { id: 'i1' }], ['with an outcome this app does not know', { id: 'i1', outcome: 'held' }], ['of another intent', { id: 'i2', outcome: 'accepted' }], ['that is empty', null]])('says unknown after an answer %s', async (_, result) => {
    const s = fakeServer([{ result }])
    const client = await connect(s)
    const e = await failure(client.submitIntent(submit))
    expect(e.code).toBe(ERR.connectionLost)
    expect(e.message).toContain('unknown')
    expect(s.seen).toHaveLength(1)
    // still followed, over a reconnect too
    expect(client.pendingIntents).toEqual(['i1'])
  })

  it('returns the stored outcome when the retry gets through', async () => {
    const s = fakeServer(['drop', { result: { id: 'i1', outcome: 'accepted' } }])
    expect(await (await connect(s)).submitIntent(submit)).toMatchObject({ outcome: 'accepted' })
    expect(s.seen).toHaveLength(2)
  })

  it('says unknown when the first attempt found no connection but the retry was sent and lost', async () => {
    const s = fakeServer(['drop'])
    const client = await connect(s)
    const call = client.call.bind(client)
    let first = true
    client.call = ((...a: Parameters<typeof call>) => {
      if (!first) return call(...a)
      first = false
      return Promise.reject(new RpcError(ERR.notConnected, 'Not connected'))
    }) as typeof client.call
    let retries = 0
    const e = await failure(
      client.submitIntent(submit, {
        beforeRetry: () => {
          if (++retries > 1) throw new Error('locked')
        }
      })
    )
    expect(e.code).toBe(ERR.connectionLost)
    expect(s.seen).toHaveLength(1)
  })

  it('keeps a definite refusal of the first attempt as it is', async () => {
    const e = await failure((await connect(fakeServer([{ error: { code: ERR.readOnly, message: 'Read-only' } }]))).submitIntent(submit))
    expect(e.code).toBe(ERR.readOnly)
  })

  it('keeps the reason of a server that goes on answering that it cannot send yet', async () => {
    const message = 'Account A is not loaded again yet; nothing was sent'
    const s = fakeServer(Array.from({ length: 10 }, () => ({ error: { code: ERR.notConnected, message } })))
    const e = await failure((await connect(s, 300)).submitIntent(submit))
    expect(e.code).toBe(ERR.notConnected)
    expect(e.message).toBe(message)
    expect(s.seen.length).toBeGreaterThan(1)
  })

  it('says not connected, not unknown, when no attempt ever left this device', async () => {
    const s = fakeServer([])
    const client = await connect(s, 300)
    client.close()
    const e = await failure(client.submitIntent(submit))
    expect(e.code).toBe(ERR.notConnected)
    expect(e.message).toContain('not sent')
    expect(s.seen).toHaveLength(0)
  })

  it('can be given up while no attempt reached the server, and sends nothing when it is back', async () => {
    const opts = { refuseReconnect: true }
    const s = fakeServer([], opts)
    const client = await connect(s)
    s.cut()
    await new Promise<void>((r) => client.on('state', ({ state }) => state !== 'ready' && r()))
    const held: boolean[] = []
    const e = await failure(client.submitIntent(submit, { onHeld: (stop) => (held.push(!!stop), stop && setTimeout(stop, 20)) }))
    expect(e).toMatchObject({ code: ERR.notConnected, message: STOPPED })
    expect(held).toEqual([true, false])
    opts.refuseReconnect = false
    await new Promise<void>((r) => client.on('ready', () => r()))
    await new Promise((r) => setTimeout(r, 400))
    expect(s.seen).toHaveLength(0)
  })

  it('ends at once when the connection is closed between two attempts', async () => {
    const s = fakeServer([{ error: { code: ERR.notConnected, message: 'Not connected to tastytrade' } }])
    const client = await connect(s)
    const at = Date.now()
    const e = await failure(client.submitIntent(submit, { onHeld: (stop) => stop && client.close() }))
    expect(e.code).toBe(ERR.notConnected)
    expect(Date.now() - at).toBeLessThan(2000)
  })

  it('cannot be given up once an attempt may have reached the server', async () => {
    const s = fakeServer(['drop', { result: { id: 'i1', outcome: 'accepted' } }])
    const onHeld = vi.fn()
    expect(await (await connect(s)).submitIntent(submit, { onHeld })).toMatchObject({ outcome: 'accepted' })
    expect(onHeld).not.toHaveBeenCalled()
  })

  it('can be given up all the time while the server answers not connected, until an attempt is lost', async () => {
    const no: Reply = { error: { code: ERR.notConnected, message: 'Not connected to tastytrade' } }
    const s = fakeServer([no, no, 'silent'])
    const client = await connect(s)
    const held: boolean[] = []
    const sent = failure(client.submitIntent(submit, { onHeld: (stop) => held.push(!!stop) }))
    await vi.waitFor(() => expect(s.seen).toHaveLength(3), 3000)
    expect(held).toEqual([true])
    client.close()
    expect((await sent).code).toBe(ERR.connectionLost)
    expect(held).toEqual([true, false])
  })

  it('given up while an attempt is under way that comes back as not connected, it ends there', async () => {
    const no: Reply = { error: { code: ERR.notConnected, message: 'Not connected to tastytrade' } }
    const s = fakeServer([no, no, { result: { id: 'i1', outcome: 'accepted' } }])
    let stop: (() => void) | undefined
    const client = await connect(s)
    const e = await failure(client.submitIntent(submit, { onHeld: (now) => (stop = now ?? stop), beforeRetry: () => void queueMicrotask(() => stop!()) }))
    expect(e).toMatchObject({ code: ERR.notConnected, message: STOPPED })
    await new Promise((r) => setTimeout(r, 400))
    expect(s.seen).toHaveLength(2)
  })

  it('given up while an attempt is under way that is accepted, it says so', async () => {
    const s = fakeServer([{ error: { code: ERR.notConnected, message: 'Not connected to tastytrade' } }, { result: { id: 'i1', outcome: 'accepted' } }])
    const held: boolean[] = []
    let stop: (() => void) | undefined
    const client = await connect(s)
    const i = await client.submitIntent(submit, {
      onHeld: (now) => (held.push(!!now), (stop = now ?? stop)),
      // right before the second attempt goes out
      beforeRetry: () => void queueMicrotask(() => stop!())
    })
    expect(i.outcome).toBe('accepted')
    expect(held).toEqual([true, false])
    expect(s.seen).toHaveLength(2)
  })

  it('given up while an attempt is under way that is lost, it is unknown and never submitted again, also once connected again', async () => {
    const s = fakeServer([{ error: { code: ERR.notConnected, message: 'Not connected to tastytrade' } }, 'silent', { result: { id: 'i1', outcome: 'accepted' } }])
    let stop: (() => void) | undefined
    const client = await connect(s)
    const sent = failure(client.submitIntent(submit, { onHeld: (now) => (stop = now ?? stop) }))
    await vi.waitFor(() => expect(s.seen).toHaveLength(2), 3000)
    stop!()
    const back = new Promise<void>((r) => client.on('ready', () => r()))
    s.cut()
    const e = await sent
    expect(e.code).toBe(ERR.connectionLost)
    expect(e.message).toMatch(/^Stopped, but .* being checked\.$/)
    await back
    await new Promise((r) => setTimeout(r, 400))
    expect(s.seen).toHaveLength(2)
  })
})

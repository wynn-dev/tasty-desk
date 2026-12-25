import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

  it('an ack without the request id does not count (M6)', async () => {
    const { s, sockets, synced } = make(['no-id-ack'], { ackTimeoutMs: 1000 })
    s.start(['A1'])
    await wait(30)
    expect(sockets[0].closed).toBe(true)
    expect(synced).toEqual([])
    expect(s.subscribed).toEqual([])
    s.stop()
  })

  it('an ack for our request that leaves out the account list counts, as tastytrade sends it', async () => {
    const { s, sockets, synced } = make(['no-value-ack'], { ackTimeoutMs: 1000 })
    s.start(['B2', 'A1'])
    await wait(30)
    expect(sockets[0].closed).toBe(false)
    expect(synced).toEqual([['A1', 'B2']])
    expect(s.subscribed).toEqual(['A1', 'B2'])
    s.stop()
  })
})

// The Account light stayed orange and nothing said why. Each failure is kept
// while the stream reconnects, logged once without a value, and gone once connected.
describe('AccountStreamer says why it is not connected', () => {
  const ACCOUNTS = ['5WT00001', '5WT00002']
  const TOKEN = 'made-up-streamer-token-0123456789abcdef'
  type Reply = (ws: Wire, m: any) => void

  /** A streamer that answers each connect with the next script (the last one repeats). */
  class Wire {
    readyState = 0
    onopen: ((e: unknown) => void) | null = null
    onmessage: ((e: { data: unknown }) => void) | null = null
    onerror: ((e: unknown) => void) | null = null
    onclose: ((e: unknown) => void) | null = null
    constructor(readonly reply: Reply | 'refuse-socket' | 'never-opens') {
      if (reply === 'never-opens') return
      setTimeout(() => {
        if (reply === 'refuse-socket') return this.end(1002, 'Expected 101 status code')
        this.readyState = 1
        this.onopen?.({})
      })
    }
    send(s: string) {
      const m = JSON.parse(s)
      setTimeout(() => this.readyState === 1 && (this.reply as Reply)(this, m))
    }
    say(msg: unknown) {
      this.onmessage?.({ data: JSON.stringify(msg) })
    }
    end(code: number, reason = '') {
      if (this.readyState === 3) return
      this.readyState = 3
      setTimeout(() => this.onclose?.({ code, reason }))
    }
    close() {
      this.end(1000)
    }
  }

  const ok: Reply = (ws, m) => ws.say({ status: 'ok', action: m.action, 'web-socket-session-id': '5b6e2799', value: m.value, 'request-id': m['request-id'] })

  function open(replies: Wire['reply'][], opts: { token?: () => Promise<string>; ackTimeoutMs?: number; heartbeatMs?: number; heartbeatAckMs?: number } = {}) {
    let sockets = 0
    const states: [string, string | undefined][] = []
    const logged: string[] = []
    const synced: string[][] = []
    const messages: unknown[] = []
    const { token, ...rest } = opts
    const s = new AccountStreamer(
      'ws://fake',
      token ?? (async () => TOKEN),
      (m) => messages.push(m),
      (st, err) => states.push([st, err]),
      (a) => synced.push(a),
      { ackTimeoutMs: 1000, ...rest, log: (l) => logged.push(l), createSocket: () => new Wire(replies[Math.min(sockets++, replies.length - 1)]) as unknown as WebSocket }
    )
    s.start(ACCOUNTS)
    return { s, states, logged, synced, messages, sockets: () => sockets }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', { OPEN: 1 })
    // Retries after exactly 0.5, 1, 2, … seconds.
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const cases: [string, Wire['reply'], string, string?][] = [
    // QuantConnect's captured refusal: no request id.
    ['a refusal without a request id', (ws) => ws.say({ status: 'error', action: 'connect', 'web-socket-session-id': '423f58ac', message: 'failed' }), 'tastytrade refused the account stream (failed)', 'Accounts asked for: 2. Fields received: status: string, action: string, web-socket-session-id: string, message: string'],
    // The one others captured from the sandbox: the id comes back as text.
    ['a refusal with the request id as text', (ws, m) => ws.say({ action: 'connect', status: 'error', message: 'queue-declare-failed', 'request-id': String(m['request-id']), 'ws-sequence': 0 }), 'tastytrade refused the account stream (queue-declare-failed)', 'request-id: string, ws-sequence: number'],
    ['a refusal that repeats the token and an account', (ws, m) => ws.say({ action: 'connect', status: 'error', message: `No ${m.value[0]} for ${m['auth-token']}`, [m.value[1]]: 1 }), 'tastytrade refused the account stream (No [hidden] for Bearer [hidden])', '[hidden]: number'],
    ['a refusal without a reason', (ws) => ws.say({ action: 'connect', status: 'error' }), 'tastytrade refused the account stream (no reason given)'],
    ['a confirmation without the request id', (ws, m) => ws.say({ action: 'connect', status: 'ok', value: m.value }), 'tastytrade confirmed an account stream without its request id', 'action: string, status: string, value: list of 2 (string)'],
    ['a confirmation with something else as the accounts', (ws, m) => ws.say({ action: 'connect', status: 'ok', 'request-id': m['request-id'], value: null }), 'tastytrade confirmed a different set of accounts than asked for', 'value: null'],
    ['a confirmation of one account as text', (ws, m) => ws.say({ action: 'connect', status: 'ok', 'request-id': m['request-id'], value: m.value[0] }), 'tastytrade confirmed a different set of accounts than asked for', 'value: string'],
    ['a confirmation of only some accounts', (ws, m) => ws.say({ action: 'connect', status: 'ok', 'request-id': m['request-id'], value: m.value.slice(1) }), 'tastytrade confirmed a different set of accounts than asked for', 'value: list of 1 (string)'],
    ['no answer', () => {}, 'tastytrade did not confirm the accounts in time', 'Nothing was received'],
    ['something else than a confirmation', (ws) => ws.say({ kind: 'hello', account: ACCOUNTS[0] }), 'tastytrade did not confirm the accounts in time', 'Fields of the last other message: kind: string, account: string'],
    ['a confirmation of another request', (ws, m) => ws.say({ action: 'connect', status: 'ok', 'request-id': m['request-id'] + 100, value: m.value }), 'tastytrade did not confirm the accounts in time', '(for another request id)'],
    ['a frame that is not JSON', (ws) => ws.onmessage?.({ data: '<html>' }), 'tastytrade did not confirm the accounts in time', 'Fields of the last other message: not JSON'],
    ['a socket closed before the confirmation', (ws) => ws.end(1008, 'policy'), 'The account stream closed before tastytrade confirmed the accounts (code 1008: policy)'],
    ['a refused socket', 'refuse-socket', 'Could not connect to the account stream (code 1002: Expected 101 status code)']
  ]
  for (const [name, reply, why, detail] of cases)
    it(`${name}: kept while it retries, logged once, gone once connected`, async () => {
      const t = open([reply, reply, reply, ok])
      await vi.advanceTimersByTimeAsync(2000)
      expect(t.states.at(-1)).toEqual(['connecting', why])
      expect(t.s.subscribed).toEqual([])
      expect(t.synced).toEqual([])
      await vi.advanceTimersByTimeAsync(20_000)
      expect(t.sockets()).toBe(4)
      // Never without its reason in between, and none left at the end.
      const first = t.states.findIndex(([, err]) => err)
      expect(t.states.slice(first, -1).every(([, err]) => err === why)).toBe(true)
      expect(t.states.at(-1)).toEqual(['connected', undefined])
      expect(t.synced).toEqual([ACCOUNTS])
      expect(t.logged).toHaveLength(2)
      expect(t.logged[0]).toContain(`Account stream: ${why}.`)
      if (detail) expect(t.logged[0]).toContain(detail)
      expect(t.logged[1]).toBe('Account stream: connected.')
      const said = JSON.stringify([t.logged, t.states])
      for (const secret of [...ACCOUNTS, TOKEN]) expect(said).not.toContain(secret)
      t.s.stop()
    })

  it('a token that cannot be renewed is named', async () => {
    const t = open([ok], { token: () => Promise.reject(new Error('Token refresh failed: timeout')) })
    await vi.advanceTimersByTimeAsync(5000)
    expect(t.states.at(-1)).toEqual(['connecting', 'No tastytrade token for the account stream (Token refresh failed: timeout)'])
    expect(t.logged).toHaveLength(1)
    t.s.stop()
    expect(t.states.at(-1)).toEqual(['disconnected', undefined])
  })

  for (const [name, renew, why] of [
    ['fails', () => Promise.reject(new Error('Rate limited')), 'Rate limited'],
    ['hangs', () => new Promise<string>(() => {}), 'no answer in time']
  ] as const)
    it(`a heartbeat whose token renewal ${name} names the token, not a missing answer`, async () => {
      let calls = 0
      const sent: string[] = []
      const t = open([(ws, m) => (sent.push(m.action), ok(ws, m))], { token: () => (++calls === 2 ? renew() : Promise.resolve(TOKEN)), heartbeatMs: 2000, heartbeatAckMs: 1000 })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(sent.slice(0, 2)).toEqual(['connect', 'connect'])
      expect(t.states.at(-1)).toEqual(['connected', undefined])
      expect(t.logged).toEqual(['Account stream: connected.', `Account stream: No tastytrade token for the account stream (${why}). Trying again.`, 'Account stream: connected.'])
      t.s.stop()
    })

  it('a socket that never opens is given up and named', async () => {
    const t = open(['never-opens'])
    await vi.advanceTimersByTimeAsync(15_100)
    expect(t.states.at(-1)).toEqual(['connecting', 'Could not connect to the account stream (no answer in 15 seconds)'])
    expect(t.logged).toHaveLength(1)
    t.s.stop()
  })

  it('a second reason is logged too, and a later outage logs its reason again', async () => {
    let live: Wire | undefined
    const drops: Reply = (ws, m) => ((live = ws), ok(ws, m))
    const t = open([(ws) => ws.end(1006), () => {}, drops], { heartbeatMs: 2000, heartbeatAckMs: 1000 })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(t.states.at(-1)).toEqual(['connected', undefined])
    live!.end(1001, 'going away')
    await vi.advanceTimersByTimeAsync(10_000)
    live!.end(1001, 'going away')
    await vi.advanceTimersByTimeAsync(10_000)
    const lost = 'Account stream: The connection to the account stream was lost (code 1001: going away). Trying again.'
    expect(t.logged).toEqual([
      'Account stream: The account stream closed before tastytrade confirmed the accounts (code 1006). Trying again.',
      'Account stream: tastytrade did not confirm the accounts in time. Nothing was received. Trying again.',
      'Account stream: connected.',
      lost,
      'Account stream: connected.',
      lost,
      'Account stream: connected.'
    ])
    t.s.stop()
  })

  /** How long each retry waited: from the close of one socket to the opening of the next. */
  async function waits(n: number, reply: Reply, random: number) {
    vi.mocked(Math.random).mockReturnValue(random)
    const closed: number[] = []
    const opened: number[] = []
    const t = open([(ws, m) => (opened.push(Date.now()), reply(ws, m), closed.push(Date.now()))])
    while (opened.length <= n) await vi.advanceTimersByTimeAsync(10)
    t.s.stop()
    return { logged: t.logged, waits: closed.slice(0, n).map((at, i) => opened[i + 1] - at) }
  }
  const dropped: Reply = (ws, m) => (ok(ws, m), ws.say({ action: 'connect', status: 'error', message: 'failed' }))

  it('seven drops in a row, each after a confirmation: never more than 5 seconds to the next try, and no rapid loop', async () => {
    const longest = await waits(7, dropped, 0.999)
    expect(Math.max(...longest.waits)).toBeLessThanOrEqual(5010)
    expect(longest.waits[0]).toBeLessThan(1000)
    const shortest = await waits(7, dropped, 0)
    expect(Math.min(...shortest.waits.slice(3))).toBeGreaterThanOrEqual(2000)
  })

  it('attempts that are never confirmed back off up to 45 seconds', async () => {
    const { waits: w } = await waits(8, (ws) => ws.say({ action: 'connect', status: 'error', message: 'failed' }), 0.999)
    expect(w[6]).toBeGreaterThan(44_000)
    expect(w[7]).toBeGreaterThan(44_000)
  })

  it('every drop after a logged "connected" is logged, once', async () => {
    const { logged } = await waits(7, dropped, 0.5)
    const lost = expect.stringContaining('Account stream: tastytrade refused the account stream after confirming it (failed).')
    expect(logged.slice(0, 14)).toEqual(Array.from({ length: 7 }, () => ['Account stream: connected.', lost]).flat())
  })

  const hidden = `No ${ACCOUNTS[0]} for Bearer ${TOKEN}`
  for (const [name, id, message, said] of [
    ['without a request id', () => undefined, undefined, 'no reason given'],
    ['with the id of the confirmed request', (m: any) => String(m['request-id']), hidden, 'No [hidden] for Bearer [hidden]']
  ] as const)
    it(`a refusal after the confirmation, ${name}, counts as lost`, async () => {
      const refuses: Reply = (ws, m) => (ok(ws, m), ws.say({ action: 'connect', status: 'error', message, 'request-id': id(m) }))
      const t = open([refuses, refuses, ok])
      await vi.advanceTimersByTimeAsync(100)
      const why = `tastytrade refused the account stream after confirming it (${said})`
      expect(t.states.at(-1)).toEqual(['connecting', why])
      expect(t.s.subscribed).toEqual([])
      await vi.advanceTimersByTimeAsync(5000)
      expect(t.states.at(-1)).toEqual(['connected', undefined])
      expect(t.sockets()).toBe(3)
      expect(t.synced).toEqual([ACCOUNTS, ACCOUNTS, ACCOUNTS])
      expect(t.logged).toHaveLength(5)
      expect(t.logged[1]).toContain(`Account stream: ${why}. Fields received: action: string, status: string`)
      for (const secret of [...ACCOUNTS, TOKEN]) expect(JSON.stringify([t.logged, t.states])).not.toContain(secret)
      t.s.stop()
    })

  it('a late refusal of an earlier request on the same socket is ignored', async () => {
    let live: Wire | undefined
    const ids: number[] = []
    const t = open([(ws, m) => ((live = ws), m.action === 'connect' && ids.push(m['request-id']), ok(ws, m))])
    await vi.advanceTimersByTimeAsync(10)
    t.s.start([ACCOUNTS[0]])
    await vi.advanceTimersByTimeAsync(10)
    expect(ids).toHaveLength(2)
    live!.say({ action: 'connect', status: 'error', 'request-id': ids[0] })
    await vi.advanceTimersByTimeAsync(5000)
    expect(t.states.at(-1)).toEqual(['connected', undefined])
    expect(t.s.subscribed).toEqual([ACCOUNTS[0]])
    expect(t.sockets()).toBe(1)
    t.s.stop()
  })

  it('heartbeats answered with an error count as lost and are retried within 5 seconds', async () => {
    let broken = true
    const t = open([(ws, m) => (m.action === 'heartbeat' && broken ? ws.say({ action: 'heartbeat', status: 'error', message: hidden, 'request-id': m['request-id'] }) : ok(ws, m))], { heartbeatMs: 2000, heartbeatAckMs: 1000 })
    const why = 'tastytrade reported an error on the account stream (No [hidden] for Bearer [hidden])'
    await vi.advanceTimersByTimeAsync(2100)
    expect(t.states.at(-1)).toEqual(['connecting', why])
    await vi.advanceTimersByTimeAsync(300_000)
    // Each connection lives 2 seconds; the waits grow to 4.
    expect(t.sockets()).toBeGreaterThan(45)
    expect(t.sockets()).toBeLessThan(55)
    expect(t.synced).toHaveLength(t.sockets())
    expect(t.logged.filter((l) => l.includes(why))).toHaveLength(t.logged.filter((l) => l === 'Account stream: connected.').length)
    expect(t.logged[1]).toContain(`Account stream: ${why}. Answer to a heartbeat. Fields received: action: string, status: string`)
    for (const secret of [...ACCOUNTS, TOKEN]) expect(JSON.stringify([t.logged, t.states])).not.toContain(secret)
    // A good answer ends the outage: the next loss is retried after half a second again.
    broken = false
    await vi.advanceTimersByTimeAsync(40_000)
    const before = t.sockets()
    expect(t.states.at(-1)).toEqual(['connected', undefined])
    broken = true
    for (let i = 0; i < 50 && t.states.at(-1)![0] === 'connected'; i++) await vi.advanceTimersByTimeAsync(100)
    expect(t.states.at(-1)).toEqual(['connecting', why])
    broken = false
    await vi.advanceTimersByTimeAsync(600)
    expect(t.sockets()).toBe(before + 1)
    expect(t.states.at(-1)).toEqual(['connected', undefined])
    t.s.stop()
  })

  it('a heartbeat answered without a status is an answer', async () => {
    const t = open([(ws, m) => (m.action === 'heartbeat' ? ws.say({ action: 'heartbeat' }) : ok(ws, m))], { heartbeatMs: 2000, heartbeatAckMs: 1000 })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(t.states.at(-1)).toEqual(['connected', undefined])
    expect(t.sockets()).toBe(1)
    t.s.stop()
  })

  it('a confirmation that comes after the wait does not count', async () => {
    let late: (() => void) | undefined
    const t = open([(ws, m) => (late ??= () => ok(ws, m))])
    await vi.advanceTimersByTimeAsync(1002)
    late!()
    expect(t.states.some(([st]) => st === 'connected')).toBe(false)
    expect(t.synced).toEqual([])
    t.s.stop()
  })

  it('takes the request id as text, binary frames, and several messages in one', async () => {
    const order = { type: 'Order', data: { id: 1 } }
    const t = open([(ws, m) => m.action === 'connect' && ws.onmessage?.({ data: new TextEncoder().encode(JSON.stringify({ results: [{ status: 'ok', action: 'connect', value: [...m.value].reverse(), 'request-id': String(m['request-id']) }, order] })) })])
    await vi.advanceTimersByTimeAsync(10)
    expect(t.states.at(-1)).toEqual(['connected', undefined])
    expect(t.synced).toEqual([ACCOUNTS])
    expect(t.messages).toEqual([order])
    t.s.stop()
  })
})

import { afterEach, describe, expect, it, setSystemTime } from 'bun:test'
import { AccountStore, mapOrder } from '@tasty-desk/core'
import type { AgentApproval, AgentSettings, BracketRequest, DevicePermission, OrderRequest, Position } from '@tasty-desk/core/types'
import { ApprovalBroker, type ApprovalTarget } from '../src/approvals'
import { AgentService } from '../src/mcp/agents'
import { SecretBox } from '../src/secrets'
import type { ServerSession } from '../src/session'
import { device, fixture, limitBuy, rawOrder, until, type Fixture } from './fakeBroker'

// Round 3 of the order-safety review, findings A1 to A5: every limit the owner
// sets for agents holds. The real AgentService, engine, intent store and
// approval broker, called through /mcp, on a scripted broker.

let f: Fixture
let box: SecretBox
let agents: AgentService
let approvals: ApprovalBroker
/** what the asked device does with an approval request (default: approve) */
let onAsk: (req: AgentApproval) => void
let asked: AgentApproval[]
let owner: ApprovalTarget & { id: string }

function setup(patch: Partial<AgentSettings> = {}) {
  f = fixture()
  box = SecretBox.fromKey(crypto.getRandomValues(new Uint8Array(32)))
  const d = f.store.addDevice({ name: 'Mac', publicKey: 'k-owner', permissions: ['read', 'preview', 'trade', 'modify', 'admin'] })
  asked = []
  owner = {
    id: d.id,
    connId: 1,
    deviceId: d.id,
    permissions: () => f.store.device(d.id)?.permissions as DevicePermission[],
    push(name: 'approval' | 'approvalDone', data: AgentApproval | { id: string }) {
      if (name !== 'approval') return
      asked.push(data as AgentApproval)
      queueMicrotask(() => onAsk(data as AgentApproval))
    }
  }
  // as the server does: with the trade key that signed the answer, here always the device's current one
  onAsk = (r) => approvals.respond(owner, r.id, true, f.store.device(owner.id)?.tradeKeyPublic)
  approvals = new ApprovalBroker(
    () => [owner],
    (req, outcome, deviceId) => f.store.audit({ actor: 'device', deviceId, action: 'agent.approval', args: req.title, outcome: outcome === 'approved' ? 'ok' : 'rejected', detail: outcome })
  )
  agents = service()
  agents.update({
    enabled: true,
    permissions: { 'market:read': true, 'account:read': true, 'orders:read': true, 'orders:preview': true, 'orders:place': true, 'orders:modify': true },
    requireApproval: false,
    maxNotional: 1000,
    allowedInstrumentTypes: ['Equity'],
    maxActionsPerMinute: 10,
    accounts: ['A1'],
    ...patch
  }, commit)
}

function service() {
  const brokerage = Object.assign(Object.create(f.broker), {
    snapshot: (a: string) => ({ accountNumber: a, accounts: f.broker.accounts, positions: [], orders: [] }),
    accounts: f.broker.accounts
  })
  const s = new AgentService({
    store: f.store,
    box,
    // no feed of its own: the quotes are the ones a test sets
    session: () => ({ env: 'mock', need: () => brokerage, hub: { snapshotQuotes: async () => new Map() } }) as unknown as ServerSession,
    approvals,
    publicUrl: () => 'http://127.0.0.1',
    allowedHosts: () => null,
    allowedOrigins: () => [],
    forceReadOnly: false,
    onChange: () => {}
  })
  s.attachEngine(f.engine)
  return s
}

afterEach(() => {
  setSystemTime()
  f?.close()
})

const request = (name: string, args: unknown, token = agents.revealToken().token, body?: ReadableStream) =>
  new Request('http://127.0.0.1/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: body ?? rpcBody(name, args)
  })
const rpcBody = (name: string, args: unknown) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })

interface Result {
  status: number
  isError: boolean
  text: string
  // biome-ignore lint: test JSON
  json: any
}
async function read(res: Response | Promise<Response>): Promise<Result> {
  const r = await res
  const j = (await r.json()) as { result?: { isError?: boolean; content: { text: string }[] }; error?: { message: string } }
  const text = j.result?.content[0].text ?? j.error?.message ?? ''
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    /* an error text */
  }
  return { status: r.status, isError: !!j.result?.isError || !!j.error, text, json }
}
const call = (name: string, args: unknown) => read(agents.handle(request(name, args)))
let key = 0
/** the server runs these writes in one transaction */
const commit = <T>(write: () => T) => f.store.exclusive(write)
const cancelArgs = (id: unknown, over: Record<string, unknown> = {}) => ({ accountNumber: 'A1', orderId: String(id), requestId: `req-${String(++key).padStart(8, '0')}`, ...over })
const FUTURE = { 'underlying-symbol': '/ES', legs: [{ 'instrument-type': 'Future', symbol: '/ESZ6', quantity: '1', 'remaining-quantity': '1', action: 'Sell', fills: [] }] }

async function preview(order: OrderRequest = limitBuy()) {
  const r = await call('preview_order', { accountNumber: 'A1', order })
  expect(r.isError).toBe(false)
  return r.json
}

describe('A1: a call keeps the identity it was admitted with', () => {
  /** A cancel whose body arrives only when `finish` is called, after the token gate. */
  function slowCancel(orderId: unknown) {
    let ctl!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (ctl = c) })
    const res = read(agents.handle(request('cancel_order', null, undefined, body)))
    return {
      res,
      finish() {
        ctl.enqueue(new TextEncoder().encode(rpcBody('cancel_order', cancelArgs(orderId))))
        ctl.close()
      }
    }
  }

  it('a call admitted before a regenerate does not run as the new agent', async () => {
    setup()
    const held = f.broker.hold('A1')
    const c = slowCancel(held.id)
    agents.regenerateToken(commit)
    c.finish()
    const r = await c.res
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/token/)
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('a regenerate by another process (the CLI) counts too', async () => {
    setup()
    const held = f.broker.hold('A1')
    const old = agents.revealToken().token
    const c = slowCancel(held.id)
    service().regenerateToken(commit)
    c.finish()
    expect((await c.res).isError).toBe(true)
    expect((await agents.handle(request('get_accounts', {}, old))).status).toBe(401)
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('a regenerate while a cancel is being prepared sends nothing', async () => {
    setup()
    const held = f.broker.hold('A1')
    f.broker.prepare = async () => agents.regenerateToken(commit)
    const r = await call('cancel_order', cancelArgs(held.id))
    expect(r.isError).toBe(true)
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('turning agent access off while a call is pending stops it', async () => {
    setup()
    const held = f.broker.hold('A1')
    const c = slowCancel(held.id)
    agents.update({ enabled: false }, commit)
    c.finish()
    expect((await c.res).isError).toBe(true)
    expect(f.broker.transmits).toHaveLength(0)
  })
})

describe('A2: cancel and replace respect the allowed instrument types', () => {
  it('refuses to cancel an order in a type that is not allowed, before asking', async () => {
    setup({ requireApproval: true })
    const held = f.broker.hold('A1', FUTURE)
    const r = await call('cancel_order', cancelArgs(held.id))
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/may not trade Future/)
    expect(asked).toHaveLength(0)
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('checks every open order of a complex group', async () => {
    setup()
    f.broker.hold('A1', { 'complex-order-id': 9 })
    f.broker.hold('A1', { ...FUTURE, 'complex-order-id': 9 })
    const r = await call('cancel_order', cancelArgs(0, { orderId: undefined, complexOrderId: '9' }))
    expect(r.text).toMatch(/may not trade Future/)
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('checks the whole group when an agent cancels one of its orders; the owner is not held to it', async () => {
    setup()
    const own = f.broker.hold('A1', { 'complex-order-id': 9 })
    f.broker.hold('A1', { ...FUTURE, 'complex-order-id': 9 })
    expect((await call('cancel_order', cancelArgs(own.id))).text).toMatch(/may not trade Future/)
    expect(f.broker.transmits).toHaveLength(0)
    await f.engine.cancel(device(owner.id), { accountNumber: 'A1', orderId: String(own.id) })
    expect(f.broker.transmits).toHaveLength(1)
  })

  it('refuses when the type of a leg, or the legs themselves, are unknown', async () => {
    setup()
    const noType = f.broker.hold('A1', { legs: [{ symbol: 'AAPL', quantity: '1', action: 'Buy to Open', fills: [] }] })
    const noLegs = f.broker.hold('A1', { legs: [] })
    for (const o of [noType, noLegs]) {
      const r = await call('cancel_order', cancelArgs(o.id))
      expect(r.isError).toBe(true)
      expect(r.text).toMatch(/unknown instrument/i)
    }
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('checks again at the claim: a type unticked while the owner is approving sends nothing', async () => {
    setup({ requireApproval: true })
    onAsk = (r) => {
      agents.update({ allowedInstrumentTypes: ['Equity Option'] }, commit)
      approvals.respond(owner, r.id, true)
    }
    const held = f.broker.hold('A1')
    const c = await call('cancel_order', cancelArgs(held.id))
    expect(c.isError).toBe(true)
    expect(c.text).toMatch(/may not trade Equity/)
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('refuses a replace of a type that is not allowed', async () => {
    setup()
    const held = f.broker.hold('A1', FUTURE)
    const p = await call('preview_replace', { accountNumber: 'A1', orderId: String(held.id), orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Credit' })
    expect(p.json.agentLimits.ok).toBe(false)
    const r = await call('replace_order', { intentId: p.json.intentId, accountNumber: 'A1' })
    expect(r.text).toMatch(/may not trade Future/)
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('still cancels an allowed type, whatever its value', async () => {
    setup({ maxNotional: 0 })
    const held = f.broker.hold('A1')
    expect((await call('cancel_order', cancelArgs(held.id))).json.outcome).toBe('accepted')
  })
})

describe('A3: an approval after the deadline is not an approval', () => {
  it('checks the deadline when the answer arrives, before the timer has run', async () => {
    setup({ requireApproval: true })
    let error = ''
    onAsk = (r) => {
      setSystemTime(new Date(r.expiresAt + 1))
      try {
        approvals.respond(owner, r.id, true)
      } catch (e) {
        error = (e as Error).message
      }
    }
    const { intentId } = await preview()
    const r = await call('place_order', { intentId, accountNumber: 'A1' })
    expect(r.isError).toBe(true)
    expect(error).toMatch(/expired/)
    expect(approvals.size).toBe(0)
    expect(f.engine.view(intentId)?.review).not.toBe('approved')
    expect(f.broker.transmits).toHaveLength(0)
  })
})

describe('A4: an unticked account is gone from the intents too', () => {
  it('get_intent and list_intents drop it, and keep the allowed ones', async () => {
    setup({ accounts: ['A1', 'B2'] })
    const a = await preview()
    const b = (await call('preview_order', { accountNumber: 'B2', order: limitBuy() })).json
    agents.update({ accounts: ['B2'] }, commit)
    const got = await call('get_intent', { intentId: a.intentId })
    expect(got.isError).toBe(true)
    expect(got.text).not.toMatch(/AAPL/)
    expect((await call('list_intents', {})).json.map((i: { intentId: string }) => i.intentId)).toEqual([b.intentId])
    expect((await call('get_intent', { intentId: b.intentId })).json.intentId).toBe(b.intentId)
    agents.update({ accounts: [] }, commit)
    expect((await call('list_intents', {})).json).toEqual([])
  })

  it('newest first across accounts', async () => {
    setup({ accounts: ['A1', 'B2'] })
    const ids: string[] = []
    for (const accountNumber of ['A1', 'B2', 'A1']) {
      ids.unshift((await call('preview_order', { accountNumber, order: limitBuy() })).json.intentId)
      await Bun.sleep(2)
    }
    expect((await call('list_intents', {})).json.map((i: { intentId: string }) => i.intentId)).toEqual(ids)
  })
})

describe('A5: the premium cap and the action limit cover everything that is sent', () => {
  const bracket = (over: Partial<BracketRequest>, qty = 100, price = 9): BracketRequest => ({ entry: limitBuy('AAPL', qty, price), exitTif: 'GTC', ...over })
  const send = async (b: BracketRequest) => {
    const p = (await call('preview_order', { accountNumber: 'A1', bracket: b })).json
    return { p, r: await call('place_order', { intentId: p.intentId, accountNumber: 'A1' }) }
  }

  it('refuses a bracket whose take-profit is above the cap', async () => {
    setup()
    const { p, r } = await send(bracket({ takeProfit: 15, stopLoss: 8 }))
    expect(p.agentLimits).toMatchObject({ ok: false, reason: expect.stringMatching(/\$1500\.00/) })
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/above the \$1000\.00 cap/)
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('refuses a short bracket whose stop-loss is above the cap', async () => {
    setup()
    const entry: OrderRequest = { ...limitBuy('AAPL', 100, 9), priceEffect: 'Credit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 100, action: 'Sell to Open' }] }
    f.quotes.set('AAPL:bid', { price: 8.9, ageMs: 10 })
    f.quotes.set('AAPL:ask', { price: 9, ageMs: 10 })
    const { r } = await send({ entry, exitTif: 'GTC', stopLoss: 11 })
    expect(r.text).toMatch(/\$1100\.00/)
    expect(f.broker.transmits).toHaveLength(0)
  })

  it("values a short bracket's stop-loss at the ask when its trigger is below it, and refuses it without a fresh ask", async () => {
    setup()
    // Written for $1 with a stop at $2, in a market of 9 at 12: the entry brings $900, the stop then costs $1,200.
    const entry: OrderRequest = { ...limitBuy('AAPL', 100, 1), priceEffect: 'Credit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 100, action: 'Sell to Open' }] }
    f.quotes.set('AAPL:bid', { price: 9, ageMs: 10 })
    const none = await send({ entry, exitTif: 'GTC', stopLoss: 2 })
    expect(none.p.agentLimits.reason).toMatch(/No fresh ask for AAPL \(missing\); this bracket's stop-loss can fill at the market/)
    expect(none.r.isError).toBe(true)
    f.quotes.set('AAPL:ask', { price: 12, ageMs: 10 })
    const over = await send({ entry, exitTif: 'GTC', stopLoss: 2 })
    expect(over.p.agentLimits).toMatchObject({ ok: false, reason: expect.stringMatching(/Net premium \$1200\.00 is above the \$1000\.00 cap/) })
    expect(over.r.text).toMatch(/\$1200\.00/)
    f.quotes.set('AAPL:ask', { price: 9.5, ageMs: 10 })
    const within = await send({ entry, exitTif: 'GTC', stopLoss: 2 })
    expect(within.p.agentLimits).toMatchObject({ ok: true, netPremium: 900 })
    expect(within.r.json.outcome).toBe('accepted')
    expect(f.broker.transmits).toHaveLength(1)
  })

  it('caps each order on its own, never their sum', async () => {
    setup()
    const { p, r } = await send(bracket({ takeProfit: 10, stopLoss: 8 }))
    expect(p.agentLimits).toMatchObject({ ok: true, netPremium: 900 })
    expect(r.json.outcome).toBe('accepted')
  })

  it('cancels and orders share the one limit the owner sets', async () => {
    setup({ maxActionsPerMinute: 2 })
    const held = [1, 2, 3].map(() => f.broker.hold('A1', { 'underlying-symbol': 'MSFT' }))
    const { intentId } = await preview()
    const out = [await call('cancel_order', cancelArgs(held[0].id)), await call('cancel_order', cancelArgs(held[1].id)), await call('cancel_order', cancelArgs(held[2].id)), await call('place_order', { intentId, accountNumber: 'A1' })]
    expect(out.map((r) => r.isError)).toEqual([false, false, true, true])
    expect(out[2].text).toMatch(/Rate limit/)
    expect(f.broker.transmits).toHaveLength(2)
  })

  it("the owner's cancels do not use the agent's budget, nor the other way round", async () => {
    setup({ maxActionsPerMinute: 1 })
    const held = [1, 2, 3, 4].map(() => f.broker.hold('A1'))
    for (const h of held.slice(0, 2)) await f.engine.cancel(device(owner.id), { accountNumber: 'A1', orderId: String(h.id) })
    expect((await call('cancel_order', cancelArgs(held[2].id))).isError).toBe(false)
    expect((await call('cancel_order', cancelArgs(held[3].id))).text).toMatch(/Rate limit/)
    await until(() => f.broker.transmits.length === 3)
  })
})

describe('a second cancel after an unknown one: a zero padded id is the same order', () => {
  /** A group of two working orders whose cancels all end unknown. */
  function group() {
    setup()
    const [a, b] = [1, 2].map(() => f.broker.hold('A1', { 'complex-order-id': 50 }))
    f.broker.script = () => ({ kind: 'unknown', reason: 'the connection failed' })
    // like the simulator, the broker reads 01000 as 1000
    const load = f.broker.getOrder.bind(f.broker)
    f.broker.getOrder = (acct, id) => load(acct, String(Number(id)))
    return { a: String(a.id), b: String(b.id) }
  }
  const byGroup = (id = '50') => cancelArgs('', { orderId: undefined, complexOrderId: id })

  it.each(['same id zero padded', 'same group zero padded'])('%s', async (name) => {
    const { a } = group()
    const [first, second] = {
      'same id zero padded': [cancelArgs(a), cancelArgs(`0${a}`)],
      'same group zero padded': [byGroup(), byGroup('050')]
    }[name]!
    expect((await call('cancel_order', first)).json.outcome).toBe('unknown')
    const again = await call('cancel_order', second)
    expect(again.isError).toBe(true)
    expect(again.text).toMatch(/already being cancelled/)
    expect(f.broker.transmits).toHaveLength(1)
  })

  it('a zero padded id is the same request, and is sent as the plain id', async () => {
    const { a } = group()
    const args = cancelArgs(`0${a}`)
    const { intentId } = (await call('cancel_order', args)).json
    expect((await call('cancel_order', { ...args, orderId: a })).json.intentId).toBe(intentId)
    expect(f.broker.transmits).toEqual([{ kind: 'cancel', account: 'A1', orderId: a }])
  })
})

describe('the action limit is decided where the send is claimed', () => {
  const two = () => [1, 2].map(() => f.broker.hold('A1').id)

  it('one action per minute after server restart', async () => {
    setup({ maxActionsPerMinute: 1 })
    const [a, b] = two()
    expect((await call('cancel_order', cancelArgs(a))).isError).toBe(false)
    f.engine = f.restart()
    agents = service()
    const r = await call('cancel_order', cancelArgs(b))
    expect(r.text).toMatch(/Rate limit/)
    expect(f.broker.transmits).toHaveLength(1)
  })

  it('one action per minute including preparation', async () => {
    setup({ maxActionsPerMinute: 1 })
    const [a, b] = two()
    const t0 = Date.now()
    // the first waits two seconds for its session token
    f.broker.prepare = async () => void setSystemTime(t0 + 2000)
    expect((await call('cancel_order', cancelArgs(a))).isError).toBe(false)
    f.broker.prepare = async () => {}
    setSystemTime(t0 + 60_100)
    const args = cancelArgs(b)
    expect((await call('cancel_order', args)).text).toMatch(/Rate limit/)
    expect(f.broker.transmits).toHaveLength(1)
    // held back, not refused for good: the same request goes out once the minute has passed
    setSystemTime(t0 + 122_100)
    expect((await call('cancel_order', args)).json.outcome).toBe('accepted')
    expect(f.broker.transmits).toHaveLength(2)
  })

  it('two servers race for the last slot: one send', async () => {
    setup({ maxActionsPerMinute: 1 })
    const [a, b] = two()
    const first = agents
    f.engine = f.restart()
    const second = service()
    const send = (s: AgentService, id: unknown) => read(s.handle(request('cancel_order', cancelArgs(id))))
    const out = await Promise.all([send(first, a), send(second, b)])
    expect(out.filter((r) => r.isError)).toHaveLength(1)
    expect(out.find((r) => r.isError)!.text).toMatch(/Rate limit/)
    expect(f.broker.transmits).toHaveLength(1)
  })

  it('sends in another environment do not use up this one', async () => {
    setup({ maxActionsPerMinute: 1 })
    const [a, b] = two()
    expect((await call('cancel_order', cancelArgs(a))).isError).toBe(false)
    f.store.db.exec("UPDATE intents SET env = 'sandbox'")
    f.engine = f.restart()
    agents = service()
    expect((await call('cancel_order', cancelArgs(b))).json.outcome).toBe('accepted')
  })

  it('a new token does not start a new minute', async () => {
    setup({ maxActionsPerMinute: 1 })
    const [a, b] = two()
    expect((await call('cancel_order', cancelArgs(a))).isError).toBe(false)
    f.engine = f.restart()
    agents = service()
    agents.regenerateToken(commit)
    expect((await call('cancel_order', cancelArgs(b))).text).toMatch(/Rate limit/)
    expect(f.broker.transmits).toHaveLength(1)
  })
})

describe('an approval that is decided always settles its call', () => {
  const noWrites = (fn: () => void) => {
    f.store.db.exec('PRAGMA query_only = 1')
    try {
      fn()
    } finally {
      f.store.db.exec('PRAGMA query_only = 0')
    }
  }
  const settled = (p: Promise<Result>) => Promise.race([p, Bun.sleep(1000).then(() => 'pending' as const)])

  it('approval decision with unavailable audit write', async () => {
    setup({ requireApproval: true })
    const held = f.broker.hold('A1')
    onAsk = (r) => noWrites(() => approvals.respond(owner, r.id, false))
    expect(await settled(call('cancel_order', cancelArgs(held.id)))).toMatchObject({ isError: true, text: expect.stringMatching(/rejected/) })
    expect(approvals.size).toBe(0)
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('an approval that cannot be recorded counts as rejected, and the device is told', async () => {
    setup({ requireApproval: true })
    const held = f.broker.hold('A1')
    let told = ''
    onAsk = (r) =>
      noWrites(() => {
        try {
          approvals.respond(owner, r.id, true)
        } catch (e) {
          told = (e as Error).message
        }
      })
    expect(await settled(call('cancel_order', cancelArgs(held.id)))).toMatchObject({ isError: true, text: expect.stringMatching(/rejected/) })
    expect(told).toMatch(/could not be recorded.*nothing was sent/)
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('the deadline settles it too', async () => {
    const broken = new ApprovalBroker(
      () => [{ connId: 1, deviceId: 'd', permissions: () => ['modify'], push: () => {} }],
      () => {
        throw new Error('disk full')
      },
      20
    )
    const p = broken.request({ title: 't', lines: [], permission: 'modify', intentId: 'i', accountNumber: 'A1', operation: 'cancel' }, 'SIMULATOR')
    expect(await Promise.race([p, Bun.sleep(1000).then(() => 'pending')])).toMatchObject({ approved: false })
  })
})

describe('everything that can change is decided again under the write lock', () => {
  /** Run `change` when a send reaches its claim: it was allowed a moment ago and now waits for SQLite. */
  function atLock(change: (id: string) => void) {
    const intents = f.engine.intents
    const claim = intents.claim.bind(intents)
    intents.claim = (id, authorize) => {
      intents.claim = claim
      change(id)
      return claim(id, authorize)
    }
  }
  /** Run it one step earlier, while the send still awaits its session token: the early check answers. */
  function beforeEarlyCheck(change: (id: string) => void, id: () => string) {
    f.broker.prepare = async () => {
      f.broker.prepare = async () => {}
      change(id())
    }
  }
  const ASK_AGE = 4900
  const market: OrderRequest = { orderType: 'Market', timeInForce: 'Day', legs: limitBuy('AAPL', 5).legs }
  const sentByAnother = (id: string) => f.store.db.query("UPDATE intents SET dispatch = 'dispatching', dispatched_at = ? WHERE id = ?").run(Date.now(), id)
  const other = (patch: Partial<AgentSettings>) => () => service().update(patch, commit)
  let spare: string

  const rows: { what: string; change(id: string): void; error: RegExp; only?: 'place'; order?: OrderRequest; key?: string }[] = [
    { what: 'the cap is lowered', change: other({ maxNotional: 100 }), error: /Net premium \$900\.00 is above the \$100\.00 cap/, only: 'place' },
    { what: 'the ask ages past five seconds', change: () => setSystemTime(Date.now() + 200), error: /No fresh ask for AAPL \(stale/, only: 'place', order: market },
    { what: 'the review expires', change: (id) => setSystemTime(f.engine.intents.get(id)!.expiresAt), error: /^expired: / },
    { what: 'agent access is turned off', change: other({ enabled: false }), error: /access was turned off or its token changed/ },
    { what: 'the token is replaced', change: () => service().regenerateToken(commit), error: /access was turned off or its token changed/ },
    { what: 'the permission is turned off', change: other({ permissions: { 'market:read': true, 'account:read': true, 'orders:read': true, 'orders:preview': true, 'orders:place': false, 'orders:modify': false } }), error: /agent permission is off/ },
    { what: 'the account is unticked', change: other({ accounts: ['B2'] }), error: /Account A1 is not enabled for agents/ },
    { what: 'the instrument type is unticked', change: other({ allowedInstrumentTypes: ['Future'] }), error: /may not trade Equity/ },
    { what: 'the approving device is revoked', change: () => f.store.revokeDevice(owner.id), error: /device that approved this was revoked/ },
    { what: 'the trade key that approved is reset', key: 'k1', change: () => f.store.setTradeKey(owner.id, null), error: /trade key .* changed/ },
    { what: 'the trade key that approved is replaced', key: 'k1', change: () => f.store.setTradeKey(owner.id, 'k2'), error: /trade key .* changed/ },
    { what: 'the approving device gets its first trade key', change: () => f.store.setTradeKey(owner.id, 'k1'), error: /trade key .* changed/ },
    { what: 'the approving device must sign from now on', change: () => f.store.requireTradeKey(owner.id), error: /trade key .* changed/ },
    { what: 'another process uses the last action', change: () => sentByAnother(spare), error: /Rate limit/ },
    { what: 'read-only is turned on', change: () => void (f.readOnly.on = true), error: /Read-only/ }
  ]

  /** Ready to send, as the owner allows it: `send` asks, is approved and goes out unless something changes. */
  async function ready(op: 'place' | 'cancel', order: OrderRequest = limitBuy('AAPL', 10, 90), key?: string) {
    setup({ requireApproval: true, maxActionsPerMinute: 1 })
    if (key) f.store.setTradeKey(owner.id, key)
    const now = Date.now()
    setSystemTime(now)
    f.quotes.get = () => {
      const ageMs = Date.now() - now + ASK_AGE
      return ageMs > 5000 ? { reason: 'stale', ageMs } : { price: 100, ageMs }
    }
    spare = (await preview()).intentId
    if (op === 'place') {
      const { intentId } = await preview(order)
      return { id: () => intentId, send: () => call('place_order', { intentId, accountNumber: 'A1' }) }
    }
    const held = f.broker.hold('A1', { 'underlying-symbol': 'MSFT' })
    return { id: () => f.engine.intents.list('mock').find((r) => r.operation === 'cancel')!.id, send: () => call('cancel_order', cancelArgs(held.id)) }
  }
  const text = (r: Result) => r.text.replace(/intent [\w-]{36}/, 'intent')

  for (const row of rows)
    for (const op of row.only ? [row.only] : (['place', 'cancel'] as const))
      it(`${op}: ${row.what}`, async () => {
        const early = await ready(op, row.order, row.key)
        beforeEarlyCheck(row.change, early.id)
        const expected = await early.send()
        expect(expected.text).toMatch(row.error)
        f.close()
        setSystemTime()

        const late = await ready(op, row.order, row.key)
        atLock(row.change)
        const r = await late.send()
        expect(r.isError).toBe(true)
        expect(text(r)).toBe(text(expected))
        expect(f.broker.transmits).toHaveLength(0)
        expect(f.engine.intents.get(late.id())?.dispatchedAt).toBeUndefined()
      })

  it.each(['place', 'cancel', 'market', 'signed'])('%s: nothing changes, one send', async (what) => {
    const { send } = await ready(what === 'cancel' ? 'cancel' : 'place', what === 'market' ? market : undefined, what === 'signed' ? 'k1' : undefined)
    let claims = 0
    atLock(() => claims++)
    expect((await send()).json.outcome).toBe('accepted')
    expect([claims, f.broker.transmits.length]).toEqual([1, 1])
  })

  it('sent by another process meanwhile: its stored result, not a second send', async () => {
    const { id, send } = await ready('place')
    atLock(sentByAnother)
    const r = await send()
    expect(r.json).toMatchObject({ intentId: id(), outcome: 'pending' })
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('a device learns the same: expired, or what another process did', async () => {
    setup()
    const me = device(owner.id)
    const review = async () => (await f.engine.preview(me, { accountNumber: 'A1', order: limitBuy() })).id
    const submit = (intentId: string) => f.engine.submit(me, { intentId, accountNumber: 'A1' })
    const sent = await review()
    atLock(sentByAnother)
    expect((await submit(sent)).outcome).toBe('pending')
    const late = await review()
    atLock((id) => setSystemTime(f.engine.intents.get(id)!.expiresAt))
    expect((await submit(late)).outcome).toBe('expired')
    expect(f.broker.transmits).toHaveLength(0)
  })

  it('sent by another process just as it is found expired: the stored result', async () => {
    setup()
    const me = device(owner.id)
    const { id, expiresAt } = await f.engine.preview(me, { accountNumber: 'A1', order: limitBuy() })
    setSystemTime(expiresAt)
    const intents = f.engine.intents
    const setReview = intents.setReview.bind(intents)
    intents.setReview = (...args) => {
      sentByAnother(id)
      return setReview(...args)
    }
    expect(f.engine.get(me, id).outcome).toBe('pending')
  })
})

describe('an agent bracket goes out only on a position with every known fill', () => {
  const args = { accountNumber: 'A1', bracket: { entry: limitBuy('AAPL', 5, 100), takeProfit: 110, exitTif: 'GTC' } }
  /** the server hears of a fill; the position it holds does not show it yet */
  const fill = () => f.engine.onOrders('A1', [mapOrder(rawOrder({ status: 'Filled', legs: [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '1', 'remaining-quantity': '0', action: 'Buy to Open', fills: [{ quantity: '1', 'fill-price': '1' }] }] }))])

  it('refuses the preview while the position is behind', async () => {
    setup()
    fill()
    f.broker.positions = async () => [{ accountNumber: 'A1', symbol: 'AAPL', quantity: 1 } as Position]
    const p = await call('preview_order', args)
    expect(p.isError).toBe(true)
    expect(p.text).toMatch(/AAPL position .* catching up/)
  })

  it('refuses the send after a fill, also one heard of while the owner approves', async () => {
    setup({ requireApproval: true })
    const answer = onAsk
    onAsk = (r) => {
      fill()
      answer(r)
    }
    const p = await call('preview_order', args)
    const r = await call('place_order', { intentId: p.json.intentId, accountNumber: 'A1' })
    expect(r.text).toMatch(/^refused: .*AAPL filled since the review/)
    expect(f.broker.transmits).toHaveLength(0)
  })
})

describe('what an approval shows', () => {
  const leg = (action: string, quantity: string, left = quantity, symbol = 'AAPL', type = 'Equity') => ({ 'instrument-type': type, symbol, quantity, 'remaining-quantity': left, action, fills: [] })
  const exit = (tag: string, over: object) => ({ 'complex-order-id': 88, 'complex-order-tag': tag, 'time-in-force': 'GTC', 'price-effect': 'Credit', legs: [leg('Sell to Close', '10')], ...over })
  const stop = { 'order-type': 'Stop', price: undefined, 'price-effect': undefined, 'stop-trigger': '95.0' }
  /** the orders tastytrade holds (the first is cancelled, or its whole group), and the line of each open one after its id */
  const targets: [string, Record<string, unknown>[], string[]][] = [
    ['a limit', [{ price: '12.345' }], ['Buy to Open 1 AAPL · Limit $12.345 debit, Day · Live']],
    ['a stop', [{ ...stop, legs: [leg('Sell to Close', '10')] }], ['Sell to Close 10 AAPL · Stop, trigger $95.00, Day · Live']],
    ['a stop-limit', [{ 'order-type': 'Stop Limit', price: '12.32', 'stop-trigger': '12.34', 'time-in-force': 'GTC' }], ['Buy to Open 1 AAPL · Stop Limit $12.32 debit, trigger $12.34, GTC · Live']],
    ['a market order', [{ 'order-type': 'Market', price: undefined, 'price-effect': undefined, status: 'Received' }], ['Buy to Open 1 AAPL · Market, Day · Received']],
    ['a GTD order', [{ 'time-in-force': 'GTD', 'gtc-date': '2030-01-15' }], ['Buy to Open 1 AAPL · Limit $1.00 debit, GTD until 2030-01-15 · Live']],
    ['several legs', [{ 'price-effect': 'Credit', legs: [leg('Buy to Open', '2', '2', 'AAPL  300118C00100000', 'Equity Option'), leg('Sell to Open', '2', '2', 'AAPL  300118C00110000', 'Equity Option')] }], ['Buy to Open 2 AAPL 01/18/30 100C / Sell to Open 2 AAPL 01/18/30 110C · Limit $1.00 credit, Day · Live']],
    ['a partly filled order', [{ legs: [leg('Buy to Open', '10', '4')] }], ['Buy to Open 4 of 10 AAPL remaining · Limit $1.00 debit, Day · Live']],
    ['a price tastytrade left out', [{ price: undefined }], ['Buy to Open 1 AAPL · Limit (price unknown) debit, Day · Live']],
    [
      'a bracket not entered yet',
      [exit('OTOCO::trigger-order', { 'time-in-force': 'Day', 'price-effect': 'Debit', legs: [leg('Buy to Open', '10')] }), exit('OTOCO::order', { price: '110', status: 'Contingent' }), exit('OTOCO::order', { ...stop, status: 'Contingent' })],
      ['entry of OTOCO 88: Buy to Open 10 AAPL · Limit $1.00 debit, Day · Live', 'take profit of OTOCO 88: Sell to Close 10 AAPL · Limit $110.00 credit, GTC · Contingent', 'stop loss of OTOCO 88: Sell to Close 10 AAPL · Stop, trigger $95.00, GTC · Contingent']
    ],
    [
      'an OCO, one of it filled in part',
      [exit('OCO::order', { price: '110', legs: [leg('Sell to Close', '10', '7')] }), exit('OCO::order', { ...stop, 'order-type': 'Stop Limit', price: '94.5' })],
      ['take profit of OCO 88: Sell to Close 7 of 10 AAPL remaining · Limit $110.00 credit, GTC · Live', 'stop loss of OCO 88: Sell to Close 10 AAPL · Stop Limit $94.50, trigger $95.00, GTC · Live']
    ],
    [
      'orders tastytrade gave no action for',
      [exit('OCO::order', { price: '110', legs: [leg(undefined!, '10')] }), exit('OCO::order', { ...stop, legs: [leg('', '10')] })],
      ['part of OCO 88: (action unknown) 10 AAPL · Limit $110.00 credit, GTC · Live', 'part of OCO 88: (action unknown) 10 AAPL · Stop, trigger $95.00, GTC · Live']
    ],
    [
      'futures exits, the entry filled',
      [exit('OTOCO::trigger-order', { ...FUTURE, status: 'Filled' }), exit('OTOCO::order', { ...FUTURE, price: '5000' }), exit('OTOCO::order', { ...FUTURE, ...stop })],
      ['take profit of OTOCO 88: Sell 1 /ESZ6 · Limit $5,000.00 credit, GTC · Live', 'stop loss of OTOCO 88: Sell 1 /ESZ6 · Stop, trigger $95.00, GTC · Live']
    ]
  ]
  for (const [name, held, words] of targets)
    it(`a cancel of ${name} says all of it, to a device and to who approves it for an agent`, async () => {
      setup({ requireApproval: true, allowedInstrumentTypes: ['Equity', 'Equity Option', 'Future'] })
      const raws = held.map((o) => f.broker.hold('A1', o))
      const open = raws.filter((o) => o.status !== 'Filled')
      const lines = open.map((o, i) => `#${o.id} ${words[i]}`)
      const group = held.length > 1
      const entered = raws.filter((o) => !open.includes(o)).map((o) => `The entry #${o.id} filled 1 of 1: after this cancel that position is without these exits`)
      const summary = [group ? `Cancel complex order 88: ${open.length} open orders` : `Cancel order #${raws[0].id}`, ...lines, ...entered, 'Account A1']
      const target = { accountNumber: 'A1', ...(group ? { complexOrderId: '88' } : { orderId: String(raws[0].id) }) }
      expect((await f.engine.prepareCancel(device('phone'), target)).summary).toEqual(summary)
      const r = await call('cancel_order', { ...target, requestId: `req-${String(++key).padStart(8, '0')}` })
      expect(r.text).not.toContain('rejected')
      expect(asked[0].lines).toEqual(summary)
      // one order of the group says what it is there, too
      if (group) expect((await f.engine.prepareCancel(device('phone'), { accountNumber: 'A1', orderId: String(open[0].id) })).summary).toEqual([`Cancel order #${open[0].id}`, lines[0], ...entered.map((l) => l.replace('these exits', 'this exit')), 'Account A1'])
    })

  it("the review's warnings are among the lines that are approved", async () => {
    setup({ requireApproval: true })
    f.broker.dryRunResult = { ...f.broker.dryRunResult, warnings: [{ code: 'tif_next_valid_sesssion', message: 'Your order will begin working during next valid session.' }] }
    const i = await preview()
    await call('place_order', { accountNumber: 'A1', intentId: i.intentId })
    expect(asked[0].lines).toContain('Warning: Your order will begin working during next valid session.')
  })
})

describe('an agent reaches no type it may not trade through the group of an order', () => {
  for (const [after, first] of [['a complete one', 2], ['one without its other leg', 1]] as const)
    it(`a cancel of an order whose last report, after ${after}, leaves out its instrument type, also when that is known`, async () => {
      setup()
      const leg = { 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '1', 'remaining-quantity': '1', action: 'Buy to Open' }
      const target = f.broker.hold('A1', { legs: [leg, { ...leg, symbol: 'MSFT' }] })
      const store = new AccountStore('A1', null as never, null as never, () => [], () => {})
      store.fills = f.engine.orderBook('A1')
      f.broker.stores.set('A1', store as never)
      store.fills.raise(mapOrder(target)) // its legs are known, as of an order this server sent
      const [a, b] = target.legs
      for (const legs of [[a, b].slice(0, first), [{ ...a, 'instrument-type': undefined }, b]]) store.observeOrder(mapOrder(Object.assign(target, { 'updated-at': target['updated-at'] + 10, legs })))
      expect(store.snapshot().orders[0]!.legs[0]!.instrumentType).toBe('Equity')
      const r = await call('cancel_order', cancelArgs(String(target.id)))
      expect(r.text).toMatch(/unknown instrument/i)
      expect(f.broker.transmits).toHaveLength(0)
      store.dispose()
    })

  for (const operation of ['cancel', 'change'] as const)
    for (const [what, type, why] of [['no group', undefined, undefined], ['a group with a Future', FUTURE, /one of type Future/], ['a group with a stock', {}, /changed since the review.* part of complex order 9/i]] as const)
      it(`a ${operation}; just before it goes out the order turns out to be in ${what}: ${why ? 'refused' : 'sent'}`, async () => {
        setup()
        const target = f.broker.hold('A1')
        const id = String(target.id)
        const p = operation === 'change' && (await call('preview_replace', { accountNumber: 'A1', orderId: id, orderType: 'Limit', timeInForce: 'Day', price: 1.1 }))
        f.broker.prepare = async () => {
          if (!type) return
          Object.assign(target, { 'complex-order-id': 9, 'updated-at': target['updated-at'] + 10 })
          const news = [target, rawOrder({ ...type, 'complex-order-id': 9 })].map(mapOrder)
          f.engine.onOrders('A1', news)
          for (const o of news) f.broker.store('A1').observeOrder(o)
        }
        const r = await (p ? call('replace_order', { intentId: p.json.intentId, accountNumber: 'A1' }) : call('cancel_order', cancelArgs(id)))
        if (why) expect(r.text).toMatch(why)
        expect(f.broker.transmits).toHaveLength(why ? 0 : 1)
      })

  it('a change of an order whose group has a type it may not trade is refused at the review', async () => {
    setup()
    const target = f.broker.hold('A1', { 'complex-order-id': 9 })
    f.broker.hold('A1', { ...FUTURE, 'complex-order-id': 9 })
    const p = await call('preview_replace', { accountNumber: 'A1', orderId: String(target.id), orderType: 'Limit', timeInForce: 'Day', price: 1.1 })
    const r = p.isError ? p : await call('replace_order', { intentId: p.json.intentId, accountNumber: 'A1' })
    expect(r.text).toMatch(/Future/)
    expect(f.broker.transmits).toHaveLength(0)
  })
})

describe('an agent cancels exactly the orders the owner approved', () => {
  for (const moment of ['before', 'after', undefined] as const)
    it(moment ? `an exit replaced ${moment} the answer to the last read: nothing is sent` : 'nothing replaced: it is sent', async () => {
      setup({ requireApproval: true })
      const { broker } = f
      const exit = (over: Record<string, unknown>) =>
        broker.hold('A1', { 'complex-order-id': 88, 'complex-order-tag': 'OTOCO::order', 'price-effect': 'Credit', legs: [{ 'instrument-type': 'Equity', symbol: 'AAPL', action: 'Sell to Close', quantity: '1', 'remaining-quantity': '1' }], ...over })
      exit({})
      const stop = exit({ 'order-type': 'Stop', price: undefined, 'stop-trigger': '0.90' })
      const replace = () => {
        Object.assign(stop, { status: 'Cancelled', 'updated-at': stop['updated-at'] + 10 })
        f.engine.onOrders('A1', [mapOrder(exit({ 'order-type': 'Stop', price: undefined, 'stop-trigger': '0.95', 'replaces-order-id': stop.id }))])
      }
      const get = broker.getComplexOrder.bind(broker)
      let reads = 0
      broker.getComplexOrder = async (...args) => {
        const last = ++reads === 2
        if (last && moment === 'before') replace()
        const answer = await get(...args)
        if (last && moment === 'after') replace()
        return answer
      }
      const r = await call('cancel_order', cancelArgs(0, { orderId: undefined, complexOrderId: '88' }))
      expect(asked).toHaveLength(1)
      if (moment) expect(r.text).toMatch(/Changed since the review: #\d+ stop loss of [^;]*trigger \$0\.95/)
      expect(broker.transmits).toHaveLength(moment ? 0 : 1)
    })
})

describe('an order that can fill at the market is valued there, on a fresh quote only', () => {
  const sellAt = (price: number, quantity = 10): OrderRequest => ({ ...limitBuy('AAPL', quantity, price), priceEffect: 'Credit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity, action: 'Sell to Open' }] })
  const place = (intentId: string) => call('place_order', { intentId, accountNumber: 'A1' })

  it('without one a sell is refused and says what to do; its review stays good; a buy at a limit needs none', async () => {
    setup()
    const p = await preview(sellAt(5))
    expect(p.agentLimits).toMatchObject({ ok: false, reason: expect.stringMatching(/No fresh bid for AAPL \(missing\).*cannot be valued\. Try again while the market quotes it/) })
    f.quotes.set('AAPL:bid', { reason: 'stale', ageMs: 30_000 })
    expect((await place(p.intentId)).text).toMatch(/No fresh bid for AAPL \(stale, 30 s old\)/)
    expect(f.broker.transmits).toHaveLength(0)
    f.quotes.set('AAPL:bid', { price: 4, ageMs: 10 })
    expect((await place(p.intentId)).json.outcome).toBe('accepted')
    expect((await preview(limitBuy('MSFT', 10, 5))).agentLimits).toMatchObject({ ok: true, netPremium: 50 })
  })

  it('a quote the feed gave no exchange time counts from when it arrived, but not for a market order', async () => {
    setup()
    f.quotes.set('AAPL:bid', { reason: 'no_timestamp', arrived: { price: 4, ageMs: 10 } })
    const p = await preview(sellAt(5))
    expect(p.agentLimits).toMatchObject({ ok: true, netPremium: 50 })
    expect((await place(p.intentId)).json.outcome).toBe('accepted')
    f.quotes.set('AAPL:bid', { reason: 'no_timestamp', arrived: { price: 200, ageMs: 10 } })
    expect((await preview(sellAt(5))).agentLimits).toMatchObject({ ok: false, reason: expect.stringMatching(/Net premium \$2000\.00 is above the \$1000\.00 cap/) })
    // arrived too long ago, or from a crossed book: the feed says nothing usable
    f.quotes.set('AAPL:bid', { reason: 'no_timestamp' })
    expect((await preview(sellAt(5))).agentLimits.reason).toMatch(/No fresh bid for AAPL \(no_timestamp\)/)
    f.quotes.set('AAPL:ask', { reason: 'no_timestamp', arrived: { price: 4, ageMs: 10 } })
    const market = await preview({ orderType: 'Market', timeInForce: 'Day', legs: limitBuy('AAPL', 5).legs })
    expect(market.agentLimits.reason).toMatch(/No fresh ask for AAPL \(no_timestamp\); a market order cannot be valued/)
    expect(f.broker.transmits).toHaveLength(1)
  })

  for (const [what, quote, why] of [
    ['goes stale', { reason: 'stale', ageMs: 9000 }, /No fresh bid for AAPL/],
    ['rises above the cap', { price: 200, ageMs: 10 }, /Net premium \$2000\.00 is above the \$1000\.00 cap/]
  ] as const)
    it(`a bid that ${what} while the owner approves sends nothing`, async () => {
      setup({ requireApproval: true })
      f.quotes.set('AAPL:bid', { price: 4, ageMs: 10 })
      const p = await preview(sellAt(5))
      onAsk = (r) => {
        f.quotes.set('AAPL:bid', quote)
        approvals.respond(owner, r.id, true, f.store.device(owner.id)?.tradeKeyPublic)
      }
      const r = await place(p.intentId)
      expect(asked).toHaveLength(1)
      expect(r.isError).toBe(true)
      expect(r.text).toMatch(why)
      expect(f.broker.transmits).toHaveLength(0)
    })
})

describe('a request for approval that nobody answers', () => {
  it('frees its place when it times out', async () => {
    setup({ requireApproval: true })
    approvals = new ApprovalBroker(() => [owner], undefined, 300)
    agents = service()
    const answering = onAsk
    onAsk = () => {}
    const ids: string[] = []
    for (let i = 0; i < 4; i++) ids.push((await preview()).intentId)
    const place = (intentId: string) => call('place_order', { intentId, accountNumber: 'A1' })
    const waiting = ids.slice(0, 3).map(place)
    await until(() => asked.length === 3)
    expect((await place(ids[3])).text).toMatch(/Too many requests are waiting for the owner's approval/)
    for (const w of waiting) expect((await w).text).toMatch(/nobody answered in time/)
    expect(approvals.size).toBe(0)
    onAsk = answering
    expect((await place(ids[3])).json.outcome).toBe('accepted')
    expect(f.broker.transmits).toHaveLength(1)
  })
})

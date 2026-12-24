import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { AgentApproval, AgentSettings } from '@tasty-desk/core/types'
import { newClient, pairClient, startServer, waitFor, type Harness, type TestClient } from './helpers'

// An agent cannot bury the owner in approval requests: a simulator server, a
// paired Mac that is asked, and an agent calling /mcp over HTTP. Each test has
// its own server, so that one minute's requests do not count in the next.

const A1 = '5WT00001'
const OPEN = 3
const ALL_ON = { 'market:read': true, 'account:read': true, 'orders:read': true, 'orders:preview': true, 'orders:place': true, 'orders:modify': true }

let h: Harness
let owner: TestClient
let token: string
let asked: AgentApproval[]
let done: string[]

beforeEach(async () => {
  h = await startServer({ limits: { authPerMinute: 1000, orderActionsPerMinute: 1000 } })
  await waitFor(() => h.server.session.status.api === 'connected', 10_000, 'simulator brokerage')
  owner = await pairClient(h, ['read', 'preview', 'trade', 'modify', 'admin'])
  listen(owner)
  await settings({ enabled: true, accounts: [A1], permissions: ALL_ON, maxActionsPerMinute: 60 })
  token = (await owner.client.call('agent.token')).token
})
afterEach(async () => {
  owner?.client.close()
  await h?.close()
})

/** Whoever is asked now: every request it is shown, and every one it is told has ended. */
function listen(t: TestClient) {
  asked = []
  done = []
  t.client.on('approval', (a) => asked.push(a))
  t.client.on('approvalDone', (d) => done.push(d.id))
}
const settings = (patch: Partial<AgentSettings>) => owner.client.call('agent.update', { patch })
const answer = (a: AgentApproval, approved: boolean) => owner.client.call('approvals.respond', { id: a.id, approved })

interface Answer {
  isError: boolean
  text: string
  // biome-ignore lint: test JSON
  json: any
}
async function tool(name: string, args: unknown, signal?: AbortSignal): Promise<Answer> {
  const res = await fetch(`${h.url}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    signal
  })
  const { result } = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } }
  const text = result.content[0].text
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    /* an error text */
  }
  return { isError: !!result.isError, text, json }
}

/** `n` reviewed orders of one share at $1, far below the market: nothing fills. */
async function reviewed(n: number): Promise<string[]> {
  const order = { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] }
  const ids: string[] = []
  for (let i = 0; i < n; i++) ids.push((await tool('preview_order', { accountNumber: A1, order })).json.intentId)
  return ids
}
const place = (intentId: string, signal?: AbortSignal) => tool('place_order', { intentId, accountNumber: A1 }, signal)
const sent = () => h.server.session.sim!.mutations.length
/** Ask for `n` orders at once and wait until the owner sees them. */
async function open(n: number) {
  const from = asked.length
  const calls = (await reviewed(n)).map((id) => place(id))
  await waitFor(() => asked.length === from + n, 5000, `${n} requests`)
  return { calls, shown: asked.slice(from) }
}
/** Take every place, and see that there is no other. */
async function fill() {
  const all = await open(OPEN)
  const [extra] = await reviewed(1)
  expect((await place(extra)).text).toMatch(/Too many requests are waiting/)
  return all
}

describe('an agent has only a few requests waiting for the owner at once', () => {
  it('20 orders at once: 3 are shown, the others are refused at once and say why, and can be asked again later', async () => {
    const ids = await reviewed(20)
    const calls = ids.map((id) => ({ id, answer: place(id), settled: false }))
    for (const c of calls) void c.answer.then(() => (c.settled = true))
    await waitFor(() => calls.filter((c) => c.settled).length >= 20 - OPEN, 5000, 'the refusals')
    await new Promise((r) => setTimeout(r, 200))
    expect(asked).toHaveLength(OPEN)
    const refused = calls.filter((c) => c.settled)
    expect(refused).toHaveLength(20 - OPEN)
    for (const c of refused) {
      const r = await c.answer
      expect(r.isError).toBe(true)
      expect(r.text).toMatch(/Too many requests are waiting for the owner's approval \(3 at most\)/)
    }
    expect(sent()).toBe(0)
    // One answered: its place is free, for an order that was refused before.
    await answer(asked[0], true)
    const approved = await calls.find((c) => c.id === asked[0].intentId)!.answer
    expect(approved.json.outcome).toBe('accepted')
    const again = place(refused[0].id)
    await waitFor(() => asked.length === OPEN + 1, 5000, 'the next request')
    expect(asked[OPEN].intentId).toBe(refused[0].id)
    // Full again.
    expect((await place(refused[1].id)).text).toMatch(/Too many requests are waiting/)
    for (const a of asked.slice(1)) await answer(a, false)
    expect((await again).isError).toBe(true)
    expect(sent()).toBe(1)
  })

  it('a call repeated for an order that is already waiting joins it, and takes no place', async () => {
    const { calls, shown } = await open(OPEN - 1)
    const repeat = place(shown[0].intentId!)
    const { calls: more } = await open(1)
    expect(asked).toHaveLength(OPEN)
    for (const a of asked) await answer(a, false)
    for (const c of [...calls, repeat, ...more]) expect((await c).text).toMatch(/rejected/)
  })
})

describe('asking counts in the limit per minute', () => {
  it('no more requests a minute than actions, however they are answered', async () => {
    await settings({ maxActionsPerMinute: 4 })
    const ids = await reviewed(6)
    for (let i = 0; i < 4; i++) {
      const call = place(ids[i])
      await waitFor(() => asked.length === i + 1, 5000, 'the request')
      await answer(asked[i], false)
      expect((await call).text).toMatch(/rejected/)
    }
    for (const id of ids.slice(4)) {
      const r = await place(id)
      expect(r.isError).toBe(true)
      expect(r.text).toMatch(/Rate limit for agent order actions reached: asking for approval counts too/)
    }
    expect(asked).toHaveLength(4)
    expect(sent()).toBe(0)
  })
})

describe('a request that ends frees its place', () => {
  it('when the agent goes away', async () => {
    const aborts = [0, 1, 2].map(() => new AbortController())
    const ids = await reviewed(OPEN)
    const calls = ids.map((id, i) => place(id, aborts[i].signal).catch(() => 'gone'))
    await waitFor(() => asked.length === OPEN, 5000, 'the requests')
    expect((await place((await reviewed(1))[0])).text).toMatch(/Too many requests are waiting/)
    for (const a of aborts) a.abort()
    expect(await Promise.all(calls)).toEqual(['gone', 'gone', 'gone'])
    await waitFor(() => done.length === OPEN, 5000, 'the requests withdrawn')
    const { shown } = await open(OPEN)
    for (const a of shown) await answer(a, false)
  })

  it('when the only device that was asked disconnects, or is revoked', async () => {
    const admin = await pairClient(h, ['read', 'admin'])
    const first = await fill()
    owner.client.close()
    for (const c of first.calls) expect((await c).text).toMatch(/rejected/)
    owner = await pairClient(h, ['read', 'preview', 'trade', 'modify', 'admin'])
    listen(owner)
    const second = await fill()
    await admin.client.call('devices.revoke', { deviceId: owner.deviceId })
    for (const c of second.calls) expect((await c).text).toMatch(/rejected/)
    owner = await pairClient(h, ['read', 'preview', 'trade', 'modify', 'admin'])
    listen(owner)
    const third = await open(OPEN)
    for (const a of third.shown) await answer(a, false)
    admin.client.close()
  })

  it('when agent access is turned off and on again', async () => {
    const { calls } = await fill()
    await settings({ enabled: false })
    for (const c of calls) expect((await c).isError).toBe(true)
    await settings({ enabled: true })
    const { shown } = await open(OPEN)
    for (const a of shown) await answer(a, false)
  })

  it('when the server restarts', async () => {
    const { calls } = await fill()
    for (const c of calls) void c.catch(() => {})
    owner.client.close()
    await h.restart()
    await waitFor(() => h.server.session.status.api === 'connected', 10_000, 'simulator brokerage')
    owner = { ...owner, client: newClient(h.url, owner.signer, owner.deviceId) }
    owner.client.connect()
    await waitFor(() => owner.client.state === 'ready', 5000, 'the Mac connected again')
    listen(owner)
    const { shown } = await open(OPEN)
    for (const a of shown) await answer(a, false)
  })
})

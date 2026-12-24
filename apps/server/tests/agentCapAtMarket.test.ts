import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import type { AgentApproval, AgentSettings, OrderRequest } from '@tasty-desk/core/types'
import { pairClient, startServer, waitFor, type Harness, type TestClient } from './helpers'

// The cap on an agent's order holds for what the order fills at, not only for
// the price written on it: a simulator server, a paired Mac, and an agent
// calling /mcp over HTTP. Nobody streams AAPL here, as when no app shows it.

const A1 = '5WT00001'
const CAP = 1000
const ALL_ON = { 'market:read': true, 'account:read': true, 'orders:read': true, 'orders:preview': true, 'orders:place': true, 'orders:modify': true }

let h: Harness
let owner: TestClient
let token: string

beforeAll(async () => {
  h = await startServer({ limits: { authPerMinute: 1000, orderActionsPerMinute: 1000 } })
  await waitFor(() => h.server.session.status.api === 'connected', 10_000, 'simulator brokerage')
  owner = await pairClient(h, ['read', 'preview', 'trade', 'modify', 'admin'])
  await settings({ enabled: true, accounts: [A1], permissions: ALL_ON, requireApproval: false, maxNotional: CAP, maxActionsPerMinute: 60, allowedInstrumentTypes: ['Equity', 'Equity Option'] })
  token = (await owner.client.call('agent.token')).token
})
afterAll(async () => {
  owner?.client.close()
  await h?.close()
})

const settings = (patch: Partial<AgentSettings>) => owner.client.call('agent.update', { patch })

interface Answer {
  isError: boolean
  text: string
  // biome-ignore lint: test JSON
  json: any
}
async function tool(name: string, args: unknown): Promise<Answer> {
  const res = await fetch(`${h.url}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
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

const equity = (action: OrderRequest['legs'][number]['action'], quantity: number, rest: Partial<OrderRequest>): OrderRequest => ({
  orderType: 'Limit',
  timeInForce: 'Day',
  ...rest,
  legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity, action }]
})
const sell = (quantity: number, price: number, action: 'Sell to Open' | 'Sell to Close' = 'Sell to Open') => equity(action, quantity, { price, priceEffect: 'Credit' })
const buy = (quantity: number, price: number) => equity('Buy to Open', quantity, { price, priceEffect: 'Debit' })

/** every order, change and cancel the simulated tastytrade was sent */
const sent = () => h.server.session.sim!.mutations.length
const aapl = async () => (await tool('get_quotes', { symbols: ['AAPL'] })).json[0] as { bid: number; ask: number }

/** Review it, then try to send it: what the review said of the cap, and what the send answered. */
async function attempt(order: OrderRequest) {
  // A review is refused while a fill of the symbol is still arriving: ask again.
  const review = await waitFor(async () => {
    const r = await tool('preview_order', { accountNumber: A1, order })
    return !r.isError && r
  }, 5000, 'the review')
  const before = sent()
  const send = await tool('place_order', { intentId: review.json.intentId, accountNumber: A1 })
  return { limits: review.json.agentLimits as { ok: boolean; netPremium?: number; reason?: string }, send, sent: sent() - before }
}

function expectRefused(r: Awaited<ReturnType<typeof attempt>>) {
  expect(r.limits.ok).toBe(false)
  expect(r.limits.reason).toMatch(/above the \$1000\.00 cap/)
  expect(r.send.isError).toBe(true)
  expect(r.send.text).toMatch(/above the \$1000\.00 cap/)
  expect(r.sent).toBe(0)
}

describe('the cap holds for what an order fills at', () => {
  it('a sell written far below the market is worth the bid, not the price on it', async () => {
    expectRefused(await attempt(sell(5000, 0.01)))
  })

  it('the same for a sell that closes a position', async () => {
    const bought = await owner.client.preview({ accountNumber: A1, order: equity('Buy to Open', 100, { orderType: 'Market' }) })
    expect((await owner.client.submitIntent({ intentId: bought.id, accountNumber: A1 })).outcome).toBe('accepted')
    expectRefused(await attempt(sell(100, 0.01, 'Sell to Close')))
  })

  it('a buy stop whose trigger is below the market is worth the ask', async () => {
    expectRefused(await attempt(equity('Buy to Open', 5000, { orderType: 'Stop', stopTrigger: 0.01 })))
  })

  it("a change of the owner's resting sell to a price below the market is refused, with only Change and cancel on", async () => {
    // A review is refused while the fill of the test before is still arriving: ask again.
    const resting = await waitFor(() => owner.client.preview({ accountNumber: A1, order: sell(100, 900) }).catch(() => undefined), 5000, "the owner's review")
    const placed = await owner.client.submitIntent({ intentId: resting.id, accountNumber: A1 })
    const orderId = placed.broker?.orderId
    expect(orderId).toBeTruthy()
    await settings({ permissions: { ...ALL_ON, 'orders:place': false } })
    try {
      const review = await tool('preview_replace', { accountNumber: A1, orderId, orderType: 'Limit', timeInForce: 'Day', price: 0.01, priceEffect: 'Credit' })
      expect(review.isError).toBe(false)
      expect(review.json.agentLimits.ok).toBe(false)
      expect(review.json.agentLimits.reason).toMatch(/above the \$1000\.00 cap/)
      const before = sent()
      const send = await tool('replace_order', { intentId: review.json.intentId, accountNumber: A1 })
      expect(send.isError).toBe(true)
      expect(send.text).toMatch(/above the \$1000\.00 cap/)
      expect(sent()).toBe(before)
      const order = (await tool('get_orders', { accountNumber: A1 })).json.find((o: { id: string }) => String(o.id) === String(orderId))
      expect(order).toMatchObject({ price: 900, status: 'Live' })
    } finally {
      await settings({ permissions: ALL_ON })
    }
  })

  it('a spread written for a cent is worth what its legs bring at the market', async () => {
    const { expirations } = (await tool('get_option_chain', { symbol: 'AAPL' })).json
    const exp = expirations.find((e: { dte: number }) => e.dte > 20) ?? expirations.at(-1)
    const { strikes } = (await tool('get_option_chain', { symbol: 'AAPL', expiration: exp.date, strikes: 15 })).json
    const [low, high] = [strikes[0].call, strikes.at(-1).call]
    expect(low.bid - high.ask).toBeGreaterThan(CAP / 100)
    const legs: OrderRequest['legs'] = [
      { instrumentType: 'Equity Option', symbol: low.symbol, quantity: 1, action: 'Sell to Open' },
      { instrumentType: 'Equity Option', symbol: high.symbol, quantity: 1, action: 'Buy to Open' }
    ]
    for (const priceEffect of ['Credit', 'Debit'] as const) expectRefused(await attempt({ orderType: 'Limit', timeInForce: 'Day', price: 0.01, priceEffect, legs }))
  })

  it("a short bracket's stop-loss below the market is worth the ask, whatever its entry brings", async () => {
    interface Quoted {
      symbol: string
      bid: number
      ask: number
    }
    const { expirations } = (await tool('get_option_chain', { symbol: 'AAPL' })).json
    const options = async (): Promise<Quoted[]> => {
      const chains = await Promise.all(expirations.slice(0, 4).map((e: { date: string }) => tool('get_option_chain', { symbol: 'AAPL', expiration: e.date, strikes: 15 })))
      return chains.flatMap((c) => c.json.strikes.flatMap((s: { call: Quoted; put: Quoted }) => [s.call, s.put]))
    }
    // As many as the cap allows at the bid: the same number costs more than the cap at the ask.
    const quantity = (o: Quoted) => Math.floor(CAP / (o.bid * 100))
    const atAsk = (o: Quoted) => quantity(o) * o.ask * 100
    const tried = new Set<string>()
    for (let i = 0; ; i++) {
      const [o] = (await options()).filter((x) => x.bid >= 0.02 && !tried.has(x.symbol) && atAsk(x) > CAP * 1.1).sort((x, y) => atAsk(y) - atAsk(x))
      expect(o).toBeTruthy()
      tried.add(o.symbol)
      const entry: OrderRequest = { orderType: 'Limit', timeInForce: 'Day', price: 0.01, priceEffect: 'Credit', legs: [{ instrumentType: 'Equity Option', symbol: o.symbol, quantity: quantity(o), action: 'Sell to Open' }] }
      const before = sent()
      const review = await tool('preview_order', { accountNumber: A1, bracket: { entry, stopLoss: 0.02, exitTif: 'GTC' } })
      const send = await tool('place_order', { intentId: review.json.intentId, accountNumber: A1 })
      // A quote that moved under the attempt proves nothing: take another option.
      const now = (await options()).find((x) => x.symbol === o.symbol)
      if (i < 4 && (now?.bid !== o.bid || now?.ask !== o.ask)) continue
      expect(review.json.agentLimits).toMatchObject({ ok: false, reason: expect.stringMatching(/above the \$1000\.00 cap/) })
      expect(send.isError).toBe(true)
      expect(send.text).toMatch(/above the \$1000\.00 cap/)
      expect(sent()).toBe(before)
      break
    }
  })

  it('the approval shows the owner the value at the market', async () => {
    const asked: AgentApproval[] = []
    const off = owner.client.on('approval', (a) => asked.push(a))
    await settings({ requireApproval: true })
    try {
      const { bid } = await aapl()
      const review = await tool('preview_order', { accountNumber: A1, order: sell(2, 0.01) })
      const send = tool('place_order', { intentId: review.json.intentId, accountNumber: A1 })
      const card = await waitFor(() => asked[0], 5000, 'the approval')
      const line = card.lines.find((l) => l.startsWith('Net premium about '))
      const shown = Number(line?.replace(/[^0-9.]/g, ''))
      expect(shown).toBeGreaterThan(2 * bid * 0.98)
      expect(shown).toBeLessThan(2 * bid * 1.02)
      await owner.client.call('approvals.respond', { id: card.id, approved: false })
      expect((await send).isError).toBe(true)
    } finally {
      off?.()
      await settings({ requireApproval: false })
    }
  })
})

describe('orders that cannot fill beyond the price on them are valued as before', () => {
  it('a buy limit below the market at its limit, a sell above the market at its price, a sell stop at its trigger', async () => {
    const { bid } = await aapl()
    expect(bid).toBeGreaterThan(100)
    // $1,000 of bids far below the market: they can never cost more.
    const low = await attempt(buy(1000, 1))
    expect(low.limits).toMatchObject({ ok: true, netPremium: 1000 })
    expect(low.send.isError).toBe(false)
    // A sell resting above the market brings its price when it fills.
    const high = await attempt(sell(1, 900))
    expect(high.limits).toMatchObject({ ok: true, netPremium: 900 })
    expect(high.send.isError).toBe(false)
    expectRefused(await attempt(sell(2, 900)))
    // A sell stop fills at or below its trigger.
    const stop = await tool('preview_order', { accountNumber: A1, order: equity('Sell to Open', 10, { orderType: 'Stop', stopTrigger: 90 }) })
    expect(stop.json.agentLimits).toMatchObject({ ok: true, netPremium: 900 })
    // A sell within the cap at the market is sent, and valued at the bid.
    const small = await attempt(sell(1, 0.01))
    expect(small.limits.ok).toBe(true)
    expect(small.limits.netPremium).toBeGreaterThan(bid * 0.98)
    expect(small.send.isError).toBe(false)
    expect(small.sent).toBe(1)
  })
})

describe('a feed that gives its quotes no exchange time', () => {
  const market = equity('Buy to Open', 1, { orderType: 'Market' })
  const review = async (order: OrderRequest) => (await tool('preview_order', { accountNumber: A1, order })).json?.agentLimits as { ok: boolean; netPremium?: number; reason?: string } | undefined

  it('still lets an agent sell at a limit, valued at the bid that just arrived; a market order stays refused', async () => {
    const feed = h.server.session.sim!.server
    feed.quoteTimes = false
    try {
      // Until the quote of an earlier test is replaced by one without a time.
      await waitFor(async () => /No fresh ask for AAPL \(no_timestamp\); a market order cannot be valued/.test((await review(market))?.reason ?? ''), 8000, 'a quote without a time')
      const { bid } = await aapl()
      const high = await attempt(sell(1, 900))
      expect(high.limits).toMatchObject({ ok: true, netPremium: 900 })
      expect(high.send.isError).toBe(false)
      const low = await attempt(sell(1, 0.01))
      expect(low.limits.ok).toBe(true)
      expect(low.limits.netPremium).toBeGreaterThan(bid * 0.98)
      expect(low.send.isError).toBe(false)
      expectRefused(await attempt(sell(5000, 0.01)))
      expectRefused(await attempt(equity('Buy to Open', 5000, { orderType: 'Stop', stopTrigger: 0.01 })))
      expect((await review(market))?.reason).toMatch(/\(no_timestamp\); a market order cannot be valued/)
    } finally {
      feed.quoteTimes = true
    }
  })
})

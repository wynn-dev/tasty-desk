import { afterEach, expect, it } from 'bun:test'
import type { OrderIntent, OrderRequest } from '@tasty-desk/core/types'
import { pairClient, startServer, type Harness } from './helpers'

// A futures bracket against a short the server already knows filled, on the
// real server and simulator: the order history is ahead of the account stream.

let h: Harness | undefined
afterEach(async () => {
  await h?.close()
  h = undefined
})

for (const known of ['the order history', 'a recheck'])
  it(`a futures bracket reviewed while flat does not go out over a short that ${known} shows filled`, async () => {
    h = await startServer()
    const server = h.server
    const accountNumber = '5WT00002'
    await new Promise<void>((r) => server.session.on({ status() {}, account() {}, resynced: (a: string) => a === accountNumber && r() } as never))
    const { client } = await pairClient(h, ['read', 'preview', 'trade'])
    const sim = server.session.sim!
    sim.matching = false
    const order = (action: 'Buy' | 'Sell'): OrderRequest => ({ orderType: 'Limit', timeInForce: 'Day', price: 6000, priceEffect: action === 'Buy' ? 'Debit' : 'Credit', legs: [{ instrumentType: 'Future', symbol: '/ES', quantity: 1, action }] })
    const send = (i: OrderIntent) => client.submitIntent({ accountNumber, intentId: i.id })
    const review = () => client.preview({ accountNumber, bracket: { entry: order('Buy'), takeProfit: 6200, exitTif: 'GTC' } })

    const bracket = await review()
    const short = await send(await client.preview({ accountNumber, order: order('Sell') }))
    // the account stream is held up from here on
    Object.assign(sim, { push: () => {} })
    sim.fillNow(Number(short.broker!.orderId))
    if (known === 'a recheck') await client.call('intents.recheck', { intentId: short.id })
    else await client.call('account.todayOrders', { accountNumber })

    const r = await send(bracket)
    expect(r.outcome).toBe('refused')
    expect(r.error).toMatch(/filled since the review/)
    expect(sim.mutations).toHaveLength(1) // the short
    await expect(review()).rejects.toThrow(/position .* catching up/)
  }, 20_000)

it('a bracket entry that would close the shares the account holds is refused, and nothing is sent', async () => {
  h = await startServer()
  const { session } = h.server
  const accountNumber = '5WT00002'
  await new Promise<void>((r) => session.on({ status() {}, account() {}, resynced: (a: string) => a === accountNumber && r() } as never))
  const { client } = await pairClient(h, ['read', 'preview', 'trade'])
  expect((await session.brokerage!.positions(accountNumber)).find((p) => p.symbol === 'MSFT')?.quantity).toBe(40)
  const entry: OrderRequest = { orderType: 'Limit', timeInForce: 'Day', price: 450, priceEffect: 'Credit', legs: [{ instrumentType: 'Equity', symbol: 'MSFT', quantity: 40, action: 'Sell to Open' }] }
  await expect(client.preview({ accountNumber, bracket: { entry, takeProfit: 410, exitTif: 'GTC' } })).rejects.toThrow(/must not close a position: the account is long 40 MSFT/)
  expect(session.sim!.mutations).toHaveLength(0)
}, 20_000)

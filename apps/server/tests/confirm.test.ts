import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import type { AgentApproval, AgentPermission, AgentSettings, DevicePermission, OrderIntent, OrderRequest, SyncedWatchlists } from '@tasty-desk/core/types'
import { DEVICE_PERMISSIONS } from '@tasty-desk/core/types'
import {
  RpcError,
  agentContent,
  approvalContent,
  derToRaw,
  grantContent,
  intentContent,
  randomBase64Url,
  rawToDer,
  readOnlyContent,
  toBase64Url,
  tradeConfirmPayload,
  tradeKeyPayload,
  type ConfirmedContent,
  type DeviceSigner,
  type MethodName,
  type TastyDeskClient,
  type TradeConfirmer
} from '@tasty-desk/protocol'
import { cancelOrder, makeSigner, newClient, pairClient, startServer, waitFor, type Harness, type TestClient } from './helpers'

// Biometric trade keys (iOS) on order intents and on handing out trading power, and the watchlists
// the iPhone app syncs. Software keys stand in for the Secure Enclave here.

const A1 = '5WT00001'
const B2 = '5WT00002'

const limitBuy = (symbol: string, qty: number, price: number): OrderRequest => ({
  orderType: 'Limit',
  timeInForce: 'Day',
  price,
  priceEffect: 'Debit',
  legs: [{ instrumentType: 'Equity', symbol, quantity: qty, action: 'Buy to Open' }]
})

/** Register `key` as the device's trade key (DER signatures, like the Secure Enclave). */
async function register(h: Harness, t: TestClient, key: DeviceSigner, previous?: DeviceSigner) {
  const payload = tradeKeyPayload({ serverId: h.config.serverId, deviceId: t.deviceId, publicKey: key.publicKey })
  const der = async (s: DeviceSigner) => toBase64Url(rawToDer(await s.sign(payload)))
  return t.client.call('device.setTradeKey', { publicKey: key.publicKey, proof: await der(key), previous: previous ? await der(previous) : undefined })
}

const signs =
  (key: DeviceSigner): TradeConfirmer =>
  async (payload) =>
    rawToDer(await key.sign(payload))

/** hello.nonce of the client's current connection */
const connectionNonce = (c: TastyDeskClient) => (c as unknown as { session: { nonce: string } }).session.nonce

interface Forged {
  t: TestClient
  key: DeviceSigner
  method: MethodName
  params: Record<string, unknown>
  content: ConfirmedContent
  connection?: string
  serverId?: string
  deviceId?: string
  signedMethod?: string
  signedParams?: Record<string, unknown>
}

/** A signed call built by hand, so a test can sign one thing and send another. */
async function signedParams(f: Forged) {
  const nonce = randomBase64Url(18)
  const payload = tradeConfirmPayload({
    serverId: f.serverId ?? h.config.serverId,
    connectionNonce: f.connection ?? connectionNonce(f.t.client),
    deviceId: f.deviceId ?? f.t.deviceId,
    method: f.signedMethod ?? f.method,
    requestNonce: nonce,
    params: f.signedParams ?? f.params,
    content: f.content
  })
  return { ...f.params, confirm: { nonce, signature: toBase64Url(rawToDer(await f.key.sign(payload))) } }
}

const raw = (t: TestClient, method: MethodName, params: unknown) => (t.client.call as (m: MethodName, p: unknown) => Promise<unknown>)(method, params)
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: RpcError) => e.code)
const submitParams = (i: OrderIntent) => ({ intentId: i.id, accountNumber: i.accountNumber })
/** every order request the simulated broker received */
const sent = () => h.server.session.sim!.mutations.length

async function review(t: TestClient, order = limitBuy('AAPL', 1, 1), accountNumber = A1) {
  const i = await t.client.preview({ accountNumber, order })
  expect(i.outcome).toBe('reviewed')
  return i
}

/** The phone app with its trade key set up. */
async function phone(permissions: Parameters<typeof pairClient>[1] = ['read', 'preview', 'trade', 'modify']) {
  const t = await pairClient(h, permissions, 'ios')
  const key = await makeSigner()
  expect((await register(h, t, key)).tradeKey).toBe(true)
  await waitFor(() => t.client.device?.tradeKey === true, 3000, 'device event')
  return { t, key }
}

let h: Harness
beforeAll(async () => {
  h = await startServer({ limits: { authPerMinute: 1000, orderActionsPerMinute: 1000 } })
  await waitFor(() => h.server.session.status.api === 'connected', 10_000, 'simulator brokerage')
})
afterAll(async () => {
  await h?.close()
})

describe('trade key on order intents', () => {
  it('leaves the desktop unchanged: it has no trade key and needs none', async () => {
    const t = await pairClient(h, ['read', 'preview', 'trade', 'modify', 'admin'], 'darwin')
    expect(t.client.features).toContain('tradeConfirm')
    expect(t.client.device?.tradeKey).toBe(false)
    const i = await review(t)
    const placed = await t.client.submitIntent(submitParams(i))
    expect(placed.outcome).toBe('accepted')
    const c = await cancelOrder(t.client, { accountNumber: A1, orderId: placed.broker!.orderId!, clientRequestId: crypto.randomUUID() })
    expect(c.outcome).toBe('accepted')
    // clearing a trade key it never had does not make it need one
    const admin = await pairClient(h, ['read', 'admin'], 'darwin')
    await admin.client.call('devices.clearTradeKey', { deviceId: t.deviceId })
    expect((await t.client.submitIntent(submitParams(await review(t)))).outcome).toBe('accepted')
    admin.client.close()
    t.client.close()
  })

  it('refuses a phone without a trade key: before setup, after a reset, a permission change and a restart', async () => {
    const own = await startServer({ limits: { authPerMinute: 1000, orderActionsPerMinute: 1000 } })
    try {
      const online = () => waitFor(() => own.server.session.status.api === 'connected', 10_000, 'simulator brokerage')
      const connect = async (x: TestClient, platform: string): Promise<TestClient> => {
        x.client.close()
        const client = newClient(own.url, x.signer, x.deviceId, platform)
        client.connect()
        await waitFor(() => client.state === 'ready', 5000, 'reconnect')
        return { ...x, client }
      }
      const all: DevicePermission[] = ['read', 'preview', 'trade', 'modify']
      await online()
      let desk = await pairClient(own, [...all, 'admin'], 'darwin')

      const refusesAll = async (x: TestClient) => {
        const orderId = (await desk.client.submitIntent(submitParams(await review(desk)))).broker!.orderId!
        const mutations = own.server.session.sim!.mutations
        const before = mutations.length
        const i = await review(x)
        const change = await x.client.preview({ accountNumber: A1, operation: 'replace', orderId, changes: { orderType: 'Limit', timeInForce: 'Day', price: 1.05, priceEffect: 'Debit' } })
        expect(change.outcome).toBe('reviewed')
        const err = await raw(x, 'orders.submit', submitParams(i)).catch((e: RpcError) => e)
        expect(err).toMatchObject({ code: 'confirm_required', message: expect.stringMatching(/^Set up Face ID signing/) })
        expect(await code(raw(x, 'orders.submit', submitParams(change)))).toBe('confirm_required')
        expect(await code(raw(x, 'orders.submit', submitParams(await x.client.prepareCancel({ accountNumber: A1, orderId, clientRequestId: crypto.randomUUID() }))))).toBe('confirm_required')
        expect(await code(raw(x, 'orders.preview', { accountNumber: A1, order: limitBuy('AAPL', 1, 1), submit: true }))).toBe('confirm_required')
        // a signature from a key that is not registered is worth nothing
        expect(await code(x.client.submitConfirmed(i, signs(await makeSigner()), 'x'))).toBe('confirm_required')

        const asks: AgentApproval[] = []
        const off = x.client.on('approval', (a) => asks.push(a))
        const decision = own.server.approvals.request({ permission: 'trade', title: 'Agent order', lines: ['Buy 1 AAPL'], intentId: 'i-agent', accountNumber: A1, operation: 'place', request: {} }, 'SIMULATOR')
        const ask = await waitFor(() => asks[0], 3000, 'approval')
        expect(await code(raw(x, 'approvals.respond', { id: ask.id, approved: true }))).toBe('confirm_required')
        await x.client.call('approvals.respond', { id: ask.id, approved: false }) // saying no needs no key
        expect((await decision).approved).toBe(false)
        off()
        expect(mutations.length).toBe(before)
      }

      let t = await pairClient(own, all, 'ios')
      await refusesAll(t)
      // Paired before the server kept what a phone is, and never set up: known as one from its next sign-in.
      const old = await connect(await pairClient(own, all), 'ios')
      await refusesAll(old)
      old.client.close()

      const key = await makeSigner()
      const enrol = tradeKeyPayload({ serverId: own.config.serverId, deviceId: t.deviceId, publicKey: key.publicKey })
      await t.client.call('device.setTradeKey', { publicKey: key.publicKey, proof: toBase64Url(await key.sign(enrol)) })
      expect((await t.client.submitConfirmed(await review(t), signs(key), 'x')).outcome).toBe('accepted')

      await desk.client.call('devices.clearTradeKey', { deviceId: t.deviceId })
      await refusesAll(t)
      await desk.client.call('devices.grant', { deviceId: t.deviceId, permissions: ['read'] })
      await desk.client.call('devices.grant', { deviceId: t.deviceId, permissions: all })
      t = await connect(t, 'ios')
      await refusesAll(t)

      await own.restart()
      await online()
      desk = await connect(desk, 'darwin')
      // whatever it calls itself now, it paired as a phone
      t = await connect(t, 'test')
      await refusesAll(t)
      desk.client.close()
      t.client.close()
    } finally {
      await own.close()
    }
  }, 30_000)

  it('places, changes and cancels with the trade key, each sent once and audited without the signature', async () => {
    const { t, key } = await phone()
    const before = sent()
    const prompts: string[] = []
    const confirm: TradeConfirmer = (payload, summary) => {
      prompts.push(summary)
      return signs(key)(payload, summary)
    }
    const placed = await t.client.submitConfirmed(await review(t, limitBuy('AAPL', 2, 1)), confirm, 'BUY 2 AAPL')
    expect(placed.outcome).toBe('accepted')
    const orderId = placed.broker!.orderId!
    await waitFor(async () => (await t.client.call('account.snapshot', { accountNumber: A1 })).orders.some((o) => o.id === orderId && o.status === 'Live'), 5000, 'working order')
    const change = await t.client.preview({ accountNumber: A1, operation: 'replace', orderId, changes: { orderType: 'Limit', timeInForce: 'Day', price: 1.05, priceEffect: 'Debit' } })
    expect(change.outcome).toBe('reviewed')
    const changed = await t.client.submitConfirmed(change, confirm, 'CHANGE')
    expect(changed.outcome).toBe('accepted')
    const target = changed.broker!.orderId!
    const cancelled = await t.client.submitConfirmed(await t.client.prepareCancel({ accountNumber: A1, orderId: target, clientRequestId: crypto.randomUUID() }), confirm, 'CANCEL')
    expect(cancelled.outcome).toBe('accepted')
    expect(prompts).toEqual(['BUY 2 AAPL', 'CHANGE', 'CANCEL'])
    expect(sent() - before).toBe(3)

    const audit = h.store.recentAudit('device', 40).filter((e) => e.deviceId === t.deviceId)
    expect(audit.filter((e) => e.tool === 'trade.confirmed').map((e) => e.detail?.split(' ')[0])).toEqual(['orders.submit', 'orders.submit', 'orders.submit'])
    expect(JSON.stringify(audit)).not.toMatch(/signature|"confirm|\\"confirm/)
    t.client.close()
  })

  it('sends nothing for a preview, which needs no signature', async () => {
    const { t, key } = await phone()
    const before = sent()
    const place = await review(t)
    const bracket = await t.client.preview({ accountNumber: A1, bracket: { entry: limitBuy('MSFT', 1, 100), takeProfit: 110, stopLoss: 95, exitTif: 'GTC' } })
    expect(bracket.outcome).toBe('reviewed')
    expect(sent()).toBe(before)
    const orderId = (await t.client.submitConfirmed(place, signs(key), 'x')).broker!.orderId!
    const change = await t.client.preview({ accountNumber: A1, operation: 'replace', orderId, changes: { orderType: 'Limit', timeInForce: 'Day', price: 1.05, priceEffect: 'Debit' } })
    expect(change.outcome).toBe('reviewed')
    expect(sent()).toBe(before + 1) // the one signed order
    t.client.close()
  })

  it('refuses a missing signature, and one from another key', async () => {
    const { t, key } = await phone()
    const i = await review(t)
    const before = sent()
    expect(await code(raw(t, 'orders.submit', submitParams(i)))).toBe('confirm_required')
    expect(h.store.recentAudit('device', 3).find((e) => e.tool === 'orders.submit')).toMatchObject({ outcome: 'denied', deviceId: t.deviceId })
    expect(await code(raw(t, 'orders.submit', { ...submitParams(i), confirm: null }))).toBe('confirm_required')
    expect(await code(raw(t, 'orders.submit', { ...submitParams(i), confirm: { nonce: 'short', signature: 'x' } }))).toBe('confirm_required')
    expect(await code(raw(t, 'orders.submit', { ...submitParams(i), confirm: { nonce: randomBase64Url(18), signature: '!!' } }))).toBe('confirm_required')
    // the key that signs in cannot stand in for the trade key, nor can a stranger's
    for (const wrong of [t.signer, await makeSigner()]) expect(await code(t.client.submitConfirmed(i, signs(wrong), 'x'))).toBe('confirm_required')
    expect(sent()).toBe(before)
    // the review was sound all along: only the signature was missing
    expect((await t.client.submitConfirmed(i, signs(key), 'x')).outcome).toBe('accepted')
    expect(sent()).toBe(before + 1)
    t.client.close()
  })

  it('refuses a replayed signature, also when two copies arrive at once', async () => {
    const { t, key } = await phone()
    const i = await review(t)
    const before = sent()
    const call = await signedParams({ t, key, method: 'orders.submit', params: submitParams(i), content: intentContent(i) })
    const both = await Promise.all([code(raw(t, 'orders.submit', call)), code(raw(t, 'orders.submit', call))])
    expect(both.sort()).toEqual(['confirm_required', 'ok'])
    expect(await code(raw(t, 'orders.submit', call))).toBe('confirm_required')
    expect(sent()).toBe(before + 1)
    t.client.close()
  })

  it('refuses a signature made on another connection, server or device', async () => {
    const { t, key } = await phone()
    const i = await review(t)
    const before = sent()
    const old = await signedParams({ t, key, method: 'orders.submit', params: submitParams(i), content: intentContent(i) })
    // never sent on the first connection, so only the connection can refuse it
    t.client.close()
    const again: TestClient = { ...t, client: newClient(h.url, t.signer, t.deviceId) }
    again.client.connect()
    await waitFor(() => again.client.state === 'ready', 5000, 'reconnect')
    expect(await code(raw(again, 'orders.submit', old))).toBe('confirm_required')
    const base = { t: again, key, method: 'orders.submit' as const, params: submitParams(i), content: intentContent(i) }
    expect(await code(raw(again, 'orders.submit', await signedParams({ ...base, serverId: 'srv_other' })))).toBe('confirm_required')
    expect(await code(raw(again, 'orders.submit', await signedParams({ ...base, deviceId: 'dev_other' })))).toBe('confirm_required')
    expect(sent()).toBe(before)
    expect((await again.client.submitConfirmed(i, signs(key), 'x')).outcome).toBe('accepted')
    again.client.close()
  })

  it('refuses a signature for another intent, account or method', async () => {
    const { t, key } = await phone()
    const one = await review(t, limitBuy('AAPL', 1, 1))
    const two = await review(t, limitBuy('AAPL', 100, 1))
    const other = await review(t, limitBuy('AAPL', 1, 1), B2)
    const before = sent()
    const base = { t, key, method: 'orders.submit' as const }
    // signed for `one`, sent for `two`
    expect(await code(raw(t, 'orders.submit', await signedParams({ ...base, params: submitParams(two), signedParams: submitParams(one), content: intentContent(one) })))).toBe('confirm_required')
    // names `two`, but the owner was shown `one`
    expect(await code(raw(t, 'orders.submit', await signedParams({ ...base, params: submitParams(two), content: intentContent(one) })))).toBe('confirm_required')
    // the same order in the other account
    expect(await code(raw(t, 'orders.submit', await signedParams({ ...base, params: submitParams(other), content: { ...intentContent(other), accountNumber: A1 } })))).toBe('confirm_required')
    // correctly signed for an account the intent is not for: the engine's own check still stands
    const crossed = { intentId: one.id, accountNumber: B2 }
    expect(await code(raw(t, 'orders.submit', await signedParams({ ...base, params: crossed, content: intentContent(one) })))).toBe('bad_request')
    // a signature for another call does not submit
    expect(await code(raw(t, 'orders.submit', await signedParams({ ...base, signedMethod: 'orders.preview', params: submitParams(one), content: intentContent(one) })))).toBe('confirm_required')
    // an intent of another device is not found, signed or not
    const stranger = await pairClient(h, ['read', 'preview', 'trade'])
    const theirs = await review(stranger)
    expect(await code(t.client.submitConfirmed(theirs, signs(key), 'x'))).toBe('not_found')
    expect(sent()).toBe(before)
    for (const i of [one, two, other]) expect((await t.client.call('intents.get', { intentId: i.id })).outcome).toBe('reviewed')
    stranger.client.close()
    t.client.close()
  })

  it('refuses a signature over altered content', async () => {
    const { t, key } = await phone()
    const i = await review(t, limitBuy('AAPL', 2, 1))
    const before = sent()
    const request = i.request as { price: string; legs: Record<string, unknown>[] }
    const altered: ConfirmedContent[] = [
      { ...intentContent(i), request: { ...request, price: '0.5' } },
      { ...intentContent(i), request: { ...request, legs: [{ ...request.legs[0], quantity: '1' }] } },
      { ...intentContent(i), request: { ...request, legs: [{ ...request.legs[0], symbol: 'MSFT' }] } },
      { ...intentContent(i), env: 'production' },
      { ...intentContent(i), operation: 'replace' },
      { ...intentContent(i), externalIdentifier: 'td-other' },
      { ...intentContent(i), request: undefined },
      { ...intentContent(i), summary: ['Buy 1 AAPL'] },
      {}
    ]
    for (const content of altered)
      expect(await code(raw(t, 'orders.submit', await signedParams({ t, key, method: 'orders.submit', params: submitParams(i), content })))).toBe('confirm_required')
    // params changed after signing
    const signed = await signedParams({ t, key, method: 'orders.submit', params: submitParams(i), content: intentContent(i) })
    expect(await code(raw(t, 'orders.submit', { ...signed, request: { ...request, price: '0.5' } }))).toBe('confirm_required')
    expect(sent()).toBe(before)
    expect((await t.client.submitConfirmed(i, signs(key), 'x')).outcome).toBe('accepted')
    t.client.close()
  })

  it('binds a cancel to its account, its order and the lines it was shown with', async () => {
    const { t, key } = await phone()
    const cancelOf = async () => {
      const orderId = (await t.client.submitConfirmed(await review(t), signs(key), 'x')).broker!.orderId!
      return t.client.prepareCancel({ accountNumber: A1, orderId, clientRequestId: crypto.randomUUID() })
    }
    const mine = await cancelOf()
    const keep = await cancelOf()
    const content = intentContent(mine)
    const before = sent()
    const wrong = [
      { params: submitParams(keep), signedParams: submitParams(mine), content },
      { params: submitParams(keep), content },
      { params: submitParams(mine), content: { ...content, targetOrderId: keep.targetOrderId } },
      { params: submitParams(mine), content: { ...content, accountNumber: B2 } },
      { params: submitParams(mine), content: { ...content, env: 'production' } },
      { params: submitParams(mine), content: { ...content, summary: keep.summary } }
    ]
    for (const w of wrong) expect(await code(raw(t, 'orders.submit', await signedParams({ t, key, method: 'orders.submit', ...w })))).toBe('confirm_required')
    expect(sent()).toBe(before)
    expect((await t.client.submitConfirmed(mine, signs(key), 'x')).outcome).toBe('accepted')
    expect(sent()).toBe(before + 1)
    t.client.close()
  })

  it('has no cancel without a review, on any device, signed or not', async () => {
    const { t, key } = await phone()
    const orderId = (await t.client.submitConfirmed(await review(t), signs(key), 'x')).broker!.orderId!
    const before = sent()
    const params = { accountNumber: A1, orderId, clientRequestId: 'at-once' }
    const desk = await pairClient(h, ['read', 'preview', 'trade', 'modify', 'admin'], 'darwin')
    for (const x of [t, desk]) await expect(raw(x, 'orders.cancel' as MethodName, params)).rejects.toThrow(/orders.cancel was removed: review the cancel with orders.prepareCancel/)
    desk.client.close()
    expect(await code(raw(t, 'orders.cancel' as MethodName, await signedParams({ t, key, method: 'orders.cancel' as MethodName, params, content: { env: 'mock', accountNumber: A1, operation: 'cancel', targetOrderId: orderId } })))).toBe('bad_request')
    expect(sent()).toBe(before)
    t.client.close()
  })

  it('never cancels a stop that took the place of the one it was shown', async () => {
    const { t, key } = await phone()
    const bracket = await t.client.preview({ accountNumber: A1, bracket: { entry: limitBuy('AMD', 10, 1), takeProfit: 2, stopLoss: 0.5, exitTif: 'GTC' } })
    const complexOrderId = (await t.client.submitConfirmed(bracket, signs(key), 'x')).broker!.complexOrderId!
    const sim = h.server.session.sim! as unknown as { allOrders(): any[]; setStatus(o: any, status: string): void; createOrder(acct: string, body: any, extra: any): any }
    const members = () => sim.allOrders().filter((o) => String(o['complex-order-id']) === complexOrderId)
    const stop = members().find((o) => o['order-type'] === 'Stop')
    const prepare = () => t.client.prepareCancel({ accountNumber: A1, complexOrderId, clientRequestId: crypto.randomUUID() })
    const shown = await prepare()
    expect(shown.summary).toContainEqual(expect.stringMatching(new RegExp(`^#${stop.id} stop loss .*Sell to Close 10 AMD.*trigger \\$0\\.50, GTC`)))
    const before = sent()

    // While Face ID is up, another client moves the stop: the old one goes and a new one joins the same group.
    let moved: any
    const refused = await t.client.submitConfirmed(
      shown,
      async (payload) => {
        sim.setStatus(stop, 'Cancelled')
        const { 'complex-order-id': id, 'complex-order-tag': tag, 'trigger-id': trigger, 'oco-group': oco } = stop
        moved = sim.createOrder(A1, { ...stop, 'stop-trigger': '0.6', legs: stop.legs.map(({ fills: _, 'remaining-quantity': __, ...l }: any) => l) }, { 'complex-order-id': id, 'complex-order-tag': tag, 'trigger-id': trigger, 'oco-group': oco })
        sim.setStatus(moved, 'Contingent')
        return signs(key)(payload, '')
      },
      'x'
    )
    expect(refused).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/changed since the review.*Nothing was sent; review it again/i) })
    expect(sent()).toBe(before)
    expect(moved.status).toBe('Contingent')

    const again = await prepare()
    expect(again.summary).toContainEqual(expect.stringMatching(new RegExp(`^#${moved.id} stop loss .*trigger \\$0\\.60`)))
    expect((await t.client.submitConfirmed(again, signs(key), 'x')).outcome).toBe('accepted')
    expect(sent()).toBe(before + 1)
    await waitFor(() => members().every((o) => o.status === 'Cancelled'), 3000, 'the bracket to end')
    t.client.close()
  })

  it('has no way around the signature: no quick send, and a device cannot drop its own key', async () => {
    const { t, key } = await phone(['read', 'preview', 'trade', 'modify', 'admin'])
    const before = sent()
    expect(await code(raw(t, 'orders.preview', { accountNumber: A1, order: limitBuy('AAPL', 1, 1), submit: true }))).toBe('confirm_required')
    expect(await code(t.client.call('devices.clearTradeKey', { deviceId: t.deviceId }))).toBe('forbidden')
    const i = await review(t)
    expect(await code(raw(t, 'orders.submit', submitParams(i)))).toBe('confirm_required')
    expect(sent()).toBe(before)
    expect((await t.client.submitConfirmed(i, signs(key), 'x')).outcome).toBe('accepted')
    t.client.close()
  })

  /** Start sending an order, do `meanwhile` while it waits for its access token, and say how it ended. */
  const interrupted = async (send: () => Promise<OrderIntent>, meanwhile: () => unknown): Promise<string> => {
    const brokerage = h.server.session.need() as unknown as { prepareMutation(): Promise<void> }
    const prepare = brokerage.prepareMutation
    let go!: () => void
    const waiting = new Promise<void>((reached) => {
      brokerage.prepareMutation = async () => {
        reached()
        await new Promise<void>((r) => (go = r))
        return prepare.call(brokerage)
      }
    })
    const sending = send().then(
      (x) => x.outcome,
      (e: RpcError) => e.code
    )
    await waiting
    brokerage.prepareMutation = prepare
    await meanwhile()
    go()
    return sending
  }

  it('stops an unsigned order already on its way when a trade key is registered', async () => {
    const t = await pairClient(h, ['read', 'preview', 'trade'])
    const key = await makeSigner()
    const i = await review(t)
    const before = sent()
    // It passes the first check (no key yet); the dispatch boundary checks again.
    expect(await interrupted(() => t.client.submitIntent(submitParams(i)), () => register(h, t, key))).toBe('forbidden')
    expect(sent()).toBe(before)
    expect((await t.client.submitConfirmed(i, signs(key), 'x')).outcome).toBe('accepted')
    t.client.close()
  })

  it('stops a signed order already on its way when its trade key is cleared', async () => {
    const { t, key } = await phone()
    const i = await review(t)
    const before = sent()
    expect(await interrupted(() => t.client.submitConfirmed(i, signs(key), 'x'), () => h.store.setTradeKey(t.deviceId, null))).toBe('forbidden')
    expect(sent()).toBe(before)
    t.client.close()
  })

  it('replaces a trade key only with the old key’s signature, or after another admin clears it', async () => {
    const { t, key: k1 } = await phone()
    const k2 = await makeSigner()
    expect(await code(register(h, t, k2))).toBe('forbidden')
    // the proof must come from the key being registered
    expect(await code(t.client.call('device.setTradeKey', { publicKey: k2.publicKey, proof: toBase64Url(await k1.sign(new Uint8Array([1]))) }))).toBe('forbidden')
    // the key that signs in is not a trade key
    expect(await code(register(h, t, t.signer, k1))).toBe('forbidden')
    expect((await register(h, t, k2, k1)).tradeKey).toBe(true)
    const i = await review(t)
    expect(await code(t.client.submitConfirmed(i, signs(k1), 'x'))).toBe('confirm_required')
    expect((await t.client.submitConfirmed(i, signs(k2), 'x')).outcome).toBe('accepted')

    const admin = await pairClient(h, ['read', 'admin'])
    expect((await admin.client.call('devices.clearTradeKey', { deviceId: t.deviceId })).tradeKey).toBe(false)
    await waitFor(() => t.client.device?.tradeKey === false, 3000, 'cleared')
    expect((await register(h, t, await makeSigner())).tradeKey).toBe(true)
    admin.client.close()
    t.client.close()
  })

  it('does not replace a trade key that was registered while another one was being checked', async () => {
    const t = await pairClient(h)
    const [mine, other] = [await makeSigner(), await makeSigner()]
    // The proof for `mine` has passed (no key had to consent). `other` is
    // registered right before the server takes the write lock.
    const real = h.store.exclusive.bind(h.store)
    h.store.exclusive = (fn) => {
      h.store.exclusive = real
      h.store.setTradeKey(t.deviceId, other.publicKey)
      return real(fn)
    }
    try {
      expect(await code(register(h, t, mine))).toBe('conflict')
    } finally {
      h.store.exclusive = real
    }
    expect(h.store.device(t.deviceId)?.tradeKeyPublic).toBe(other.publicKey)
    t.client.close()
  })

  it('needs a signature over the exact agent order to approve it, and none to reject it', async () => {
    const { t, key } = await phone()
    const asks: AgentApproval[] = []
    t.client.on('approval', (a) => asks.push(a))
    const request = { price: '1.0', legs: [{ symbol: 'AAPL', quantity: '1' }] }
    const ask = async () => {
      const decision = h.server.approvals.request({ permission: 'trade', title: 'Agent order', lines: ['Buy 1 AAPL'], intentId: 'i-agent', accountNumber: A1, operation: 'place', request }, 'SIMULATOR')
      const n = asks.length
      return { decision, a: await waitFor(() => asks[n], 3000, 'approval') }
    }

    const first = await ask()
    expect(first.a).toMatchObject({ intentId: 'i-agent', accountNumber: A1, request })
    expect(await code(t.client.call('approvals.respond', { id: first.a.id, approved: true }))).toBe('confirm_required')
    await t.client.call('approvals.respond', { id: first.a.id, approved: false })
    expect((await first.decision).approved).toBe(false)

    const second = await ask()
    const altered: AgentApproval[] = [
      { ...second.a, request: { ...request, price: '9.0' } },
      { ...second.a, lines: ['Buy 100 AAPL'] },
      { ...second.a, accountNumber: B2 },
      { ...second.a, intentId: 'i-other' }
    ]
    const params = { id: second.a.id, approved: true }
    for (const a of altered)
      expect(await code(raw(t, 'approvals.respond', await signedParams({ t, key, method: 'approvals.respond', params, content: approvalContent(a) })))).toBe('confirm_required')
    // a signature for the request before does not approve this one
    expect(await code(raw(t, 'approvals.respond', await signedParams({ t, key, method: 'approvals.respond', params, signedParams: { id: first.a.id, approved: true }, content: approvalContent(first.a) })))).toBe('confirm_required')
    await t.client.approveConfirmed(second.a, signs(key), 'approve')
    // the key that signed is kept with the approval: the send checks it again
    expect(await second.decision).toMatchObject({ approved: true, deviceId: t.deviceId, tradeKey: key.publicKey })
    t.client.close()
  })

  describe('handing trading power to an agent or a device', () => {
    const all = ['read', 'preview', 'trade', 'modify'] as DevicePermission[]
    const admin: DevicePermission[] = [...all, 'admin']
    const agent = () => h.server.agents.settings
    /** Set the agent up without the phone. */
    const set = (patch: Partial<AgentSettings>) => h.server.agents.update(patch, (write) => write())
    const off: Partial<AgentSettings> = {
      enabled: true,
      requireApproval: true,
      maxNotional: 1000,
      maxActionsPerMinute: 10,
      accounts: [],
      allowedInstrumentTypes: ['Equity'],
      permissions: { 'orders:place': false, 'orders:modify': false } as AgentSettings['permissions']
    }

    it('needs the trade key for everything that lets an agent trade more, and none to take it back', async () => {
      const { t, key } = await phone(admin)
      const more: Partial<AgentSettings>[] = [
        { permissions: { 'orders:place': true } as AgentSettings['permissions'] },
        { permissions: { 'orders:modify': true } as AgentSettings['permissions'] },
        { requireApproval: false },
        { accounts: [A1] },
        { allowedInstrumentTypes: ['Equity', 'Future'] },
        { maxNotional: 1001 },
        { maxActionsPerMinute: 11 },
        // giving and taking in one change is still giving
        { maxNotional: 1, requireApproval: false }
      ]
      for (const patch of more) {
        set(off)
        const was = agent()
        expect(await code(raw(t, 'agent.update', { patch }))).toBe('confirm_required')
        expect(agent()).toEqual(was)
        const status = await t.client.confirmedCall('agent.update', { patch }, agentContent('mock', await t.client.call('agent.status')), signs(key), 'x')
        expect(status.settings).toMatchObject({ ...patch, permissions: { ...was.permissions, ...patch.permissions } })
        // and back again, unsigned
        const back = Object.fromEntries(Object.keys(patch).map((k) => [k, was[k as keyof AgentSettings]])) as Partial<AgentSettings>
        if (patch.maxNotional !== 1) expect(await code(raw(t, 'agent.update', { patch: back }))).toBe('ok')
      }
      set({ ...off, enabled: false })
      expect(await code(raw(t, 'agent.update', { patch: { enabled: true } }))).toBe('confirm_required')
      expect(await code(raw(t, 'agent.update', { patch: { permissions: { 'market:read': false } } }))).toBe('ok')
      expect(await code(raw(t, 'agent.update', { patch: { maxNotional: -1 } }))).toBe('bad_request')
      set(off)
      t.client.close()
    })

    it('binds the signature to that exact change', async () => {
      const { t, key } = await phone(admin)
      set(off)
      const patch = { accounts: [A1] }
      const seen = await t.client.call('agent.status')
      const base = { t, key, method: 'agent.update' as const, params: { patch }, content: agentContent('mock', seen) }
      expect(await code(raw(t, 'agent.update', await signedParams({ ...base, params: { patch: { accounts: [A1, B2] } }, signedParams: { patch } })))).toBe('confirm_required')
      expect(await code(raw(t, 'agent.update', await signedParams({ ...base, content: agentContent('mock', { ...seen, settings: { ...seen.settings, requireApproval: false } }) })))).toBe('confirm_required')
      expect(await code(raw(t, 'agent.update', await signedParams({ ...base, key: t.signer })))).toBe('confirm_required')
      // signed while agents still asked first; they no longer do when it arrives
      const signed = await signedParams(base)
      set({ requireApproval: false })
      expect(await code(raw(t, 'agent.update', signed))).toBe('confirm_required')
      set(off)
      expect(agent().accounts).toEqual([])

      // Changed between the check and the write: decided on the old settings, so not made.
      const between = async (change: () => void, call: () => Promise<unknown>) => {
        const real = h.store.exclusive.bind(h.store)
        h.store.exclusive = (fn) => {
          h.store.exclusive = real
          change()
          return real(fn)
        }
        try {
          return await code(call())
        } finally {
          h.store.exclusive = real
        }
      }
      expect(await between(() => h.store.setKv('agent', { ...agent(), requireApproval: false }), async () => raw(t, 'agent.update', await signedParams(base)))).toBe('conflict')
      set({ ...off, maxNotional: 500 })
      expect(await between(() => h.store.setKv('agent', { ...agent(), maxNotional: 100 }), () => raw(t, 'agent.update', { patch: { maxNotional: 400 } }))).toBe('conflict')
      expect(agent().maxNotional).toBe(100)
      set(off)
      t.client.close()
    })

    it('needs the trade key to show the token of an agent that can trade', async () => {
      const { t, key } = await phone(admin)
      set(off)
      expect(await code(t.client.call('agent.token'))).toBe('ok')
      set({ permissions: { 'orders:place': true } as AgentSettings['permissions'] })
      expect(await code(t.client.call('agent.token'))).toBe('confirm_required')
      const shown = await t.client.confirmedCall('agent.token', undefined, agentContent('mock', await t.client.call('agent.status')), signs(key), 'x')
      expect(shown.token).toBe(h.server.agents.revealToken().token)
      // a new token, seen by nobody yet, takes power away
      expect(await code(t.client.call('agent.regenerateToken'))).toBe('ok')
      set(off)
      t.client.close()
    })

    it('needs the trade key to let a device trade, itself included, and none to take that away or to stop trading', async () => {
      const { t, key } = await phone(['read', 'preview', 'admin'])
      const other = await pairClient(h, ['read'], 'darwin')
      const grant = (deviceId: string, permissions: DevicePermission[]) => raw(t, 'devices.grant', { deviceId, permissions })
      for (const id of [t.deviceId, other.deviceId])
        for (const p of ['trade', 'modify', ...(id === t.deviceId ? [] : ['admin'])] as DevicePermission[]) expect(await code(grant(id, ['read', 'admin', p]))).toBe('confirm_required')
      expect(h.store.device(other.deviceId)?.permissions).toEqual(['read'])
      expect(await code(grant(other.deviceId, ['read', 'preview']))).toBe('ok')

      const params = { deviceId: other.deviceId, permissions: ['read', 'trade'] as DevicePermission[] }
      const device = h.store.device(other.deviceId)!
      const wrong = grantContent('mock', { ...device, name: 'My desk' })
      expect(await code(raw(t, 'devices.grant', await signedParams({ t, key, method: 'devices.grant', params, content: wrong })))).toBe('confirm_required')
      expect((await t.client.confirmedCall('devices.grant', params, grantContent('mock', device), signs(key), 'x')).permissions).toEqual(['read', 'trade'])
      expect(await code(grant(other.deviceId, ['read']))).toBe('ok')

      // read-only holds every device and agent back: turning it on is free, turning it off is not
      expect(await code(raw(t, 'server.setReadOnly', { readOnly: true }))).toBe('ok')
      expect(await code(raw(t, 'server.setReadOnly', { readOnly: false }))).toBe('confirm_required')
      expect(h.server.session.readOnly).toBe(true)
      expect((await t.client.confirmedCall('server.setReadOnly', { readOnly: false }, readOnlyContent('mock'), signs(key), 'x')).readOnly).toBe(false)
      other.client.close()
      t.client.close()
    })

    /** Every combination of `flags`. */
    const combinations = <T,>(flags: readonly T[]) => Array.from({ length: 2 ** flags.length }, (_, n) => flags.filter((_, i) => n & (1 << i)))
    const gains = (before: string[], after: string[]) => after.some((x) => !before.includes(x))
    const works = async (t: TestClient) => (await t.client.submitIntent(submitParams(await review(t)))).broker!.orderId!
    const reprice = { orderType: 'Limit' as const, timeInForce: 'Day' as const, price: 1.05, priceEffect: 'Debit' as const }

    it('needs the trade key for exactly the grants after which a device can do more with orders: every pair of permission sets', async () => {
      const p = await pairClient(h, ['read', 'admin'], 'ios') // it never holds what the agent below asks for
      const owner = await pairClient(h, all, 'darwin')
      const sets = combinations(DEVICE_PERMISSIONS)

      // What each set lets a desktop do, found out by doing it. The orders were reviewed while it still held everything.
      const can = new Map<DevicePermission[], string[]>()
      const does = async (what: string, call: Promise<unknown>) => ((await code(call)) === 'ok' ? [what] : [])
      const desks = await Promise.all(
        sets.map(async (set) => {
          const desk = await pairClient(h, [...(set.includes('read') ? (['read'] as const) : []), 'preview', 'trade', 'modify'], 'darwin')
          const [place, change, cancel] = await Promise.all([
            review(desk),
            works(owner).then((id) => desk.client.preview({ accountNumber: A1, operation: 'replace', orderId: id, changes: reprice })),
            works(owner).then((id) => desk.client.prepareCancel({ accountNumber: A1, orderId: id, clientRequestId: crypto.randomUUID() }))
          ])
          h.store.setPermissions(desk.deviceId, set)
          const orders = await Promise.all([
            does('place', raw(desk, 'orders.submit', submitParams(place))),
            does('replace', raw(desk, 'orders.submit', submitParams(change))),
            does('cancel', raw(desk, 'orders.submit', submitParams(cancel))),
            does('give itself more', raw(desk, 'devices.list', undefined))
          ])
          can.set(set, orders.flat())
          return desk
        })
      )
      for (const [permission, operation] of [['trade', 'place'], ['modify', 'cancel']] as const)
        for (const [n, set] of sets.entries()) {
          const decision = h.server.approvals.request({ permission, title: 'Agent order', lines: [], intentId: 'i', accountNumber: A1, operation }, 'SIMULATOR')
          const [id] = (h.server.approvals as unknown as { pending: Map<string, unknown> }).pending.keys()
          can.get(set)!.push(...(await does(`approve ${permission}`, raw(desks[n], 'approvals.respond', { id, approved: true }))))
          h.server.approvals.rejectAll()
          await decision
        }
      for (const d of desks) d.client.close()
      expect(can.get(sets.at(-1)!)).toEqual(['place', 'replace', 'cancel', 'give itself more', 'approve trade', 'approve modify'])
      expect(can.get(sets[0])).toEqual([])

      const wrong: string[] = []
      const targets = sets.map((_, n) => h.store.addDevice({ name: `Desk ${n}`, publicKey: `key-${n}`, permissions: [] }).id)
      const pair = async (before: DevicePermission[], after: DevicePermission[], deviceId: string) => {
        const got = await code(raw(p, 'devices.grant', { deviceId, permissions: after }))
        const now = h.store.device(deviceId)!.permissions
        if (got !== (gains(can.get(before)!, can.get(after)!) ? 'confirm_required' : 'ok') || now.join() !== (got === 'ok' ? after : before).join()) wrong.push(`${before} -> ${after}: ${got}, now ${now}`)
      }
      for (const before of sets) {
        for (const id of targets) h.store.setPermissions(id, before)
        await Promise.all(sets.map((after, n) => pair(before, after, targets[n])))
      }
      expect(wrong).toEqual([])

      // `preview` alone sends nothing, but it completes `trade`
      h.store.setPermissions(targets[0], ['read', 'trade'])
      expect(await code(raw(p, 'devices.grant', { deviceId: targets[0], permissions: ['read', 'preview', 'trade'] }))).toBe('confirm_required')
      for (const id of targets) h.store.revokeDevice(id)
      p.client.close()
      owner.client.close()
    }, 240_000)

    it('needs the trade key for exactly the permissions after which an agent can do more with orders: every pair of sets', async () => {
      const p = await pairClient(h, ['read', 'admin'], 'ios')
      const owner = await pairClient(h, all, 'darwin')
      const names = Object.keys(agent().permissions) as AgentPermission[]
      const sets = combinations(names)
      const flags = (on: AgentPermission[]) => Object.fromEntries(names.map((n) => [n, on.includes(n)])) as AgentSettings['permissions']
      set({ ...off, requireApproval: false, accounts: [A1] })
      const { token, url } = h.server.agents.revealToken()

      // What each set lets an agent do, found out by calling the tools.
      const call = async (name: string, args: unknown): Promise<Record<string, string> | null> => {
        const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
        const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })
        const body = await res.text()
        const { result } = JSON.parse(body.match(/^data: (.*)$/m)?.[1] ?? body) as { result: { isError?: boolean; content: { text: string }[] } }
        return result.isError ? null : JSON.parse(result.content[0].text)
      }
      const order = limitBuy('AAPL', 1, 1)
      const sends = async (what: string, tool: string, intent: Record<string, string> | null) =>
        intent && (await call(tool, { intentId: intent.intentId, accountNumber: A1 }))?.outcome === 'accepted' ? [what] : []
      const can = new Map<AgentPermission[], string[]>()
      /** 60 actions a minute would run out: forget the calls, and let the sends on record be a minute old. */
      const rested = () => {
        Object.assign((h.server.agents as unknown as { limiter: object }).limiter, { hits: [] })
        h.store.db.exec("UPDATE intents SET dispatched_at = dispatched_at - 60000 WHERE principal_kind = 'agent'")
      }
      set({ permissions: flags(names) })
      const ready = await Promise.all(
        sets.map(() =>
          Promise.all([
            call('preview_order', { accountNumber: A1, order }),
            works(owner).then((id) => call('preview_replace', { accountNumber: A1, orderId: id, ...reprice })),
            works(owner)
          ])
        )
      )
      for (const [n, on] of sets.entries()) {
        const [place, change, orderId] = ready[n]
        rested()
        set({ permissions: flags(on) })
        const placed = await Promise.all([
          sends('place what was reviewed', 'place_order', place),
          call('preview_order', { accountNumber: A1, order }).then((i) => sends('review and place', 'place_order', i))
        ])
        // The account has more live orders than one page lists: none may be placed while a change reads them.
        const orders = [
          ...placed,
          await sends('replace', 'replace_order', change),
          await call('cancel_order', { accountNumber: A1, orderId, requestId: crypto.randomUUID() }).then((i) => (i?.outcome === 'accepted' ? ['cancel'] : []))
        ]
        can.set(on, orders.flat())
      }
      expect(can.get(sets.at(-1)!)).toEqual(['place what was reviewed', 'review and place', 'replace', 'cancel'])
      expect(can.get(sets[0])).toEqual([])

      const wrong: string[] = []
      for (const before of sets) {
        set({ permissions: flags(before) })
        if ((await code(p.client.call('agent.token'))) !== (can.get(before)!.length ? 'confirm_required' : 'ok')) wrong.push(`token with ${before}`)
        for (const after of sets) if (h.server.agents.widens({ permissions: flags(after) }) !== gains(can.get(before)!, can.get(after)!)) wrong.push(`${before} -> ${after}`)
      }
      expect(wrong).toEqual([])

      set({ permissions: flags(['orders:place']) })
      expect(await code(raw(p, 'agent.update', { patch: { permissions: { 'orders:preview': true } } }))).toBe('confirm_required')
      set(off)
      p.client.close()
      owner.client.close()
    }, 240_000)

    it('asks a phone without a trade key to set it up, and nothing of the desktop', async () => {
      const t = await pairClient(h, admin, 'ios')
      const desk = await pairClient(h, admin, 'darwin')
      set(off)
      const patch = { requireApproval: false, permissions: { 'orders:place': true } as AgentSettings['permissions'] }
      expect(await code(raw(t, 'agent.update', { patch }))).toBe('confirm_required')
      expect(await code(raw(t, 'devices.grant', { deviceId: desk.deviceId, permissions: ['read'] }))).toBe('ok')
      expect(await code(raw(t, 'devices.grant', { deviceId: desk.deviceId, permissions: admin }))).toBe('confirm_required')
      h.store.setPermissions(desk.deviceId, admin)
      expect(await code(raw(desk, 'agent.update', { patch }))).toBe('ok')
      expect(await code(desk.client.call('agent.token'))).toBe('ok')
      expect(await code(raw(desk, 'devices.grant', { deviceId: desk.deviceId, permissions: admin }))).toBe('ok')
      for (const readOnly of [true, false]) expect(await code(raw(desk, 'server.setReadOnly', { readOnly }))).toBe('ok')
      set(off)
      t.client.close()
      desk.client.close()
    })
  })

  it('round-trips DER and raw signatures', async () => {
    const sig = await (await makeSigner()).sign(new Uint8Array([9]))
    expect(derToRaw(rawToDer(sig))).toEqual(sig)
  })
})

describe('synced watchlists', () => {
  it('stores lists on the server, pushes changes to other devices and refuses stale writes', async () => {
    const a = await pairClient(h)
    const b = await pairClient(h)
    expect(a.client.features).toContain('watchlists')
    const pushed: SyncedWatchlists[] = []
    b.client.on('watchlists', (w) => pushed.push(w))
    const start = await a.client.call('watchlists.get')
    const lists = [{ name: 'Core', items: [{ symbol: 'SPY', instrumentType: 'Equity' as const, streamerSymbol: 'SPY' }] }]
    const saved = await a.client.call('watchlists.set', { lists, baseRev: start.rev })
    expect(saved.rev).toBe(start.rev + 1)
    await waitFor(() => pushed.length === 1, 3000, 'watchlists event')
    expect(pushed[0].lists[0].items[0].symbol).toBe('SPY')
    expect(await code(b.client.call('watchlists.set', { lists: [], baseRev: start.rev }))).toBe('conflict')
    expect((await b.client.call('watchlists.get')).lists).toEqual(lists)
    expect(await code(a.client.call('watchlists.set', { lists: [lists[0], lists[0]], baseRev: saved.rev }))).toBe('bad_request')
    const bond = [{ name: 'X', items: [{ symbol: 'A', instrumentType: 'Bond', streamerSymbol: 'A' }] }]
    expect(await code(a.client.call('watchlists.set', { lists: bond as never, baseRev: saved.rev }))).toBe('bad_request')
    a.client.close()
    b.client.close()
  })
})

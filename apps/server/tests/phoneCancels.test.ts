// Cancels as the iPhone app sends them: its own modules (apps/mobile/lib)
// against a real simulator server. Only what is iOS itself is stood in for:
// storage, Face ID, the Secure Enclave keys and the native lock window.
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { AccountStore, mapOrder } from '@tasty-desk/core'
import type { BracketRequest, Order, OrderIntent, OrderRequest, Position } from '@tasty-desk/core/types'
import { rawToDer, type DeviceSigner } from '@tasty-desk/protocol'
import { createPairingCode } from '../src/auth'
import { device, fixture, limitBuy, rawOrder } from './fakeBroker'
import { makeSigner, pairClient, startServer, waitFor, type Harness, type TestClient } from './helpers'

const A1 = '5WT00001'
const MOBILE = join(import.meta.dir, '../../mobile')

// ------------------------------------------------------------------ the iPhone

interface Signed {
  /** the words of the Face ID prompt */
  prompt: string
  /** the lines of the review the signature covers */
  summary: string[]
}

const ios = {
  storage: new Map<string, string>(),
  state: 'active',
  listeners: new Set<(s: string) => void>(),
  unlock: undefined as undefined | ((ok: boolean) => void),
  keys: new Map<string, DeviceSigner>(),
  signed: [] as Signed[],
  /** while the Face ID prompt of an order action is up */
  onFaceId: undefined as undefined | (() => unknown)
}
const go = (state: 'active' | 'inactive' | 'background') => {
  ios.state = state
  for (const l of ios.listeners) l(state)
}
const keyInfo = (k: DeviceSigner) => ({ publicKey: k.publicKey, secureEnclave: true })

mock.module('one', () => ({
  getSystemScheme: () => 'dark',
  onUserSchemeChange: () => () => {},
  One: {
    Storage: {
      getItem: (k: string) => ios.storage.get(k) ?? null,
      setItem: (k: string, v: string) => void ios.storage.set(k, v),
      removeItem: (k: string) => void ios.storage.delete(k)
    },
    AppState: { current: () => ios.state, subscribe: (l: (s: string) => void) => (ios.listeners.add(l), () => ios.listeners.delete(l)) },
    LocalAuthentication: { canEvaluatePolicy: () => ({ available: true, biometryType: 'faceID' }), evaluatePolicy: () => new Promise<boolean>((r) => (ios.unlock = r)) }
  }
}))
mock.module('one/values', () => ({ Values: { value: (v: unknown) => ({ get: () => v, set: (n: unknown) => (v = n), subscribe: () => () => {} }) } }))
mock.module('react', () => ({ useSyncExternalStore: () => {}, useCallback: () => {}, useEffect: () => {}, useState: () => [] }))
mock.module(join(MOBILE, 'lib/lockWindow.ts'), () => ({ LockWindow: { update: async () => {}, cameBack: async () => {}, onUnlock: () => () => {}, onUse: () => () => {} } }))
mock.module(join(MOBILE, 'lib/keys.ts'), () => ({
  DeskKeys: {
    processStartMs: async () => 0,
    publicKey: async (tag: string) => (ios.keys.has(tag) ? keyInfo(ios.keys.get(tag)!) : null),
    ensureKey: async (tag: string) => {
      if (!ios.keys.has(tag)) ios.keys.set(tag, await makeSigner())
      return keyInfo(ios.keys.get(tag)!)
    },
    deleteKey: async (tag: string) => ios.keys.delete(tag),
    async sign(tag: string, data: Uint8Array, prompt: string) {
      const raw = await ios.keys.get(tag)!.sign(data)
      if (!tag.startsWith('trade')) return raw
      const [, kind, ...rest] = new TextDecoder().decode(data).split('\n')
      if (kind === 'trade') {
        ios.signed.push({ prompt, summary: JSON.parse(rest.at(-1)!).summary })
        const during = ios.onFaceId
        ios.onFaceId = undefined
        await during?.()
      }
      return rawToDer(raw)
    }
  }
}))

/** Imported by path, so that the server's type check does not take in the app and One. */
const load = (name: string) => import(join(MOBILE, `lib/${name}.ts`))
interface Phase {
  kind: string
  intent: OrderIntent
  note?: string
  messages: string[]
}
interface Target {
  accountNumber: string
  orderId?: string
  complexOrderId?: string
  after?: string
}
interface Phone {
  conn: { get(): { state: string; tradeKey: string; device: { id: string } | null }; set(f: (s: any) => object): void }
  getClient(): { ws: { close(): void; send(m: string): void; onmessage: unknown }; call(method: string, params: unknown): Promise<unknown>; submitConfirmed(...a: unknown[]): Promise<OrderIntent>; close(): void }
  pair(p: { url: string; code: string; name: string }): Promise<void>
  unpair(): Promise<void>
  setUpTradeKey(): Promise<void>
  start(): Promise<void>
  watchAppState(): () => void
  loadIntents(): Promise<void>
  lock: { get(): { locked: boolean } }
  lockNow(): void
  intents: { get(): OrderIntent[] }
  putIntents(...i: OrderIntent[]): void
  isOpen(i: OrderIntent, deviceId?: string): boolean
  outcomeOf(i: OrderIntent): { text: string; tone: string }
  cancelPhase: { get(): Phase }
  reviewCancel(t: Target): Promise<void>
  editCancel(): void
  sendCancel(): Promise<void>
  ticket: { get(): { legs: unknown[]; limit?: number } }
  ticketPhase: { get(): Phase }
  newTicket(d?: object): void
  review(): Promise<void>
  send(): Promise<void>
  changePhase: { get(): Phase }
  sendChange(): Promise<void>
  orderSheet: { get(): { kind: string } | null }
  openCancel(t: Target): void
  openChange(o: Order, price?: number): void
  closeOrderSheet(): void
  closeAnswered(): void
  screenMoved(): void
  brackets: { get(): { id: string; lost: { exit: string; text: string; ended: string[]; brief: string; unconfirmed?: true }[] }[] }
  dismissLost(id: string, l: object): void
  unseen: { get(): { words: string; intent: OrderIntent; notSent?: string }[] }
  showInTicket(p: Phase): () => void
  showInSheet(): () => void
  answerSeen(id: string): void
  reviewChange(o: Order, price: number): Promise<void>
  account: { get(): { accountNumber: string; orders: Order[] } | null }
  accountLive: { get(): boolean }
  recheck(i: OrderIntent): Promise<void>
  acknowledge(i: OrderIntent): Promise<void>
  isWorking(o: Order): boolean
  bracketMates(o: Order, orders: Order[]): Order[]
}

let h: Harness
let desk: TestClient
let app: Phone

async function launch() {
  app = Object.assign({}, await load('lock'), await load('conn'), await load('data'), await load('intents'), await load('orders'), await load('orderSheet'), await load('answers'), await load('state'), await load('brackets'))
  app.watchAppState()
}
/** Nothing of the app that ran until now goes on: its calls stay without an answer. */
function quit() {
  const phone = app?.getClient()
  if (phone) phone.call = () => new Promise(() => {})
  phone?.close()
  ios.listeners.clear()
}
/** iOS ended the app in the background, and its owner opens it again: only what is on disk is left. */
async function relaunch() {
  quit()
  for (const file of Object.keys(require.cache)) if (file.startsWith(join(MOBILE, 'lib/'))) delete require.cache[file]
  ios.state = 'active'
  const before = app
  await launch()
  expect(app.getClient).not.toBe(before.getClient)
  await app.start()
  await waitFor(() => app.conn.get().state === 'ready' && app.accountLive.get(), 5000, 'the phone to be connected')
}

async function pairWith(server: Harness) {
  await app.pair({ url: server.url, code: createPairingCode(server.store, { ttlMs: 60_000, permissions: ['read', 'preview', 'trade', 'modify'] }), name: 'iPhone' })
  await app.setUpTradeKey()
  await waitFor(() => app.conn.get().tradeKey === 'ready', 3000, 'trade key')
}

beforeAll(async () => {
  h = await startServer({ limits: { authPerMinute: 1000, orderActionsPerMinute: 10_000 } })
  await waitFor(() => h.server.session.status.api === 'connected', 10_000, 'simulator brokerage')
  desk = await pairClient(h, ['read', 'preview', 'trade', 'modify'], 'darwin')
  await launch()
  await pairWith(h)
})
afterAll(async () => {
  // The app asks about a lost answer every 5 s until the server knows. With the server gone that would go on into
  // the next test files, where Bun blames each refusal, though the app catches it, on an `expect().rejects` running then.
  quit()
  desk?.client.close()
  await h?.close()
  mock.restore()
})

// ------------------------------------------------------------------ the broker

const sim = () =>
  h.server.session.sim! as unknown as {
    faults: { on: string; kind: string }[]
    mutations: { method: string; path: string }[]
    allOrders(): any[]
    fillNow(id: number, fraction?: number): void
    setStatus(o: any, status: string): void
    createOrder(account: string, body: any, extra: any): any
  }
const deletes = () => sim().mutations.filter((m) => m.method === 'DELETE').length

const buy = (symbol: string, quantity: number, price: number): OrderRequest => ({
  orderType: 'Limit',
  timeInForce: 'Day',
  price,
  priceEffect: 'Debit',
  legs: [{ instrumentType: 'Equity', symbol, quantity, action: 'Buy to Open' }]
})

/** What a cancel is about, with the orders the simulator holds of it. */
interface Working {
  target: Target
  orders(): any[]
  open(): any[]
}

/** Working orders of the desktop, which the phone then cancels. */
async function placed(what: { order: OrderRequest } | { bracket: BracketRequest }): Promise<Working> {
  const i = await desk.client.preview({ accountNumber: A1, ...what })
  const { orderId, complexOrderId } = (await desk.client.submitIntent({ intentId: i.id, accountNumber: A1 })).broker!
  const orders = () => sim().allOrders().filter((o) => (complexOrderId ? String(o['complex-order-id']) === complexOrderId : String(o.id) === orderId))
  expect(orders()).toHaveLength(complexOrderId ? 3 : 1)
  return {
    target: { accountNumber: A1, ...(complexOrderId ? { complexOrderId } : { orderId }) },
    orders,
    open: () => orders().filter((o) => ['Received', 'Live', 'Contingent'].includes(o.status))
  }
}
const single = () => placed({ order: buy('AMD', 10, 1) })
const bracket = () => placed({ bracket: { entry: buy('AMD', 10, 1), takeProfit: 5000, stopLoss: 0.5, exitTif: 'GTC' } })

// ------------------------------------------------------------------ helpers

const phase = () => app.cancelPhase.get()
const mine = () => app.conn.get().device?.id
/** This intent as the phone has it now. */
const known = (id: string) => app.intents.get().find((i) => i.id === id)!
/** The notices of this test's cancels: one of an earlier test may still be settling, or on its way to a phone just paired again. */
const notices = () => app.intents.get().filter((i) => app.isOpen(i, mine()) && !earlier.has(i.id))
let earlier = new Set<string>()
const ids = (orders: any[]) => orders.map((o) => String(o.id)).sort()
/** The orders a review lists, one line each. */
const listed = (summary: string[]) => summary.flatMap((l) => /^#(\d+) /.exec(l)?.[1] ?? []).sort()

async function shown(w: Working, target: Target = w.target) {
  await app.reviewCancel(target)
  expect(phase().messages ?? []).toEqual([])
  expect(phase().kind).toBe('reviewed')
  expect(listed(phase().intent.summary)).toEqual(ids(w.open()))
  return phase().intent
}
const cancelled = (w: Working) => waitFor(() => !w.open().length && !w.orders().some((o) => o.status === 'Cancel Requested'), 3000, 'the orders to end')
const result = (id: string, r: string) => waitFor(() => known(id)?.broker?.cancelResult === r && known(id), 5000, `the cancel to be ${r}`)

beforeEach(async () => {
  go('active')
  await waitFor(() => app.conn.get().state === 'ready', 5000, 'the phone to be connected')
  ios.onFaceId = undefined
  ios.unlock = undefined
  ios.signed = []
  app.editCancel()
  earlier = new Set((h.store.db.query('SELECT id FROM intents').all() as { id: string }[]).map((i) => i.id))
  for (const o of sim().allOrders()) if (['Live', 'Contingent'].includes(o.status)) sim().setStatus(o, 'Cancelled')
})

// ------------------------------------------------------------------ the table

/** What happens between the review on screen and the result, and what then went out. */
const EVENTS: Record<string, (w: Working) => Promise<void>> = {
  async 'nothing else happens'(w) {
    const i = await shown(w)
    await app.sendCancel()
    expect(ios.signed.map((s) => s.summary)).toEqual([i.summary])
    expect(ios.signed[0].prompt).toMatch(/^Cancel .* · SIM · account …0001$/)
    await cancelled(w)
    const done = await result(i.id, 'cancelled')
    expect(app.outcomeOf(done)).toEqual({ text: 'Cancel: cancelled', tone: 'ok' })
    expect(deletes()).toBe(1)
    expect(notices()).toEqual([])
  },

  async 'an order is changed while Face ID is up'(w) {
    const i = await shown(w)
    const old = w.orders().at(-1)!
    ios.onFaceId = () => {
      const { 'complex-order-id': id, 'complex-order-tag': tag, 'trigger-id': trigger, 'oco-group': oco, status } = old
      if (!id) return sim().setStatus(Object.assign(old, { price: '1.05' }), 'Live')
      // the stop is moved: the old one goes, and a new one joins the same bracket
      sim().setStatus(old, 'Cancelled')
      const legs = old.legs.map(({ fills: _, 'remaining-quantity': __, ...l }: any) => l)
      const moved = sim().createOrder(A1, { ...old, 'stop-trigger': '0.6', legs }, { 'complex-order-id': id, 'complex-order-tag': tag, 'trigger-id': trigger, 'oco-group': oco })
      sim().setStatus(moved, status)
    }
    await app.sendCancel()
    await refusedThenReviewedAgain(w, i)
    expect(phase().intent.summary.join('\n')).toContain(w.target.orderId ? '$1.05' : 'trigger $0.60')
    await thenSent(w)
  },

  async 'an order fills in part while Face ID is up'(w) {
    let i = await shown(w)
    const [o] = w.orders()
    let [more, filled] = [0.4, 4]
    if (w.target.complexOrderId) {
      // a bracket's entry: its first fill makes a position, and that it will be without these exits is said before they go
      ios.onFaceId = () => sim().fillNow(o.id, 0.2)
      await app.sendCancel()
      await refusedThenReviewedAgain(w, i)
      i = phase().intent
      expect(phase().note).toContain(`The entry #${o.id} filled 2 of 10`)
      expect(i.summary).toContain(`The entry #${o.id} filled 2 of 10: after this cancel that position is without these exits`)
      ios.signed = []
      ;[more, filled] = [0.5, 6]
    }
    ios.onFaceId = () => sim().fillNow(o.id, more)
    await app.sendCancel()
    // what was signed covers it: there is only less left to cancel
    expect(ios.signed.map((s) => s.summary)).toEqual([i.summary])
    await cancelled(w)
    expect(deletes()).toBe(1)
    // and what the owner holds now is said, until they saw it
    const { text, tone } = app.outcomeOf(await result(i.id, w.target.orderId ? 'partial' : 'mixed'))
    expect(tone).toBe('bad')
    expect(text).toContain(`#${o.id} filled ${filled} of 10 (Cancelled)`)
    expect(notices().map((n) => n.id)).toEqual([i.id])
  },

  async 'an order fills completely while Face ID is up'(w) {
    const i = await shown(w)
    const [o] = w.orders()
    ios.onFaceId = () => sim().fillNow(o.id, 1)
    await app.sendCancel()
    if (w.target.orderId) {
      expect(deletes()).toBe(0)
      expect(phase()).toMatchObject({ kind: 'failed', messages: [`Cancel: FILLED before the cancel took effect · #${o.id} filled 10 of 10 (Filled)`, `Order ${o.id} is already Filled`] })
      return
    }
    // a bracket's entry: that the new position will be without these exits is said before they go
    await refusedThenReviewedAgain(w, i)
    expect(phase().note).toContain(`The entry #${o.id} filled 10 of 10`)
    expect(phase().intent.summary).toContain(`The entry #${o.id} filled 10 of 10: after this cancel that position is without these exits`)
    await thenSent(w)
  },

  async "tastytrade's answer is lost"(w) {
    const i = await shown(w)
    sim().faults.push({ on: 'cancel', kind: 'fail-before' })
    await app.sendCancel()
    expect(phase()).toMatchObject({ kind: 'sent', intent: { id: i.id, outcome: 'unknown' } })
    expect(notices().map((n) => n.id)).toEqual([i.id])
    // the phone does nothing more by itself, and the server takes no second cancel yet
    await app.reviewCancel(w.target)
    if (phase().kind === 'reviewed') await app.sendCancel()
    expect(deletes()).toBe(1)
    // another one, once the server has seen the orders still working, and only as it offers it
    await app.recheck(i)
    const [again, ...more] = known(i.id).cancelAgain ?? []
    expect(more).toEqual([])
    expect([...again.orders].sort()).toEqual(ids(w.open()))
    ios.signed = []
    const second = await shown(w, { accountNumber: A1, orderId: again.orderId, after: i.id })
    expect(second.summary[0]).toMatch(/earlier cancel.*unknown/i)
    expect(deletes()).toBe(1)
    await app.sendCancel()
    expect(ios.signed.map((s) => s.summary)).toEqual([second.summary])
    await cancelled(w)
    await result(second.id, 'cancelled')
    expect(deletes()).toBe(2)
  },

  async 'the phone goes to the background as it is sent'(w) {
    const i = await shown(w)
    const list = sim().mutations
    // iOS suspends the app with the request at tastytrade: its answer never arrives
    list.push = (...m) => {
      go('inactive')
      go('background')
      app.getClient().ws.close()
      delete (list as { push?: unknown }).push
      return list.push(...m)
    }
    await app.sendCancel()
    expect(deletes()).toBe(1)
    expect(phase()).toMatchObject({ kind: 'sent', note: expect.stringMatching(/outcome .* is unknown/) })
    expect(known(i.id).wasUnknown).toBe(true)
    expect(notices().map((n) => n.id)).toEqual([i.id])
    go('inactive')
    go('active')
    await waitFor(() => app.conn.get().state === 'ready', 5000, 'reconnect')
    await cancelled(w)
    const done = await result(i.id, 'cancelled')
    expect(app.outcomeOf(done).text).toBe('Cancel: cancelled')
    await waitFor(() => phase().kind === 'sent' && phase().intent.outcome === 'accepted', 6000, 'the sheet to follow')
    expect(ios.signed).toHaveLength(1)
    expect(deletes()).toBe(1)
    expect(notices()).toEqual([])
  },

  async 'the screen locks while Face ID is up'(w) {
    const i = await shown(w)
    ios.onFaceId = () => app.lockNow()
    await app.sendCancel()
    expect(app.lock.get().locked).toBe(true)
    // the review is still there, beneath the lock; nothing gets out from under it
    expect(phase()).toMatchObject({ kind: 'reviewed', intent: { id: i.id }, note: expect.stringMatching(/locked\. Nothing was sent/) })
    await app.sendCancel()
    expect(deletes()).toBe(0)
    expect(w.open()).toHaveLength(w.orders().length)
    await waitFor(() => ios.unlock, 1000, 'the unlock prompt')
    ios.unlock!(true)
    await waitFor(() => !app.lock.get().locked, 1000, 'unlock')
    expect(deletes()).toBe(0)
    await app.sendCancel()
    await cancelled(w)
    await result(i.id, 'cancelled')
    expect(deletes()).toBe(1)
  }
}

/** Nothing went out; the sheet says why and lists what is open now, for a signature of its own. */
async function refusedThenReviewedAgain(w: Working, first: OrderIntent) {
  expect(deletes()).toBe(0)
  expect(known(first.id).outcome).toBe('refused')
  expect(ios.signed.map((s) => s.summary)).toEqual([first.summary])
  const p = phase()
  expect(p.kind).toBe('reviewed')
  expect(p.note).toMatch(/changed since the review.*Nothing was sent/i)
  expect(p.intent.id).not.toBe(first.id)
  expect(p.intent.summary).not.toEqual(first.summary)
  expect(listed(p.intent.summary)).toEqual(ids(w.open()))
}
async function thenSent(w: Working) {
  const { summary } = phase().intent
  await app.sendCancel()
  expect(ios.signed.at(-1)!.summary).toEqual(summary)
  await cancelled(w)
  expect(deletes()).toBe(1)
}

for (const [target, place] of Object.entries({ 'an order': single, 'a bracket': bracket }))
  describe(`a cancel of ${target} from the iPhone`, () => {
    for (const [event, run] of Object.entries(EVENTS))
      it(`sends exactly what was shown and signed, or nothing: ${event}`, async () => {
        const w = await place()
        sim().mutations.length = 0
        await run(w)
      }, 15_000)
  })

it('an order that filled completely is not offered for cancel, whatever status it still has', () => {
  const o = (id: string, status: string, remainingQuantity: number) => ({ id, status, accountNumber: A1, complexOrderId: '9', legs: [{ symbol: 'AAPL', action: 'Buy to Open', quantity: 10, remainingQuantity }] }) as Order
  const orders = [o('1', 'Live', 0), o('2', 'Live', 6), o('3', 'Contingent', 10), o('4', 'Cancelled', 10)]
  expect(orders.filter(app.isWorking).map((x) => x.id)).toEqual(['2', '3'])
  expect(app.bracketMates(orders[1], orders).map((x) => x.id)).toEqual(['3'])
})

// ------------------------------------------------------------------ whatever becomes of the screen

/** A fold, a turn or another tab takes what is on the screen away while the server has the action. */
describe('the answer to a confirmed action is told although its screen went away', () => {
  /** `then` happens as the action leaves the phone, before anything can answer. */
  async function asItLeaves(run: () => Promise<void>, then: () => void) {
    const { ws } = app.getClient()
    const send = ws.send.bind(ws)
    ws.send = (m) => {
      send(m)
      if (m.includes('"orders.submit"')) then()
    }
    try {
      await run()
    } finally {
      ws.send = send
    }
  }
  const inAccount = async (id: string) => {
    await waitFor(() => app.accountLive.get() && app.account.get()?.orders.find((o) => o.id === id)?.editable, 3000, 'the order')
    return app.account.get()!.orders.find((o) => o.id === id)!
  }
  const AMD = { quantity: 10, legs: [{ instrument: { symbol: 'AMD', streamerSymbol: 'AMD', instrumentType: 'Equity' }, side: 'buy', ratio: 1 }], orderType: 'Limit', limit: 1, tif: 'Day' }

  for (const [name, gone] of Object.entries({ 'nothing happens to it': () => {}, 'its sheet goes away': () => app.editCancel(), 'its sheet is closed': () => app.closeOrderSheet() }))
    it(`a refused cancel of a waiting stop: ${name}`, async () => {
      const w = await bracket()
      const [entry] = w.orders()
      const stop = w.orders().find((o) => o['order-type'] === 'Stop')
      app.openCancel({ accountNumber: A1, orderId: String(stop.id) })
      await waitFor(() => phase().kind === 'reviewed', 3000, 'the review')
      const i = phase().intent
      const before = deletes()
      // the entry fills as it is signed: the stop is not what was reviewed any more
      ios.onFaceId = () => sim().fillNow(entry.id, 1)
      await asItLeaves(() => app.sendCancel(), gone)
      expect(known(i.id).outcome).toBe('refused')
      expect(deletes()).toBe(before)
      expect(app.orderSheet.get()).toMatchObject({ kind: 'cancel' })
      expect(phase()).toMatchObject({ kind: 'reviewed', note: expect.stringMatching(/^Not sent.*changed since the review/i) })
      // seen, and closed: gone
      app.closeOrderSheet()
      expect(app.orderSheet.get()).toBeNull()
      expect(phase().kind).toBe('editing')
    }, 15_000)

  it('a refused price change', async () => {
    const w = await single()
    app.openChange(await inAccount(w.target.orderId!), 1.05)
    await waitFor(() => app.changePhase.get().kind === 'reviewed', 3000, 'the review')
    const i = app.changePhase.get().intent
    ios.onFaceId = () => sim().fillNow(w.orders()[0].id, 0.5)
    await asItLeaves(() => app.sendChange(), () => app.closeOrderSheet())
    expect(app.orderSheet.get()).toMatchObject({ kind: 'change' })
    expect(app.changePhase.get()).toMatchObject({ kind: 'sent', intent: { id: i.id, outcome: 'refused' } })
    app.closeOrderSheet()
    expect(app.changePhase.get().kind).toBe('editing')
  }, 15_000)

  describe('and also when iOS ends the app before its owner is back', () => {
    interface Confirmed {
      /** the order it is about, as its notice names it */
      names: RegExp
      intent: OrderIntent
      send(): Promise<void>
      show(): () => void
      /** the order changes at the desk as this is signed */
      changed(): void
    }
    const confirmed: Record<string, () => Promise<Confirmed>> = {
      'a cancel of a stop': async () => {
        const w = await bracket()
        const stop = w.orders().find((o) => o['order-type'] === 'Stop')
        app.openCancel({ accountNumber: A1, orderId: String(stop.id) })
        await waitFor(() => phase().kind === 'reviewed', 3000, 'the review')
        const { intent } = phase()
        return { names: new RegExp(`#${stop.id}.*AMD`), intent, send: app.sendCancel, show: app.showInSheet, changed: () => sim().fillNow(w.orders()[0].id, 1) }
      },
      'a price change': async () => {
        const w = await single()
        app.openChange(await inAccount(w.target.orderId!), 1.05)
        await waitFor(() => app.changePhase.get().kind === 'reviewed', 3000, 'the review')
        const { intent } = app.changePhase.get()
        return { names: /AMD/, intent, send: app.sendChange, show: app.showInSheet, changed: () => sim().fillNow(w.orders()[0].id, 0.5) }
      }
    }
    for (const [name, make] of Object.entries(confirmed)) {
      /** Refused while the app is in the background. */
      async function refused() {
        const c = await make()
        const { id } = c.intent
        const before = sim().mutations.length
        ios.onFaceId = c.changed
        await asItLeaves(c.send, () => go('background'))
        expect(known(id).outcome).toBe('refused')
        expect(sim().mutations).toHaveLength(before)
        // the app is still there: its sheet says it, and nothing else does
        expect(app.orderSheet.get()).not.toBeNull()
        expect(notices()).toEqual([])
        return { ...c, id, before }
      }

      it(`${name}: restart with refusal received in background`, async () => {
        const { id, before, names } = await refused()
        const device = mine()
        for (let starts = 0; starts < 2; starts++) {
          await relaunch()
          expect(mine()).toBe(device)
          await waitFor(() => notices().length, 3000, 'the notice')
          expect(notices().map((i) => i.id)).toEqual([id])
          expect(app.outcomeOf(known(id)).text).toMatch(/^Never went out: .*since/)
          expect(known(id).summary.join(' ')).toMatch(names)
        }
        await app.acknowledge(known(id))
        expect(notices()).toEqual([])
        await relaunch()
        await app.loadIntents()
        expect(notices()).toEqual([])
        expect(sim().mutations).toHaveLength(before)
      }, 20_000)

      it(`${name}: seen in its sheet first, it is not said again`, async () => {
        const { show } = await refused()
        go('active')
        const away = show()
        await Bun.sleep(1100)
        away()
        await relaunch()
        await app.loadIntents()
        expect(notices()).toEqual([])
      }, 20_000)
    }
  })

  describe('an order from the ticket, and iOS ends the app before its owner is back', () => {
    /** Sent as the app goes to the background. */
    async function sendAway() {
      await waitFor(() => app.accountLive.get(), 3000, 'the account')
      app.newTicket(AMD)
      await app.review()
      const { id } = app.ticketPhase.get().intent
      await asItLeaves(() => app.send(), () => go('background'))
      expect(app.unseen.get()).toMatchObject([{ intent: { id } }])
      return id
    }

    it('accepted, and then rejected in the background', async () => {
      sim().faults.push({ on: 'submit', kind: 'reject-later' })
      const id = await sendAway()
      await waitFor(() => known(id).outcome === 'rejected', 3000, 'the late rejection')
      await relaunch()
      await app.loadIntents()
      expect(notices().map((i) => [i.id, i.outcome])).toEqual([[id, 'rejected']])
      await app.acknowledge(known(id))
      await relaunch()
      await app.loadIntents()
      expect(notices()).toEqual([])
    }, 20_000)

    it('accepted, and nothing else: no notice', async () => {
      await sendAway()
      await relaunch()
      await app.loadIntents()
      expect(notices()).toEqual([])
    }, 20_000)

    it('turned away by read-only mode: it never went out, whatever becomes of its review', async () => {
      const before = sim().mutations.length
      ios.onFaceId = () => desk.client.call('server.setReadOnly', { readOnly: true })
      const id = await sendAway()
      try {
        expect(app.unseen.get()).toMatchObject([{ notSent: expect.stringMatching(/^Read-only mode is on/) }])
        const says = () => app.outcomeOf(known(id)).text
        await relaunch()
        await app.loadIntents()
        expect(notices().map((i) => i.id)).toEqual([id])
        expect(says()).toMatch(/^Never went out: Read-only mode is on/)
        h.store.db.query('UPDATE intents SET expires_at = 1 WHERE id = ?').run(id)
        await relaunch()
        await app.loadIntents()
        expect(says()).toMatch(/^Never went out: Read-only mode is on/)
        await app.acknowledge(known(id))
        expect(notices()).toEqual([])
        await relaunch()
        await app.loadIntents()
        expect(notices()).toEqual([])
        expect(sim().mutations).toHaveLength(before)
      } finally {
        (h.server as any).session.setReadOnly(false, () => true)
      }
    }, 20_000)
  })

  it('a sheet closed before anything was confirmed forgets its review', async () => {
    const w = await single()
    app.openCancel(w.target)
    await waitFor(() => phase().kind === 'reviewed', 3000, 'the review')
    app.closeOrderSheet()
    expect(phase().kind).toBe('editing')
    app.openChange(await inAccount(w.target.orderId!), 1.05)
    await waitFor(() => app.changePhase.get().kind === 'reviewed', 3000, 'the review')
    app.closeOrderSheet()
    expect(app.changePhase.get().kind).toBe('editing')
    expect(app.orderSheet.get()).toBeNull()
  }, 15_000)

  describe('one that went as asked closes its sheet by itself', () => {
    /** Cancels an order and closes the sheet, as it does. What is told of it then. */
    async function cancel({ during = () => {}, after = () => {} } = {}) {
      const w = await single()
      // a fold from before it opened is nothing to it, but tells the last one, just closed
      app.screenMoved()
      for (const a of app.unseen.get()) app.answerSeen(a.intent.id)
      app.openCancel(w.target)
      await waitFor(() => phase().kind === 'reviewed', 3000, 'the review')
      await asItLeaves(() => app.sendCancel(), during)
      app.closeAnswered()
      expect(app.orderSheet.get()).toBeNull()
      after()
      const told = app.unseen.get()
      for (const a of told) app.answerSeen(a.intent.id)
      return told.map((a) => a.words)
    }
    const words = [expect.stringMatching(/^Cancel .*account …0001$/)]

    it('on a screen that stayed as it was, the order says the rest', async () => {
      expect(await cancel()).toEqual([])
    }, 15_000)

    // Orders can be up after the fold as well, with the order far out of view: it is told all the same
    it('the screen folded or turned: it is told until it is closed, wherever the order is now', async () => {
      expect(await cancel({ during: app.screenMoved })).toEqual(words)
      // a fold that ends as the sheet closes
      expect(await cancel({ after: app.screenMoved })).toEqual(words)
    }, 15_000)

    it('the app was in the background', async () => {
      expect(await cancel({ during: () => (ios.state = 'background') })).toEqual(words)
    }, 15_000)

    it('a price change too', async () => {
      const w = await single()
      app.openChange(await inAccount(w.target.orderId!), 1.05)
      await waitFor(() => app.changePhase.get().kind === 'reviewed', 3000, 'the review')
      const { id } = app.changePhase.get().intent
      app.screenMoved()
      await app.sendChange()
      expect(app.changePhase.get().intent.outcome).toBe('accepted')
      app.closeAnswered()
      expect(app.unseen.get()).toMatchObject([{ intent: { id } }])
      app.answerSeen(id)
    }, 15_000)
  })

  it('an order whose Face ID was cancelled first: "Not sent" is over as soon as it is sent again', async () => {
    await waitFor(() => app.accountLive.get(), 3000, 'the account')
    app.newTicket(AMD)
    await app.review()
    ios.onFaceId = () => Promise.reject(new Error('Cancelled. Nothing was sent.'))
    await app.send()
    expect(app.unseen.get()).toMatchObject([{ notSent: expect.stringContaining('Nothing was sent') }])
    let during: unknown
    await asItLeaves(() => app.send(), () => (during = app.unseen.get()))
    expect(during).toEqual([])
    expect(app.unseen.get()).toMatchObject([{ intent: { outcome: 'accepted' } }])
    expect(app.unseen.get()[0].notSent).toBeUndefined()
    app.answerSeen(app.unseen.get()[0].intent.id)
    app.newTicket()
  }, 15_000)

  it('an order from the ticket: through a new order on it, until it is closed', async () => {
    await waitFor(() => app.accountLive.get(), 3000, 'the account')
    app.newTicket(AMD)
    await app.review()
    const i = app.ticketPhase.get().intent
    sim().faults.push({ on: 'submit', kind: 'reject-later' })
    const fold = app.showInTicket(app.ticketPhase.get())
    await asItLeaves(() => app.send(), fold)
    expect(app.ticketPhase.get()).toMatchObject({ kind: 'sent', intent: { id: i.id } })
    app.newTicket()
    expect(app.unseen.get()).toMatchObject([{ words: expect.stringMatching(/BUY.*AMD.*account …0001$/), intent: { id: i.id } }])
    // and what it says goes on with the order
    await waitFor(() => known(i.id).outcome === 'rejected', 3000, 'the late rejection')
    app.answerSeen(i.id)
    expect(app.unseen.get()).toEqual([])
  }, 15_000)
})

// ------------------------------------------------------------------ an exit that is gone

describe('an entry that filled does not hide that its bracket lost an exit', () => {
  const AMD = { quantity: 10, legs: [{ instrument: { symbol: 'AMD', streamerSymbol: 'AMD', instrumentType: 'Equity' }, side: 'buy', ratio: 1 }], orderType: 'Limit', limit: 1, tif: 'Day', bracket: { takeProfit: 5000, stopLoss: 0.5 } }
  /** A bracket this phone sent from its ticket. */
  async function sentBracket() {
    await waitFor(() => app.accountLive.get(), 3000, 'the account')
    app.newTicket(AMD)
    await app.review()
    expect(app.ticketPhase.get()).toMatchObject({ kind: 'reviewed' })
    const i = app.ticketPhase.get().intent
    await app.send()
    app.newTicket()
    app.answerSeen(i.id)
    const { complexOrderId } = known(i.id).broker!
    const [entry, profit, stop] = sim().allOrders().filter((o) => String(o['complex-order-id']) === complexOrderId)
    return { id: i.id, complexOrderId, entry, profit, stop }
  }
  const lost = (id: string) => app.brackets.get().find((b) => b.id === id)?.lost ?? []
  const reject = (o: any) => sim().setStatus(Object.assign(o, { 'reject-reason': 'Exchange closed' }), 'Rejected')

  it('the stop is rejected: told until it is dismissed, also after the connection was lost and after pairing again', async () => {
    const b = await sentBracket()
    sim().fillNow(b.entry.id, 1)
    await waitFor(() => app.account.get()?.orders.find((o) => o.id === String(b.stop.id))?.status === 'Live', 3000, 'the exits to work')
    expect(lost(b.id)).toEqual([])
    reject(b.stop)
    await waitFor(() => lost(b.id).length, 3000, 'the loss')
    const text = `No stop loss is working for bracket #${b.complexOrderId} (AMD, …0001). Ended: #${b.stop.id} Rejected: Exchange closed.`
    expect(lost(b.id).map((l) => l.text)).toEqual([text])
    expect(app.outcomeOf(known(b.id)).text).toMatch(/^Filled/)

    app.getClient().ws.close()
    await waitFor(() => app.conn.get().state !== 'ready', 5000, 'disconnect')
    expect(lost(b.id).map((l) => l.text)).toEqual([text])
    await waitFor(() => app.conn.get().state === 'ready' && app.accountLive.get(), 5000, 'reconnect')

    await app.unpair()
    await pairWith(h)
    await waitFor(() => app.accountLive.get() && known(b.id), 5000, 'the bracket')
    expect(lost(b.id).map((l) => l.text)).toEqual([text])

    app.dismissLost(b.id, lost(b.id)[0])
    sim().fillNow(b.profit.id, 0.5)
    await waitFor(() => app.account.get()?.orders.find((o) => o.id === String(b.profit.id))?.legs[0].remainingQuantity === 5, 3000, 'the next report')
    expect(lost(b.id)).toEqual([])
  }, 20_000)

  it('it is rejected while the phone is away', async () => {
    const b = await sentBracket()
    app.getClient().close()
    sim().fillNow(b.entry.id, 1)
    reject(b.stop)
    go('background')
    go('active')
    await waitFor(() => lost(b.id).length, 8000, 'the loss')
    expect(lost(b.id)[0]).toMatchObject({ exit: 'stop loss', ended: [String(b.stop.id)] })
  }, 15_000)

  it('the server dropped its record after 90 days, and then the stop is cancelled elsewhere', async () => {
    const b = await sentBracket()
    sim().fillNow(b.entry.id, 1)
    await waitFor(() => app.account.get()?.orders.find((o) => o.id === String(b.stop.id))?.status === 'Live', 3000, 'the exits to work')
    await app.unpair()
    h.store.db.query('UPDATE intents SET created_at = ? WHERE id = ?').run(Date.now() - 91 * 86400_000, b.id)
    h.server.engine.intents.prune()
    await pairWith(h)
    await waitFor(() => app.accountLive.get(), 5000, 'the account')
    await expect(app.getClient().call('intents.get', { intentId: b.id })).rejects.toThrow()
    expect(known(b.id)).toBeUndefined()
    expect(lost(b.id)).toEqual([])
    sim().setStatus(b.stop, 'Cancelled')
    await waitFor(() => lost(b.id).length, 8000, 'the loss')
    expect(lost(b.id).map((l) => l.text)).toEqual([`No stop loss is working for bracket #${b.complexOrderId} (AMD, …0001). Ended: #${b.stop.id} Cancelled.`])
  }, 25_000)

  for (const [name, end] of Object.entries({
    'the bracket is cancelled from the phone': async (b: Awaited<ReturnType<typeof sentBracket>>) => {
      await app.reviewCancel({ accountNumber: A1, complexOrderId: b.complexOrderId })
      await app.sendCancel()
    },
    'the take profit fills': async (b: Awaited<ReturnType<typeof sentBracket>>) => sim().fillNow(b.profit.id, 1)
  }))
    it(`${name}: nothing is said, and it is not followed any more`, async () => {
      const b = await sentBracket()
      sim().fillNow(b.entry.id, 1)
      await waitFor(() => app.account.get()?.orders.find((o) => o.id === String(b.stop.id))?.status === 'Live', 3000, 'the exits to work')
      await end(b)
      const told: unknown[] = []
      await waitFor(() => (told.push(...lost(b.id)), !app.brackets.get().some((x) => x.id === b.id)), 8000, 'it to be over')
      expect(told).toEqual([])
  }, 15_000)
})

// ------------------------------------------------------------------ what a cancel came to

describe('a cancel that did not simply cancel stays on the iPhone until it was seen as it is', () => {
  /** This many newer order actions than the cancel. */
  async function newer(n: number) {
    for (let k = 0; k < n; k += 50) await Promise.all(Array.from({ length: Math.min(50, n - k) }, () => desk.client.preview({ accountNumber: A1, order: buy('MSFT', 1, 1) })))
    await app.loadIntents()
  }

  it('partly filled before it was cancelled', async () => {
    const w = await single()
    const i = await shown(w)
    sim().faults.push({ on: 'cancel', kind: 'fill-first' })
    await app.sendCancel()
    const done = await result(i.id, 'partial')
    expect(app.outcomeOf(done)).toEqual({ text: `Cancel: partly filled, rest cancelled · #${w.target.orderId} filled 5 of 10 (Cancelled)`, tone: 'bad' })
    await newer(210)
    expect(notices().map((n) => n.id)).toEqual([i.id])
    await app.acknowledge(known(i.id))
    expect(notices()).toEqual([])
  }, 30_000)

  it('unknown, hidden, then filled', async () => {
    const w = await single()
    const i = await shown(w)
    sim().faults.push({ on: 'cancel', kind: 'fail-before' })
    await app.sendCancel()
    await app.acknowledge(known(i.id))
    expect(notices()).toEqual([])
    sim().fillNow(w.orders()[0].id, 0.5)
    await waitFor(() => notices().length, 5000, 'the notice to come back')
    expect(known(i.id).outcome).toBe('unknown')
    expect(app.outcomeOf(known(i.id)).text).toContain(`#${w.target.orderId} filled 5 of 10`)
    await app.acknowledge(known(i.id))
    expect(notices()).toEqual([])
  }, 15_000)

  it('lost on its way and hidden as unknown, then expired unsent: that is shown, until it is hidden too', async () => {
    const w = await single()
    const i = await shown(w)
    const sent = deletes()
    // the connection drops as the phone sends it: the server never gets it
    const ws = app.getClient().ws
    const send = ws.send.bind(ws)
    ws.send = (m) => (m.includes('"orders.submit"') ? ws.close() : send(m))
    await app.sendCancel()
    expect(notices().map((n) => n.id)).toEqual([i.id])
    await waitFor(() => app.conn.get().state === 'ready', 5000, 'reconnect')
    expect(h.server.engine.get(null, i.id).outcome).toBe('reviewed')
    await app.acknowledge(known(i.id))
    expect(notices()).toEqual([])
    expect(known(i.id).outcome).toBe('unknown')
    // its review runs out
    h.store.db.query('UPDATE intents SET expires_at = 1 WHERE id = ?').run(i.id)
    expect(h.server.engine.get(null, i.id).outcome).toBe('expired')
    await waitFor(() => notices().length, 5000, 'the notice that it was never sent')
    expect(app.outcomeOf(known(i.id))).toEqual({ text: 'Never went out: the review expired', tone: 'bad' })
    expect(deletes()).toBe(sent)
    expect(w.open()).toHaveLength(1)
    await app.acknowledge(known(i.id))
    expect(notices()).toEqual([])
  }, 15_000)

  it('partly filled, and then it expired while the outcome was unknown: no cancel is claimed', async () => {
    const w = await single()
    const i = await shown(w)
    const [o] = w.orders()
    sim().faults.push({ on: 'cancel', kind: 'fail-before' })
    await app.sendCancel()
    sim().fillNow(o.id, 0.4)
    sim().setStatus(o, 'Expired')
    expect(app.outcomeOf(await result(i.id, 'partial')).text).toBe(`Cancel: partly filled, rest expired · #${o.id} filled 4 of 10 (Expired)`)
  }, 15_000)

  it('ended without a fill: no fill is claimed', async () => {
    const w = await bracket()
    const i = await shown(w)
    // the first two are cancelled, the last one expires instead
    const last = w.orders().at(-1)!
    const off = setInterval(() => last.status === 'Cancel Requested' && sim().setStatus(last, 'Expired'), 5)
    await app.sendCancel()
    const done = await result(i.id, 'mixed').finally(() => clearInterval(off))
    const { text, tone } = app.outcomeOf(done)
    expect(tone).toBe('bad')
    expect(text).toContain(`#${last.id} Expired`)
    expect(text).not.toMatch(/filled|positions/)
    expect(notices().map((n) => n.id)).toEqual([i.id])
  }, 15_000)
})

describe('what the iPhone sent is still told after it was paired again', () => {
  /** A cancel that came too late for half of the order, not dismissed. */
  async function tooLate() {
    const w = await single()
    const i = await shown(w)
    sim().faults.push({ on: 'cancel', kind: 'fill-first' })
    await app.sendCancel()
    await result(i.id, 'partial')
    return i.id
  }
  async function toldOnce(id: string, sent: number) {
    await waitFor(() => notices().some((n) => n.id === id), 5000, 'the notice')
    expect(app.outcomeOf(known(id)).text).toContain('partly filled')
    await app.acknowledge(known(id))
    expect(notices()).toEqual([])
    expect(deletes()).toBe(sent)
  }

  it('as another device of the same server', async () => {
    const id = await tooLate()
    const [device, sent] = [mine(), deletes()]
    await app.unpair()
    expect(app.intents.get()).toEqual([])
    await pairWith(h)
    expect(mine()).not.toBe(device)
    await toldOnce(id, sent)
  }, 15_000)

  it('with another server, and back', async () => {
    const id = await tooLate()
    const sent = deletes()
    const other = await startServer({ limits: { authPerMinute: 1000, orderActionsPerMinute: 10_000 } })
    try {
      await pairWith(other)
      await app.loadIntents()
      expect(app.intents.get()).toEqual([])
    } finally {
      await app.unpair()
      await pairWith(h)
      await other.close()
    }
    await toldOnce(id, sent)
  }, 20_000)
})

it('a server that comes back in another environment: what was shown of the last one goes', async () => {
  const w = await single()
  const i = await shown(w)
  app.editCancel()
  app.putIntents({ ...i, id: 'live', env: 'production', outcome: 'pending' })
  expect(notices().map((n) => n.id)).toContain('live')
  // as this phone knew it before the server was set up anew
  app.conn.set((c) => ({ ...c, status: { ...c.status, env: 'production' } }))
  app.getClient().ws.close()
  await waitFor(() => app.conn.get().state !== 'ready', 5000, 'disconnect')
  await waitFor(() => app.conn.get().state === 'ready', 5000, 'reconnect')
  expect(notices().map((n) => n.id)).not.toContain('live')
}, 15_000)

describe('a report without a known outcome', () => {
  const AMD = { quantity: 10, legs: [{ instrument: { symbol: 'AMD', streamerSymbol: 'AMD', instrumentType: 'Equity' }, side: 'buy', ratio: 1 }], orderType: 'Limit', limit: 1, tif: 'Day' }
  /** What arrives passes through `change`, until the function it gives back is called. */
  function arriving(change: (m: any) => void) {
    const { ws } = app.getClient()
    const receive = ws.onmessage as (e: { data: unknown }) => unknown
    ws.onmessage = (e: { data: unknown }) => {
      if (typeof e.data !== 'string') return receive.call(ws, e)
      const m = JSON.parse(e.data)
      change(m)
      return receive.call(ws, { data: JSON.stringify(m) })
    }
    return () => (ws.onmessage = receive)
  }
  const says = () => app.outcomeOf(app.ticketPhase.get().intent).text

  for (const [name, outcome] of [['no outcome', undefined], ['an outcome this app does not know', 'held']] as const)
    it(`the answer to a send with ${name}: the order is live, and never reads "Not sent"`, async () => {
      await waitFor(() => app.accountLive.get(), 5000, 'the account')
      app.newTicket(AMD)
      await app.review()
      const { id } = app.ticketPhase.get().intent
      sim().mutations.length = 0
      const said = new Set<string>()
      const follow = (app.ticketPhase as unknown as { subscribe(f: () => void): () => void }).subscribe(() => app.ticketPhase.get().kind === 'sent' && said.add(says()))
      let changed = 0
      const stop = arriving((m) => {
        if (m.t !== 'res' || m.result?.id !== id || changed) return
        changed++
        m.result.outcome = outcome
      })
      try {
        await app.send()
      } finally {
        stop()
      }
      await waitFor(() => says().startsWith('Sent · order'), 3000, 'the result')
      follow()
      expect(changed).toBe(1)
      expect([...said].filter((x) => /Not sent|Never went out/.test(x))).toEqual([])
      expect(known(id)).toMatchObject({ outcome: 'accepted' })
      expect(notices().map((n) => n.id)).not.toContain(id)
      expect(sim().mutations.filter((m) => m.method === 'POST')).toHaveLength(1)
    }, 15_000)

  it('an event: what was known stays, and the intent is asked for again', async () => {
    const w = await single()
    const i = await shown(w)
    const asked: string[] = []
    const c = app.getClient()
    const call = c.call.bind(c)
    c.call = (method, params) => {
      if (method === 'intents.get') asked.push((params as { intentId: string }).intentId)
      return call(method, params)
    }
    // from the first event on, none says what happened
    const stop = arriving((m) => m.t === 'evt' && m.name === 'intent' && delete m.data.outcome)
    try {
      await app.sendCancel()
      await result(i.id, 'cancelled')
      expect(asked).toContain(i.id)
      expect(known(i.id).outcome).toBe('accepted')
    } finally {
      stop()
      c.call = call
    }
  }, 15_000)
})

describe('Trade belongs to the server and environment it came from', () => {
  const NVDA = { quantity: 10, legs: [{ instrument: { symbol: 'NVDA', streamerSymbol: 'NVDA', instrumentType: 'Equity' }, side: 'buy', ratio: 1 }], orderType: 'Limit', limit: 1, tif: 'Day' }
  const AMD = { ...NVDA, limit: 2, legs: [{ ...NVDA.legs[0], instrument: { symbol: 'AMD', streamerSymbol: 'AMD', instrumentType: 'Equity' } }] }
  const live = () => waitFor(() => app.accountLive.get(), 5000, 'the account')
  const nothingOnTrade = () => {
    expect([app.ticketPhase, app.changePhase, app.cancelPhase].map((p) => p.get().kind)).toEqual(['editing', 'editing', 'editing'])
    expect(app.ticket.get().legs).toEqual([])
  }
  async function reviewed(draft: object) {
    await live()
    app.newTicket(draft)
    await app.review()
    expect(app.ticketPhase.get()).toMatchObject({ kind: 'reviewed' })
    return app.ticketPhase.get().intent
  }
  /** On another desk, whose account has the same number, and home again. */
  async function away(there: (other: Harness) => unknown) {
    const other = await startServer({ name: 'Other desk', limits: { authPerMinute: 1000, orderActionsPerMinute: 10_000 } })
    try {
      await app.unpair()
      await pairWith(other)
      await live()
      expect(app.account.get()!.accountNumber).toBe(A1)
      await app.loadIntents()
      await there(other)
    } finally {
      await app.unpair()
      await pairWith(h)
      await other.close()
    }
  }
  /** The answer to a call comes when it is let through, wherever the phone is by then. */
  function held() {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    return { gate, release: async () => (release(), await Bun.sleep(20)) }
  }
  beforeEach(() => app.newTicket())

  it('a result', async () => {
    const i = await reviewed(NVDA)
    await app.send()
    expect(app.ticketPhase.get()).toMatchObject({ kind: 'sent', intent: { id: i.id, outcome: 'accepted' } })
    await away(nothingOnTrade)
  }, 20_000)

  it('a review with its fees, buying power and warnings, and the ticket it was made from', async () => {
    await reviewed(NVDA)
    await away(nothingOnTrade)
  }, 20_000)

  it('the reviews of a cancel and of a price change, and why one failed', async () => {
    const w = await single()
    await shown(w)
    await waitFor(() => app.account.get()!.orders.some((o) => o.id === w.target.orderId), 3000, 'the order')
    await app.reviewChange(app.account.get()!.orders.find((o) => o.id === w.target.orderId)!, 1.1)
    expect(app.changePhase.get().kind).toBe('reviewed')
    await away(async () => {
      nothingOnTrade()
      await app.reviewChange({ editable: false } as never, 2)
      expect(app.changePhase.get().kind).toBe('failed')
    })
    nothingOnTrade()
  }, 20_000)

  it('a review whose answer comes after the switch', async () => {
    await live()
    app.newTicket(NVDA)
    const c = app.getClient()
    const call = c.call.bind(c)
    const { gate, release } = held()
    let asked!: () => void
    const answered = new Promise<void>((r) => (asked = r))
    c.call = async (method, params) => {
      const answer = await call(method, params)
      if (method === 'orders.preview') {
        asked()
        await gate
      }
      return answer
    }
    const review = app.review()
    await answered
    await away(async () => {
      nothingOnTrade()
      const mine = await reviewed(AMD)
      await release()
      await review
      expect(app.ticketPhase.get()).toMatchObject({ kind: 'reviewed', intent: { id: mine.id } })
    })
  }, 20_000)

  /** Send at home, leave before the answer, and see to an order of its own at the other desk meanwhile. */
  async function leaveWhileSending(sent: () => Promise<void>, then: () => unknown) {
    const i = await reviewed(NVDA)
    sim().mutations.length = 0
    const send = app.send()
    await sent()
    expect(app.ticketPhase.get().kind).toBe('sending')
    await away(async (other) => {
      nothingOnTrade()
      const mine = await reviewed(AMD)
      await then()
      await send
      expect(app.ticketPhase.get()).toMatchObject({ kind: 'reviewed', intent: { id: mine.id } })
      expect(known(i.id)).toBeUndefined()
      await app.send()
      expect(app.ticketPhase.get()).toMatchObject({ kind: 'sent', intent: { id: mine.id, outcome: 'accepted' } })
      expect((other.server.session.sim as unknown as ReturnType<typeof sim>).mutations).toHaveLength(1)
    })
    nothingOnTrade()
    await waitFor(() => known(i.id), 3000, 'the result, back home')
    expect(known(i.id).outcome).toBe('accepted')
    expect(sim().mutations.filter((m) => m.method === 'POST')).toHaveLength(1)
    return i
  }

  it('a send whose answer comes after the switch', async () => {
    const c = app.getClient()
    const submit = c.submitConfirmed.bind(c)
    const { gate, release } = held()
    let left!: () => void
    const out = new Promise<void>((r) => (left = r))
    c.submitConfirmed = async (...a) => {
      const answer = await submit(...a)
      left()
      await gate
      return answer
    }
    await leaveWhileSending(() => out, release)
  }, 20_000)

  it('a send whose answer never comes: it is told at home, and only there', async () => {
    const { ws } = app.getClient()
    const send = ws.send.bind(ws)
    let left!: () => void
    const out = new Promise<void>((r) => (left = r))
    ws.send = (m) => {
      if (m.includes('"orders.submit"')) {
        ws.onmessage = null
        left()
      }
      send(m)
    }
    const arrived = async () => void (await waitFor(() => sim().mutations.some((m) => m.method === 'POST'), 3000, 'the order at the simulator'))
    const i = await leaveWhileSending(() => out.then(arrived), () => {})
    expect(notices().map((n) => n.id)).toEqual([i.id])
  }, 20_000)

  it('when the same server comes back in another environment', async () => {
    await reviewed(NVDA)
    app.conn.set((c) => ({ ...c, status: { ...c.status, env: 'production' } }))
    app.getClient().ws.close()
    await waitFor(() => app.conn.get().state !== 'ready', 5000, 'disconnect')
    expect(app.ticketPhase.get().kind).toBe('reviewed')
    await waitFor(() => app.conn.get().state === 'ready', 5000, 'reconnect')
    nothingOnTrade()
  }, 20_000)

  it('but losing the connection to the same one changes nothing', async () => {
    const i = await reviewed(NVDA)
    app.getClient().ws.close()
    await waitFor(() => app.conn.get().state !== 'ready', 5000, 'disconnect')
    await waitFor(() => app.conn.get().state === 'ready', 5000, 'reconnect')
    expect(app.ticketPhase.get()).toMatchObject({ kind: 'reviewed', intent: { id: i.id } })
  }, 20_000)
})

describe('a position on the phone after its order filled', () => {
  const AAPL = 'AAPL'
  const held = () => (app.account.get() as unknown as { positions: Position[] }).positions.find((p) => p.symbol === AAPL)
  /** Sells `quantity` AAPL and fills it. `missed`: the report of the position does not arrive. What the phone showed until it knew, and the reads it took. */
  async function sold(quantity: number, missed: boolean) {
    const s = sim() as any
    const { viewOf } = await load('pnl')
    const w = await placed({ order: { orderType: 'Limit', timeInForce: 'Day', price: 9999, priceEffect: 'Credit', legs: [{ instrumentType: 'Equity', symbol: AAPL, quantity, action: 'Sell to Close' }] } })
    await waitFor(() => app.account.get()!.orders.some((o) => o.id === w.target.orderId && o.status === 'Live'), 3000, 'the order')
    const { push, request } = s
    let reads = 0
    s.request = function (m: string, path: string, ...rest: any[]) {
      if (path.endsWith('/positions') && !rest[0]?.query?.['include-closed-positions']) reads++
      return request.call(this, m, path, ...rest)
    }
    try {
      s.push = function (type: string, data: unknown) {
        if (!missed || type !== 'CurrentPosition') push.call(s, type, data)
      }
      s.fillNow(Number(w.target.orderId))
      s.push = push
      await waitFor(() => app.account.get()!.orders.some((o) => o.id === w.target.orderId && o.status === 'Filled'), 3000, 'the fill')
      const p = held()
      const first = p && { quantity: p.quantity, stale: viewOf(p, { bid: 1, ask: 2 }, true).stale }
      await Bun.sleep(1500)
      return { first, reads, after: held() && { quantity: held()!.quantity, stale: !!held()!.stale } }
    } finally {
      delete s.push
      delete s.request
    }
  }

  it('is not current until it is read again when the report of it is missed, and then is gone', async () => {
    await waitFor(() => app.accountLive.get() && held()?.quantity === 100, 3000, 'the position')
    expect(await sold(40, false)).toEqual({ first: { quantity: 60, stale: false }, reads: 0, after: { quantity: 60, stale: false } })
    expect(await sold(60, true)).toEqual({ first: { quantity: 60, stale: true }, reads: 1, after: undefined })
  }, 20_000)
})

// One report of tastytrade leaves out a leg, and the read that would complete it is still on its way.
describe('an order reported without some of its legs, as the iPhone tells it', () => {
  const leg = (symbol: string, side: 'buy' | 'sell') => ({ instrument: { symbol, instrumentType: symbol === 'AMD' ? 'Equity' : 'Equity Option', streamerSymbol: symbol }, side, ratio: 1 })
  const order = (id: string) => app.account.get()!.orders.find((o) => o.id === id)
  const lost = (id: string) => app.brackets.get().find((b) => b.id === id)?.lost.map((l) => l.text) ?? []
  const raw = (id: string) => sim().allOrders().find((o) => String(o.id) === id)

  const readsOrders = (method: string, path: string) => method === 'GET' && path.includes('orders')
  /** The reads of orders that tastytrade has not answered yet. */
  const underWay = new Set<Promise<unknown>>()
  let untracked: unknown
  beforeAll(() => {
    const s = sim() as any
    const request = (untracked = s.request) as (...args: unknown[]) => Promise<unknown>
    s.request = function (method: string, path: string, ...rest: unknown[]) {
      const answer = request.call(s, method, path, ...rest)
      if (readsOrders(method, path)) {
        underWay.add(answer)
        const over = () => void underWay.delete(answer)
        answer.then(over, over)
      }
      return answer
    }
  })
  afterAll(() => void ((sim() as any).request = untracked))

  /** The next report that `match` is about lacks what `omit` takes, and no order list is read until `during` is over. */
  async function reportedWithout(match: (o: any) => boolean, omit: (o: any) => void, act: () => void, during: () => Promise<void>) {
    const s = sim() as any
    const { push, request } = s
    let arrive!: () => void
    const read = new Promise<void>((r) => (arrive = r))
    let n = 0
    s.push = function (kind: string, o: any, ...rest: unknown[]) {
      if (kind === 'Order' && !n && match(o)) {
        o = structuredClone(o)
        omit(o)
        n++
      }
      return push.call(s, kind, o, ...rest)
    }
    s.request = async function (method: string, path: string, ...rest: unknown[]) {
      if (readsOrders(method, path)) await read
      return request.call(s, method, path, ...rest)
    }
    try {
      // One already under way would tell how the order is after `act`: the simulator works its answer out last.
      while (underWay.size) await Promise.allSettled(underWay)
      await Bun.sleep(0)
      act()
      s.push = push
      expect(n).toBe(1)
      await during()
    } finally {
      s.push = push
      s.request = request
      arrive()
    }
  }

  async function sent(draft: object) {
    await waitFor(() => app.accountLive.get(), 3000, 'the account')
    app.newTicket({ orderType: 'Limit', tif: 'Day', ...draft })
    await app.review()
    expect(app.ticketPhase.get().kind).toBe('reviewed')
    const { id } = app.ticketPhase.get().intent
    await app.send()
    return id
  }
  beforeEach(() => void ((sim() as any).matching = false))
  afterAll(() => void ((sim() as any).matching = true))

  it('a stop that starts to work is not said to be gone', async () => {
    const id = await sent({ quantity: 10, limit: 220, legs: [leg('AMD', 'buy')], bracket: { takeProfit: 5000, stopLoss: 0.5 } })
    const group = known(id).broker!.complexOrderId
    const [entry, , stop] = sim().allOrders().filter((o) => String(o['complex-order-id']) === group)
    await waitFor(() => order(String(stop.id))?.status === 'Contingent', 3000, 'the stop to wait')
    await reportedWithout((o) => o.id === stop.id && o.status === 'Live', (o) => delete o.legs, () => sim().fillNow(entry.id), async () => {
      await waitFor(() => order(String(stop.id))?.missingLegs?.length && lost(id).length, 3000, 'a notice')
      expect(lost(id)).toEqual([expect.stringMatching(new RegExp(`^It is not confirmed that a stop loss is working for bracket #${group} \\(AMD, .*\\): tastytrade's last report of #${stop.id} leaves out what it is for\\.`))])
    })
    await waitFor(() => !order(String(stop.id))?.uncertain && !lost(id).length, 5000, 'the whole report')
  }, 15_000)

  it.each([false, true])('a take profit that reads as filled for 4 of 10 keeps the bracket followed until it is known what closed (dismissed meanwhile: %s)', async (dismissed) => {
    const id = await sent({ quantity: 10, limit: 220, legs: [leg('AMD', 'buy')], bracket: { takeProfit: 5000, stopLoss: 0.5 } })
    const group = known(id).broker!.complexOrderId
    const [entry, profit, stop] = sim().allOrders().filter((o) => String(o['complex-order-id']) === group)
    const said = () => app.brackets.get().find((b) => b.id === id)?.lost ?? []
    sim().fillNow(entry.id)
    await waitFor(() => order(String(profit.id))?.status === 'Live', 3000, 'the exits to work')
    sim().setStatus(stop, 'Cancelled')
    sim().fillNow(profit.id, 0.4)
    await waitFor(() => order(String(stop.id))?.status === 'Cancelled' && order(String(profit.id))?.legs[0]?.remainingQuantity === 6, 3000, 'six left')
    const four = (o: any) => {
      o.status = 'Filled'
      o.legs[0].quantity = '4'
      o.legs[0]['remaining-quantity'] = '0'
      o['updated-at']--
    }
    await reportedWithout((o) => o.id === profit.id, four, () => sim().setStatus(profit, 'Cancelled'), async () => {
      await waitFor(() => order(String(profit.id))?.uncertain && said().length === 2, 8000, 'both to be in doubt')
      expect(said().map((l) => l.brief)).toEqual([`Take profit not confirmed · #${group}`, `Stop loss not confirmed · #${group}`])
      if (dismissed) for (const l of said()) app.dismissLost(id, l)
    })
    await waitFor(() => order(String(profit.id))?.status === 'Cancelled' && !order(String(profit.id))?.uncertain && said().every((l) => !l.unconfirmed) && said().length === 2, 12_000, 'the correction')
    expect(said().map((l) => l.brief)).toEqual([`No take profit working · #${group}`, `No stop loss working · #${group}`])
  }, 30_000)

  /** A bracket for 10 of which the stop is gone and the take profit works, with `part` of it filled; and whether the phone ever stopped following it. */
  async function oneExit(part: number) {
    const id = await sent({ quantity: 10, limit: 220, legs: [leg('AMD', 'buy')], bracket: { takeProfit: 5000, stopLoss: 0.5 } })
    const group = known(id).broker!.complexOrderId
    const [entry, profit, stop] = sim().allOrders().filter((o) => String(o['complex-order-id']) === group)
    const now = () => order(String(profit.id))
    const said = () => app.brackets.get().find((b) => b.id === id)?.lost.map((l) => l.brief)
    sim().fillNow(entry.id)
    await waitFor(() => now()?.status === 'Live', 3000, 'the exits to work')
    sim().setStatus(stop, 'Cancelled')
    if (part) sim().fillNow(profit.id, part)
    await waitFor(() => order(String(stop.id))?.status === 'Cancelled' && now()?.legs[0]?.remainingQuantity === 10 - 10 * part, 3000, 'one exit')
    const dropped: string[] = []
    const stops = [app.intents, app.account].map((x) => (x as any).subscribe(() => void (said() || dropped.push(`${now()?.status} ${now()?.uncertain}`))))
    return { id, group, profit, now, said, dropped, done: () => stops.forEach((stop) => stop()) }
  }

  it.each(['action', 'symbol'])('a stop and partially filled take profit that were cancelled are both reported lost, when the last report leaves out the %s', async (field) => {
    const { id, group, profit, now, said, dropped, done } = await oneExit(0.6)
    await reportedWithout((o) => o.id === profit.id, (o) => delete o.legs[0][field], () => sim().setStatus(profit, 'Cancelled'), async () => {
      await waitFor(() => now()?.uncertain && said()?.length === 2, 3000, 'the report in doubt')
      expect(said()).toContain(`No stop loss working · #${group}`)
    })
    await waitFor(() => now()?.status === 'Cancelled' && !now()?.uncertain, 6000, 'the whole report')
    await waitFor(() => !known(id).broker!.orders.some((o) => o.uncertain), 3000, 'the record of it')
    done()
    expect(known(id).broker!.orders.find((o) => o.id === String(profit.id))).toMatchObject({ status: 'Cancelled', filledQuantity: 6 })
    expect(said()).toEqual([`No take profit working · #${group}`, `No stop loss working · #${group}`])
    expect(dropped).toEqual([])
  }, 15_000)

  it('a short Filled report without a symbol cannot end the bracket', async () => {
    const { id, group, profit, now, said, dropped, done } = await oneExit(0.6)
    const short = (o: any) => {
      o.status = 'Filled'
      Object.assign(o.legs[0], { quantity: '6', 'remaining-quantity': '0', symbol: undefined })
    }
    await reportedWithout((o) => o.id === profit.id, short, () => sim().setStatus(profit, 'Cancelled'), async () => {
      await waitFor(() => now()?.uncertain && said()?.every((l) => l.includes('not confirmed')), 3000, 'the report in doubt')
      expect(said()).toEqual([`Take profit not confirmed · #${group}`, `Stop loss not confirmed · #${group}`])
    })
    await waitFor(() => now()?.status === 'Cancelled' && !now()?.uncertain && !known(id).broker!.orders.some((o) => o.uncertain), 8000, 'the whole report')
    done()
    expect(known(id).broker!.orders.find((o) => o.id === String(profit.id))).toMatchObject({ status: 'Cancelled', filledQuantity: 6 })
    expect(said()).toEqual([`No take profit working · #${group}`, `No stop loss working · #${group}`])
    expect(dropped).toEqual([])
  }, 15_000)

  it.each([0, 0.6])('a take profit that filled in full, reported without its legs, is not confirmed until the whole report (%s of it before)', async (part) => {
    const { group, profit, now, said, dropped, done } = await oneExit(part)
    await reportedWithout((o) => o.id === profit.id, (o) => delete o.legs, () => sim().fillNow(profit.id), async () => {
      await waitFor(() => now()?.uncertain && said()?.every((l) => l.includes('not confirmed')), 3000, 'the report in doubt')
      expect(said()).toEqual([`Take profit not confirmed · #${group}`, `Stop loss not confirmed · #${group}`])
      expect(dropped).toEqual([])
      done()
    })
    await waitFor(() => now()?.status === 'Filled' && !now()?.uncertain && !said(), 6000, 'the bracket to be done')
  }, 15_000)

  const SPREAD = { quantity: 2, limit: 4.99, priceEffect: 'Credit', legs: [leg('SPY   270115C00660000', 'sell'), leg('SPY   270115C00665000', 'buy')] }
  /** What the ticket and its row on the Orders screen say. */
  async function told(id: string, orderId: string) {
    const seen = { orders: app.account.get()!.orders, intents: app.intents.get() }
    const [{ orderNow }, ticket, rows] = [await import('@tasty-desk/core/changed'), await load('ticket'), await load('orderRows')]
    const o = order(orderId)!
    return { ticket: ticket.describeChanged(known(id), orderNow(known(id), seen)), row: ticket.orderWords(o), status: rows.doneStatus(o), at: rows.donePrice(o, seen.intents) }
  }

  it('a changed spread that filled keeps both strikes, and has no fill price until both legs do', async () => {
    const id = await sent(SPREAD)
    const first = known(id).broker!.orderId!
    await waitFor(() => order(first)?.editable, 3000, 'an order that can be changed')
    const change = await desk.client.preview({ accountNumber: A1, operation: 'replace', orderId: first, changes: { orderType: 'Limit', timeInForce: 'Day', priceEffect: 'Credit', price: 2.95 } })
    const now = (await desk.client.submitIntent({ intentId: change.id, accountNumber: A1 })).broker!.orderId!
    await waitFor(() => order(now)?.editable, 3000, 'the changed order')
    const row = 'SELL OPEN 2 SPY 01/15/27 660C / BUY OPEN 2 SPY 01/15/27 665C'
    await reportedWithout((o) => String(o.id) === now, (o) => o.legs.pop(), () => sim().fillNow(+now), async () => {
      await waitFor(() => order(now)?.missingLegs?.length === 1, 3000, 'the leg to be missing')
      expect(order(now)).toMatchObject({ status: 'Filled', legs: [{ symbol: 'SPY   270115C00660000' }] })
      const said = await told(id, now)
      expect(said).toMatchObject({ row, status: "Filled, unconfirmed · Tastytrade's reports of it disagree: one leaves out Buy to Open SPY 01/15/27 665C", at: '—' })
      expect(said.ticket).toMatch(/660.*665/)
    })
    await waitFor(() => !order(now)!.uncertain, 6000, 'the whole report')
    const [sold, bought] = raw(now).legs.map((l: any) => Number(l.fills[0]['fill-price']))
    const whole = await told(id, now)
    expect(whole).toMatchObject({ row, status: 'Filled' })
    expect(Number(whole.at.split(' ')[0])).toBeCloseTo(sold - bought, 4)
  }, 15_000)
})

// tastytrade's last report of an exit reads as Filled and lacks something: what it only implies is not taken for good.
describe('one report of an exit that reads as filled, then the full answer', () => {
  type RawLeg = Record<string, unknown>
  const leg = (symbol: string, instrument: string) => (quantity: number, remaining: number): RawLeg => ({ 'instrument-type': instrument, symbol, action: 'Sell to Close', quantity: String(quantity), 'remaining-quantity': String(remaining), fills: [] })
  // Tasty Desk sends brackets for one leg only: two are what tastytrade says the exit has.
  const EXITS = { 'one leg': [leg('AAPL', 'Equity')], 'two legs': [leg('AAPL', 'Equity'), leg('AAPL  270115P00100000', 'Equity Option')] }
  const without = (...fields: string[]) => ([first, ...rest]: RawLeg[]) => [Object.fromEntries(Object.entries(first).filter(([k]) => !fields.includes(k))), ...rest]
  const LACKS = { nothing: without(), 'the action': without('action'), 'the symbol': without('symbol'), 'the action and the symbol': without('action', 'symbol'), 'a whole leg': (legs: RawLeg[]) => legs.slice(1) }
  const CASES = Object.entries(EXITS).flatMap(([size, exit]) => Object.entries(LACKS).flatMap(([lacks, omit]) => [10, 6].flatMap((said) => ['Cancelled', 'Filled'].map((so) => ({ size, exit, lacks, omit, said, so })))))

  it.each(CASES)('$size, Filled for $said of 10, lacking $lacks: then it is $so', async ({ exit, lacks, omit, said, so }) => {
    const [{ bracketExits }, mac, phone] = [await import('@tasty-desk/core/brackets'), await import(join(import.meta.dir, '../../desktop/src/main/uncertain.ts')), await load('brackets')]
    const f = fixture()
    const store = new AccountStore('A1', null as never, null as never, () => [], () => {})
    try {
      store.fills = f.engine.orderBook('A1')
      store.onOrder = (o) => f.engine.onOrder('A1', o)
      f.broker.stores.set('A1', store as never)
      f.engine.reconciler.stop()
      const me = device()
      const { id } = await f.engine.preview(me, { accountNumber: 'A1', operation: 'bracket', bracket: { entry: limitBuy('AAPL', 10, 100), takeProfit: 110, stopLoss: 95, exitTif: 'GTC' } })
      await f.engine.submit(me, { intentId: id, accountNumber: 'A1' })
      const intent = () => f.engine.view(id)!
      const of = (remaining: number, quantity = 10) => exit.map((l) => l(quantity, remaining))
      const [profit, stop] = ['Limit', 'Stop'].map((type) => rawOrder({ 'complex-order-id': 77, 'complex-order-tag': 'OTOCO::order', 'order-type': type, legs: of(10) }))
      const report = (raw: object, later: number, over: object) => mapOrder({ ...raw, 'updated-at': profit['updated-at'] + later, ...over })
      const entry = rawOrder({ id: Number(intent().broker!.orderId), 'complex-order-id': 77, 'complex-order-tag': 'OTOCO::trigger-order' })
      // Each app looks after every report, and again when no more of it is waited for.
      let apps: any[] = [{ id }, { id, lost: [], seen: {} }]
      const look = () => {
        for (const now of [Date.now(), Date.now() + 6000]) {
          const x = (facts: any) => bracketExits(intent(), { orders: store.snapshot().orders, intents: [intent()] }, facts, now)
          apps = [apps[0] && mac.followed(apps[0], x(apps[0].exits), true, now), apps[1] && phone.judged(apps[1], x(apps[1].facts), now)]
        }
        return apps.map((a) => a?.lost.map((l: { brief: string }) => l.brief))
      }
      store.observeOrder(report(entry, 0, { status: 'Filled', legs: [{ ...leg('AAPL', 'Equity')(10, 0), action: 'Buy to Open' }] }))
      store.observeOrder(report(profit, 1, { legs: of(4) }))
      store.observeOrder(report(stop, 1, { status: 'Cancelled' }))
      const now = () => store.snapshot().orders.find((o) => o.id === String(profit.id))!
      const both = (said: string[] | undefined) => [said, said]
      expect(look()).toEqual(both(['No stop loss working · #77']))

      store.observeOrder(report(profit, 2, { status: 'Filled', legs: omit(of(0, said)) }))
      const clear = said === 10 && lacks === 'nothing'
      expect(!now().uncertain).toBe(clear)
      expect(look()).toEqual(both(clear ? undefined : ['Take profit not confirmed · #77', 'Stop loss not confirmed · #77']))

      store.observeOrder(report(profit, 3, { status: so, legs: of(so === 'Filled' ? 0 : 4) }), store.readMark)
      const all = 10 * exit.length
      // A report that itself lists a leg with all 10 filled is never taken back, also where it doesn't name the leg: the order does.
      const filled = so === 'Filled' || (said === 10 && omit(of(0)).length) ? all : 6 * exit.length
      expect(now().uncertain).toBeUndefined()
      expect(now().legs.reduce((a, l) => a + l.quantity - l.remainingQuantity!, 0)).toBe(filled)
      const row = intent().broker!.orders.find((o) => o.id === String(profit.id))!
      expect([row.filledQuantity, row.quantity, row.uncertain]).toEqual([filled, all, undefined])
      expect(look()).toEqual(both(filled === all ? undefined : ['No take profit working · #77', 'No stop loss working · #77']))
    } finally {
      store.dispose()
    }
  })
})

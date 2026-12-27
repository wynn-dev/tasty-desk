// What this phone sent is never forgotten: its id is saved before it leaves, and
// the server that has it is asked what became of it after the app was closed,
// paired again or away at another server. Nothing is ever sent a second time.
import type { AccountSnapshot, IntentBroker, Order, OrderIntent } from '@tasty-desk/core/types'
import { ERR } from '@tasty-desk/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SentAction } from '../lib/sent'
import { intentOf } from './intents'

const DAY = 24 * 3600_000

interface Server {
  id: string
  env: string
  intents: Map<string, OrderIntent>
  /** intents.get does not answer */
  down?: boolean
}
const world = vi.hoisted(() => ({
  disk: new Map<string, string>(),
  server: undefined as unknown as Server,
  device: 'dev_1',
  /** every orders.submit and approval that left the phone */
  sends: [] as string[],
  /** what was on disk as each one left */
  savedAtSend: [] as string[],
  onSend: undefined as undefined | (() => void),
  faceId: undefined as undefined | (() => void),
  client: undefined as unknown as object,
  ready: [] as (() => void)[],
  events: [] as ((i: OrderIntent) => void)[],
  hideOnly: [] as (boolean | undefined)[],
  /** an RpcError of the app that is running now */
  error: undefined as unknown as (code: string, message: string) => Error
}))
vi.mock('../lib/persist', () => ({
  readJson: (k: string) => (world.disk.has(k) ? JSON.parse(world.disk.get(k)!) : undefined),
  writeJson: (k: string, v: unknown) => void world.disk.set(k, JSON.stringify(v)),
  stored: (k: string) => k
}))
vi.mock('one', () => ({ One: { AppState: { current: () => 'active' } } }))
vi.mock('../lib/lock', () => ({ lock: { get: () => ({ locked: false }) } }))
vi.mock('../lib/device', () => ({ confirmTrade: async () => world.faceId?.() }))
vi.mock('../lib/quotes', () => ({ getQuote: () => undefined, isFresh: () => false }))
vi.mock('../lib/conn', () => {
  const deliver = async (i: { id: string; intentId?: string }, confirm: (p: unknown, words: string) => Promise<unknown>) => {
    await confirm({}, '')
    world.sends.push(i.intentId ?? i.id)
    world.savedAtSend.push(world.disk.get('td.sent') ?? '')
    world.onSend?.()
    return world.server.intents.get(i.id)
  }
  return {
    conn: { get: () => ({ state: 'ready', device: { id: world.device }, pairing: { serverId: world.server.id }, status: { env: world.server.env } }) },
    getClient: () => world.client,
    signingClient: () => world.client,
    takeIntents: async (_: unknown, i: OrderIntent) => (await import('../lib/intents')).putIntents(i),
    onServer: (name: string, fn: () => void) => (name === 'ready' ? world.ready : name === 'intent' ? world.events : []).push(fn),
    call: async (method: string, p: { intentId: string; outcome?: OrderIntent['outcome']; hideOnly?: boolean }) => {
      const { server } = world
      if (server.down) throw world.error(ERR.timeout, 'No answer')
      if (method.startsWith('orders.')) return server.intents.get('i1')
      const i = server.intents.get(p.intentId)
      if (!i || i.env !== server.env) throw world.error(ERR.notFound, 'No such intent')
      if (method === 'intents.acknowledge') world.hideOnly.push(p.hideOnly)
      if (method === 'intents.acknowledge') server.intents.set(i.id, { ...i, updatedAt: i.updatedAt + 1, acknowledgements: [{ by: world.device, at: Date.now(), seen: i.broker?.updatedAt ?? 0, outcome: p.outcome }] })
      return server.intents.get(p.intentId)
    },
    deliver
  }
})

const serverOf = (id: string): Server => ({ id, env: 'mock', intents: new Map() })
const load = async () => ({ ...(await import('../lib/orders')), ...(await import('../lib/data')), ...(await import('../lib/brackets')), ...(await import('../lib/intents')), ...(await import('../lib/sent')), ...(await import('../lib/answers')), ...(await import('../lib/orderSheet')), ...(await import('../lib/state')) })
let app: Awaited<ReturnType<typeof load>>

/** Connected to `server` as `device`. */
async function connect(server = world.server, device = world.device) {
  const { deliver } = (await import('../lib/conn')) as unknown as { deliver: unknown }
  world.server = server
  world.device = device
  world.client = { server: { id: server.id }, deviceId: device, pendingIntents: [], refreshIntent: async () => {}, submitConfirmed: deliver, approveConfirmed: deliver }
  world.ready.forEach((fn) => fn())
  await vi.advanceTimersByTimeAsync(0)
}
/** The app is closed without a word, and opened again. */
async function forceQuit(server?: Server, device?: string) {
  const time = Date.now()
  vi.clearAllTimers() // sets the clock back too
  vi.setSystemTime(time)
  vi.resetModules()
  world.ready = []
  world.events = []
  const { RpcError } = await import('@tasty-desk/protocol')
  world.error = (code, message) => new RpcError(code as never, message)
  app = await load()
  await connect(server, device)
}

const disk = () => JSON.parse(world.disk.get('td.sent') ?? '[]') as SentAction[]
const saved = () => disk().map((a) => a.id)
/** What the owner is shown and has to look at: results in words, and sends nobody answered for. */
const notices = () => app.intents.get().filter((i) => app.isOpen(i, world.device)).map((i) => app.outcomeOf(i).text)
const waiting = () => app.unanswered(app.sent.get(), app.intents.get(), world.server.id, world.server.env).map((a) => a.id)
/** The strips on every screen: which send, and what is said of it. */
const strips = () => app.untold(app.sent.get(), app.intents.get(), app.noRecord.get(), world.server.id, world.server.env, world.device).map((u) => [u.sent.id, u.intent ? app.outcomeOf(u.intent).text : u.state])
/** The ✕ of each strip. */
const closeStrips = async () => {
  for (const u of app.untold(app.sent.get(), app.intents.get(), app.noRecord.get(), world.server.id, world.server.env, world.device)) app.noteTold(u.sent.id, u.state)
  await settle()
}
const settle = () => vi.advanceTimersByTimeAsync(0)
/** The server reports the intent as this. */
const now = (x: Partial<OrderIntent>, server = world.server) => server.intents.set('i1', { ...server.intents.get('i1')!, updatedAt: server.intents.get('i1')!.updatedAt + 10, ...x })
const heard = async (x: Partial<OrderIntent>) => {
  now(x)
  app.putIntents(world.server.intents.get('i1')!)
  await settle()
}
const order = (status: string, filledQuantity?: number) => ({ id: '7', status, quantity: 10, filledQuantity }) as never
const broker = (x: Partial<IntentBroker>) => ({ orderId: '7', updatedAt: 5000, orders: [], ...x }) as IntentBroker
const workingOrder: Order = {
  id: '7', accountNumber: 'SIM0001', status: 'Live', editable: true, cancellable: true,
  orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', underlying: 'AAPL',
  legs: [{ instrumentType: 'Equity', symbol: 'AAPL', action: 'Buy to Open', quantity: 10, remainingQuantity: 10 }]
}

/** A cancel, or a price change, reviewed and signed, whose answer never arrives. */
async function sendAndLose(operation: 'cancel' | 'replace' = 'cancel') {
  world.server.intents.set('i1', intentOf({ operation, targetOrderId: '7', createdAt: Date.now(), expiresAt: Date.now() + 120_000, updatedAt: Date.now() }))
  world.onSend = () => {
    throw world.error(ERR.connectionLost, 'The connection was lost')
  }
  if (operation === 'cancel') {
    await app.reviewCancel({ accountNumber: 'SIM0001', orderId: '7' })
    await app.sendCancel()
  } else {
    await app.reviewChange(workingOrder, 2)
    await app.sendChange()
  }
  await settle()
}

type Operation = 'place' | 'replace' | 'cancel'
/** Reviewed, signed and sent; the server then has `answer`. */
async function confirm(operation: Operation, answer: Partial<OrderIntent>, during: () => void = () => {}) {
  world.server.intents.set('i1', intentOf({ operation, targetOrderId: '7', createdAt: Date.now(), expiresAt: Date.now() + 120_000, updatedAt: Date.now() }))
  world.onSend = () => now(answer)
  during()
  if (operation === 'cancel') {
    await app.reviewCancel({ accountNumber: 'SIM0001', orderId: '7' })
    await app.sendCancel()
  } else if (operation === 'replace') {
    await app.reviewChange(workingOrder, 2)
    await app.sendChange()
  } else {
    const request = { 'order-type': 'Limit', 'time-in-force': 'Day', price: '1', 'price-effect': 'Debit', legs: [{ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] }
    now({ request: request as never })
    app.applyAccounts([{ accountNumber: 'SIM0001', accounts: [], positions: [], orders: [] } as unknown as AccountSnapshot], undefined)
    app.editTicket((d) => ({ ...d, legs: [{ instrument: { symbol: 'AAPL', instrumentType: 'Equity', streamerSymbol: 'AAPL' }, side: 'buy', ratio: 1 }], limit: 1 }))
    await app.review()
    expect(app.ticketPhase.get()).toMatchObject({ kind: 'reviewed' })
    await app.send()
  }
  await settle()
}
/** The ticket, or the sheet of a change or a cancel, is in front of its owner for `ms`. */
async function see(operation: Operation, ms = 1000) {
  // one that went as asked closes its sheet, and a notice says what was done
  const p = app.changePhase.get()
  if (operation === 'replace' && p.kind === 'sent' && p.intent.outcome === 'accepted') {
    app.closeAnswered()
    app.answerLeaves(p.intent, { orders: [], intents: app.intents.get() })
  }
  const away = operation === 'place' ? app.showInTicket(app.ticketPhase.get()) : app.showInSheet()
  await vi.advanceTimersByTimeAsync(ms)
  away()
  await settle()
}

beforeEach(async () => {
  vi.useFakeTimers({ now: 1_800_000_000_000 })
  Object.assign(world, { disk: new Map(), sends: [], savedAtSend: [], onSend: undefined, faceId: undefined, device: 'dev_1', server: serverOf('home') })
  await forceQuit()
})
afterEach(() => {
  // whatever happened: each order action left the phone once
  expect(new Set(world.sends).size).toBe(world.sends.length)
  vi.useRealTimers()
})

describe('what is saved', () => {
  it('the id is on disk before the send leaves, with its server, its environment and the device, and nothing of the order', async () => {
    await sendAndLose()
    expect(world.savedAtSend.map((s) => JSON.parse(s))).toEqual([[{ id: 'i1', serverId: 'home', env: 'mock', deviceId: 'dev_1', sentAt: Date.now() }]])
  })

  it('an approval of an agent’s order too', async () => {
    const i = intentOf({ outcome: 'unknown' })
    world.server.intents.set('i1', i)
    await app.answerApproval({ id: 'a1', intentId: 'i1', action: 'place', lines: [], accountNumber: 'SIM0001', env: 'mock' } as never, true, i)
    expect(JSON.parse(world.savedAtSend[0])).toMatchObject([{ id: 'i1' }])
  })

  it('nothing, when Face ID was cancelled', async () => {
    await confirm('cancel', {}, () => (world.faceId = () => { throw new Error('Cancelled') }))
    expect(world.sends).toEqual([])
    expect(saved()).toEqual([])
  })

  it('one the server would not take, until its sheet was seen', async () => {
    await confirm('cancel', {}, () => (world.onSend = () => { throw world.error(ERR.badRequest, 'Refused') }))
    expect(app.unseen.get()).toMatchObject([{ notSent: 'Refused' }])
    expect(saved()).toEqual(['i1'])
    await see('cancel')
    expect(saved()).toEqual([])
  })

  it('at most the 100 newest settled ones, and every one that is still waited for', () => {
    const at = (n: number, settledAt?: number) => ({ id: `s${n}`, serverId: 'home', env: 'mock', deviceId: 'dev_1', sentAt: n, settledAt }) as SentAction
    const waitedFor = Array.from({ length: 101 }, (_, n) => at(n))
    app.saveSent(waitedFor)
    app.noteSent(at(101))
    expect(saved()).toHaveLength(102)
    app.saveSent([...app.sent.get(), ...Array.from({ length: 102 }, (_, n) => at(200 + n, 1))])
    expect(saved()).toEqual([...waitedFor.map((a) => a.id), 's101', ...Array.from({ length: 100 }, (_, n) => `s${202 + n}`)])
  })

  it('a damaged list is no reason not to start', async () => {
    world.disk.set('td.sent', JSON.stringify([null, 3, { id: 'x' }]))
    await forceQuit()
    expect(app.sent.get()).toEqual([])
  })
})

describe('after a force quit', () => {
  it('unknown until the server answers, and it is asked again', async () => {
    await sendAndLose()
    world.server.down = true
    await forceQuit()
    expect(waiting()).toEqual(['i1'])
    expect(notices()).toEqual([])
    world.server.down = false
    now({ outcome: 'accepted', broker: broker({ cancelResult: 'filled', orders: [order('Filled', 10)] }) })
    await vi.advanceTimersByTimeAsync(5000)
    expect(waiting()).toEqual([])
    expect(notices()).toEqual([expect.stringMatching(/FILLED/)])
  })

  it('still unknown while the server only has the review, then "never went out" once that expired, until dismissed', async () => {
    await sendAndLose('replace')
    await forceQuit()
    expect(notices()).toEqual([expect.stringMatching(/^Outcome unknown/)])
    now({ outcome: 'expired' })
    await vi.advanceTimersByTimeAsync(5000)
    expect(notices()).toEqual(['Never went out: the review expired'])
    // and it is still there the next time
    await forceQuit()
    expect(notices()).toEqual(['Never went out: the review expired'])
    await app.acknowledge(app.intents.get()[0])
    await settle()
    expect(notices()).toEqual([])
    expect(saved()).toEqual([])
    await forceQuit()
    expect(notices()).toEqual([])
  })

  const told: [string, 'cancel' | 'replace', Partial<OrderIntent>, RegExp][] = [
    ['a change that was rejected', 'replace', { outcome: 'rejected', error: 'No buying power' }, /^Rejected: No buying power/],
    ['a change that filled', 'replace', { outcome: 'accepted', broker: broker({ orders: [order('Filled', 10)] }) }, /^Filled/],
    ['a change that filled in part', 'replace', { outcome: 'accepted', broker: broker({ orders: [order('Live', 4)] }) }, /^4 of 10 filled/],
    ['a change the server refused', 'replace', { outcome: 'refused', error: 'Changed since the review' }, /^Never went out: Changed/],
    ['a cancel that came too late', 'cancel', { outcome: 'accepted', broker: broker({ cancelResult: 'filled', orders: [order('Filled', 10)] }) }, /FILLED before/],
    ['a cancel that is still unknown', 'cancel', { outcome: 'unknown' }, /^Outcome unknown/]
  ]
  it.each(told)('%s stays, over another restart too, until it is dismissed', async (_, operation, x, words) => {
    await sendAndLose(operation)
    now(x)
    await forceQuit()
    expect(notices()).toEqual([expect.stringMatching(words)])
    await forceQuit()
    expect(notices()).toEqual([expect.stringMatching(words)])
    await app.acknowledge(app.intents.get()[0])
    await settle()
    expect(notices()).toEqual([])
    // only an unknown one is followed further
    expect(saved()).toEqual(x.outcome === 'unknown' ? ['i1'] : [])
  })

  it('one that simply went out is told too, and that it filled a moment later', async () => {
    await sendAndLose('replace')
    now({ outcome: 'accepted', broker: broker({ orders: [order('Live')] }) })
    await forceQuit()
    expect(notices()).toEqual([expect.stringMatching(/^Sent/)])
    await heard({ broker: broker({ updatedAt: 9000, orders: [order('Filled', 10)] }) })
    expect(notices()).toEqual([expect.stringMatching(/^Filled/)])
    await app.acknowledge(app.intents.get()[0])
    await settle()
    expect(notices()).toEqual([])
    expect(saved()).toEqual([])
  })
})

describe('the strip on every screen after the app was killed', () => {
  const REVIEW = { createdAt: 1_800_000_000_000, expiresAt: 1_800_000_120_000, updatedAt: 1_800_000_000_000 }
  const CHECKED = expect.stringMatching(/^Outcome unknown. The server is checking/)
  /** The app is killed as the send leaves: nothing of what comes after reaches it. */
  async function killMidSend(x: Partial<OrderIntent> = {}, id = 'i1') {
    world.server.intents.set(id, intentOf({ id, ...REVIEW, ...x }))
    app.noteSent({ id, serverId: world.server.id, env: world.server.env as never, deviceId: world.device, sentAt: Date.now() })
    // no strip while the screen it was sent from says it
    expect(strips()).toEqual([])
  }

  it('says no more than that it was sent, until the server answers', async () => {
    await killMidSend()
    world.server.down = true
    await forceQuit()
    expect(strips()).toEqual([['i1', 'unknown']])
    world.server.down = false
    now({ outcome: 'accepted', broker: broker({ orders: [order('Live')] }) })
    await vi.advanceTimersByTimeAsync(5000)
    expect(strips()).toEqual([['i1', 'Sent · order 7']])
    expect(world.sends).toEqual([])
  })

  it('killed before it left: being checked, and then that it never went out', async () => {
    await killMidSend()
    await forceQuit()
    expect(strips()).toEqual([['i1', CHECKED]])
    now({ outcome: 'expired' })
    await vi.advanceTimersByTimeAsync(5000)
    expect(strips()).toEqual([['i1', 'Never went out: the review expired']])
  })

  it.each<[string, Partial<OrderIntent>, RegExp]>([
    ['on its way', { outcome: 'pending' }, /^Sending/],
    ['unknown to the server too', { outcome: 'unknown' }, /^Outcome unknown. The server is checking/],
    ['filled', { outcome: 'accepted', broker: broker({ orders: [order('Filled', 10)] }) }, /^Filled/],
    ['rejected', { outcome: 'rejected', error: 'No buying power' }, /^Rejected: No buying power/],
    ['refused', { outcome: 'refused', error: 'Changed since the review' }, /^Never went out: Changed/]
  ])('%s while the app was dead: told on every start until it is closed, and then not again', async (_, x, words) => {
    await killMidSend(x)
    for (let starts = 0; starts < 2; starts++) {
      await forceQuit()
      expect(strips()).toEqual([['i1', expect.stringMatching(words)]])
    }
    await closeStrips()
    expect(strips()).toEqual([])
    // also before the server has said it again
    world.server.down = true
    await forceQuit()
    expect(strips()).toEqual([])
    world.server.down = false
    await vi.advanceTimersByTimeAsync(5000)
    expect(strips()).toEqual([])
    // Orders keeps its notice, with what can be done about it
    expect(notices()).toHaveLength(1)
  })

  it('closed while nothing was known: what became of it is told', async () => {
    await killMidSend({ outcome: 'unknown' })
    world.server.down = true
    await forceQuit()
    await closeStrips()
    world.server.down = false
    await connect()
    // the server knows no more than the phone did
    expect(strips()).toEqual([])
    await heard({ outcome: 'rejected', error: 'No buying power' })
    expect(strips()).toEqual([['i1', 'Rejected: No buying power']])
  })

  it('closed while it was being sent: that its outcome is unknown is told', async () => {
    await killMidSend({ outcome: 'pending' })
    await forceQuit()
    expect(strips()).toEqual([['i1', 'Sending…']])
    await closeStrips()
    await heard({ outcome: 'pending' })
    expect(strips()).toEqual([])
    await heard({ outcome: 'unknown' })
    expect(strips()).toEqual([['i1', CHECKED]])
    // the other way round there is nothing new
    await closeStrips()
    await heard({ outcome: 'pending' })
    expect(strips()).toEqual([])
  })

  it('hidden in Orders while unknown: not here either, also on the next start without the server', async () => {
    await killMidSend({ outcome: 'unknown' })
    await forceQuit()
    await app.acknowledge(app.intents.get()[0])
    await settle()
    world.server.down = true
    await forceQuit()
    expect(strips()).toEqual([])
    world.server.down = false
    await connect()
    await heard({ outcome: 'rejected', error: 'No buying power' })
    expect(strips()).toEqual([['i1', 'Rejected: No buying power']])
  })

  it('hidden in Orders, it goes here too', async () => {
    await killMidSend({ outcome: 'rejected', error: 'No buying power' })
    await forceQuit()
    await app.acknowledge(app.intents.get()[0])
    await settle()
    expect([strips(), notices()]).toEqual([[], []])
  })

  it('hiding it tells the server that it only hides; the warned dismissal does not', async () => {
    await killMidSend({ outcome: 'unknown' })
    await forceQuit()
    world.hideOnly.length = 0
    await app.hide(app.intents.get()[0])
    await app.acknowledge(app.intents.get()[0])
    expect(world.hideOnly).toEqual([true, undefined])
  })

  it('its server has no record of it: said so, until it is closed or let go', async () => {
    await killMidSend()
    world.server.intents.clear()
    await forceQuit()
    expect(strips()).toEqual([['i1', 'gone']])
    await closeStrips()
    expect([strips(), waiting()]).toEqual([[], ['i1']])
  })

  it('two sends: one strip each, whichever account is selected', async () => {
    await killMidSend({ outcome: 'unknown' })
    await killMidSend({ outcome: 'rejected', error: 'No buying power', accountNumber: 'SIM0002' }, 'i2')
    await forceQuit()
    app.applyAccounts([{ accountNumber: 'SIM0002', accounts: [], positions: [], orders: [] } as unknown as AccountSnapshot], 'SIM0002')
    await settle()
    expect(strips()).toEqual([['i1', CHECKED], ['i2', 'Rejected: No buying power']])
  })

  it('nothing on a phone that is not paired, or with another server; again once it is back', async () => {
    const home = world.server
    await killMidSend({ outcome: 'unknown' })
    await forceQuit()
    expect(app.untold(app.sent.get(), app.intents.get(), [], undefined, undefined, undefined)).toEqual([])
    app.clearIntents()
    await connect(serverOf('other'), 'dev_9')
    expect(strips()).toEqual([])
    app.clearIntents()
    await connect(home, 'dev_2')
    expect(strips()).toEqual([['i1', CHECKED]])
  })

  it('an answer that was lost, read on the ticket and still unknown: told again, as the ticket is empty now', async () => {
    await confirm('place', {}, () => (world.onSend = () => { throw world.error(ERR.connectionLost, 'The connection was lost') }))
    await see('place')
    expect(strips()).toEqual([])
    await forceQuit()
    expect(strips()).toEqual([['i1', CHECKED]])
  })

  it('a result that was read before is not told again, and a newer one is', async () => {
    await confirm('place', {}, () => (world.onSend = () => { throw world.error(ERR.connectionLost, 'The connection was lost') }))
    await heard({ outcome: 'accepted', broker: broker({ orders: [order('Live')] }) })
    await see('place')
    await forceQuit()
    expect(strips()).toEqual([])
    now({ outcome: 'rejected', error: 'Exchange closed' })
    await forceQuit()
    expect(strips()).toEqual([['i1', 'Rejected: Exchange closed']])
  })

  it('an order that was answered as asked is no news', async () => {
    await confirm('place', { outcome: 'accepted', broker: broker({ orders: [order('Live')] }) })
    await forceQuit()
    expect(strips()).toEqual([])
  })
})

describe('an answer that came', () => {
  const went = { outcome: 'accepted', broker: broker({ orders: [order('Live')] }) } as const
  const answers: Record<string, (o: Operation) => Partial<OrderIntent>> = {
    accepted: (o) => (o === 'cancel' ? { ...went, broker: broker({ cancelResult: 'cancelled', orders: [order('Cancelled')] }) } : went),
    refused: () => ({ outcome: 'refused', error: 'Changed since the review' }),
    rejected: () => ({ outcome: 'rejected', error: 'Not possible now' })
  }
  const table = (['place', 'replace', 'cancel'] as const).flatMap((operation) =>
    Object.keys(answers).flatMap((answer) => [true, false].flatMap((seen) => [true, false].map((restart) => ({ operation, answer, seen, restart }))))
  )
  it.each(table)('$operation, $answer, seen: $seen, restart: $restart', async ({ operation, answer, seen, restart }) => {
    await confirm(operation, answers[answer](operation))
    if (seen) await see(operation)
    if (restart) await forceQuit()
    // a cancel tastytrade rejected has its notice at once, whatever was seen of it
    const own = operation === 'cancel' && answer === 'rejected'
    const open = answer !== 'accepted' && !seen
    expect(notices()).toEqual(own || (open && restart) ? [expect.stringMatching(answer === 'refused' ? /^Never went out: Changed/ : /Not possible now/)] : [])
    // one that cancelled is followed: a fill can still be reported
    const followed = operation === 'cancel' && answer === 'accepted'
    // and so is an order or a change until it was seen: it can still be rejected
    expect(saved()).toEqual(own || open || followed || !seen ? ['i1'] : [])
    // dismissed once, whenever that is
    if (restart) await forceQuit()
    if (notices().length) await app.acknowledge(app.intents.get()[0])
    await settle()
    expect(notices()).toEqual([])
    await forceQuit()
    expect(notices()).toEqual(open && !own && !restart ? [expect.any(String)] : [])
  })

  it('a sheet that was only a moment in view was not seen', async () => {
    await confirm('cancel', answers.refused('cancel'))
    await see('cancel', 900)
    await forceQuit()
    expect(notices()).toEqual(['Never went out: Changed since the review'])
  })

  it('away at another server its notice waits at home', async () => {
    await confirm('replace', answers.refused('replace'))
    await forceQuit(serverOf('other'), 'dev_9')
    expect(notices()).toEqual([])
    expect(saved()).toEqual(['i1'])
  })

  it.each([['refused', 1], ['accepted', 0]])('an agent’s order approved here and %s', async (answer, told) => {
    const i = intentOf()
    world.server.intents.set('i1', i)
    world.onSend = () => now(answers[answer]('place'))
    await app.answerApproval({ id: 'a1', intentId: 'i1', action: 'place', lines: [], accountNumber: 'SIM0001', env: 'mock' } as never, true, i)
    await heard({})
    expect(saved()).toEqual(['i1'])
    await forceQuit()
    expect(notices()).toHaveLength(told)
  })

  describe.each(['place', 'replace'] as const)('%s, accepted unseen and only then rejected', (operation) => {
    const late = { outcome: 'rejected', error: 'Exchange closed' } as const
    it.each(['before the app was closed', 'after it'])('%s: told at the next start, until dismissed', async (when) => {
      await confirm(operation, went)
      if (when === 'after it') now(late)
      else await heard(late)
      for (let starts = 0; starts < 2; starts++) {
        await forceQuit()
        expect(notices()).toEqual([expect.stringMatching(/^Rejected: Exchange closed/)])
      }
      await app.acknowledge(app.intents.get()[0])
      await settle()
      await forceQuit()
      expect([notices(), saved()]).toEqual([[], []])
    })
    it('and it was opened in between: that it went out is no news, that it was rejected is', async () => {
      await confirm(operation, went)
      await forceQuit()
      await heard({ broker: broker({ updatedAt: 6000, orders: [order('Live', 4)] }) })
      expect(notices()).toEqual([])
      await heard(late)
      expect(notices()).toEqual([expect.stringMatching(/^Rejected: Exchange closed/)])
    })
  })

  describe.each(['place', 'replace', 'cancel'] as const)('%s, turned away while its review stays', (operation) => {
    const turnedAway = () => confirm(operation, {}, () => (world.onSend = () => { throw world.error(ERR.badRequest, 'Read-only mode is on') }))
    const why = ['Never went out: Read-only mode is on']

    it('at the next start it says so at once, also once the review expired, until dismissed', async () => {
      await turnedAway()
      await forceQuit()
      expect(notices()).toEqual(why)
      now({ outcome: 'expired' })
      await vi.advanceTimersByTimeAsync(5000)
      expect(notices()).toEqual(why)
      await forceQuit()
      expect(notices()).toEqual(why)
      await app.acknowledge(app.intents.get()[0])
      await settle()
      expect([notices(), saved()]).toEqual([[], []])
    })

    it('dismissed before the review expired, that says nothing more', async () => {
      await turnedAway()
      await forceQuit()
      await app.acknowledge(app.intents.get()[0])
      await settle()
      await heard({ outcome: 'expired' })
      expect([notices(), saved()]).toEqual([[], []])
      await forceQuit()
      expect(notices()).toEqual([])
    })

    it('sent again, and that answer was lost: unknown', async () => {
      await turnedAway()
      world.sends = []
      world.onSend = () => { throw world.error(ERR.connectionLost, 'The connection was lost') }
      await (operation === 'place' ? app.send() : operation === 'replace' ? app.sendChange() : app.sendCancel())
      await settle()
      expect(world.sends).toHaveLength(1)
      await forceQuit()
      expect(notices()).toEqual([expect.stringMatching(/^Outcome unknown/)])
    })
  })
})

describe('a cancel that cancelled', () => {
  const cancelled = { outcome: 'accepted', broker: broker({ cancelResult: 'cancelled', orders: [order('Cancelled')] }) } as const
  beforeEach(async () => {
    await sendAndLose()
    await heard(cancelled)
  })

  it('is no news, but is followed: a fill reported later comes back', async () => {
    expect(notices()).toEqual([])
    expect(disk()).toMatchObject([{ id: 'i1', settledAt: Date.now() }])
    now({ broker: broker({ cancelResult: 'partial', updatedAt: 9000, orders: [order('Cancelled', 5)] }) })
    await forceQuit()
    expect(notices()).toEqual([expect.stringMatching(/partly filled/)])
    expect(disk()[0].settledAt).toBeUndefined()
  })

  it('goes 30 days after it settled, not 30 days after it was last heard of', async () => {
    await vi.advanceTimersByTimeAsync(20 * DAY)
    await forceQuit()
    expect(saved()).toEqual(['i1'])
    await vi.advanceTimersByTimeAsync(11 * DAY)
    await forceQuit()
    expect(saved()).toEqual([])
  })

  it('a fill that is only heard of after 30 days is still told', async () => {
    now({ broker: broker({ cancelResult: 'partial', updatedAt: 9000, orders: [order('Cancelled', 5)] }) })
    vi.setSystemTime(Date.now() + 40 * DAY)
    await forceQuit()
    expect(notices()).toEqual([expect.stringMatching(/partly filled/)])
  })

  it('goes when its server no longer has it', async () => {
    world.server.intents.clear()
    await forceQuit()
    expect(saved()).toEqual([])
  })
})

it('one its server has no record of stays unknown until its owner lets it go', async () => {
  await sendAndLose()
  world.server.intents.clear()
  await forceQuit()
  expect(waiting()).toEqual(['i1'])
  expect(app.noRecord.get()).toEqual(['i1'])
  app.letGo('i1')
  expect(waiting()).toEqual([])
  expect(saved()).toEqual([])
})

it('paired again as another device: what the old one sent is still this phone’s to be told', async () => {
  await sendAndLose()
  now({ outcome: 'accepted', broker: broker({ cancelResult: 'filled', orders: [order('Filled', 10)] }) })
  app.clearIntents()
  await connect(world.server, 'dev_2')
  expect(notices()).toEqual([expect.stringMatching(/FILLED/)])
  expect(disk()).toMatchObject([{ deviceId: 'dev_1' }])
  await app.acknowledge(app.intents.get()[0])
  await settle()
  expect(notices()).toEqual([])
  expect(saved()).toEqual([])
})

it('away at another server: that one is not asked and shows nothing, and back home it is told', async () => {
  const home = world.server
  await sendAndLose()
  app.clearIntents()
  await connect(serverOf('other'), 'dev_9')
  expect([waiting(), notices(), app.noRecord.get()]).toEqual([[], [], []])
  expect(saved()).toEqual(['i1'])
  now({ outcome: 'rejected', error: 'Order is not cancellable' }, home)
  app.clearIntents()
  await connect(home, 'dev_3')
  expect(notices()).toEqual([expect.stringMatching(/^Rejected/)])
})

describe('an agent’s order whose approval got no answer, with the app left open', () => {
  const approve = async () => {
    const i = intentOf({ principal: { kind: 'agent', id: 'agent' }, createdAt: Date.now(), expiresAt: Date.now() + 120_000, updatedAt: Date.now() })
    world.server.intents.set('i1', i)
    world.onSend = () => {
      throw world.error(ERR.connectionLost, 'The connection was lost')
    }
    await expect(app.answerApproval({ id: 'a1', intentId: 'i1', action: 'place', lines: [], accountNumber: 'SIM0001', env: 'mock' } as never, true, i)).rejects.toThrow(/lost/)
    await settle()
  }

  it.each<[string, Partial<OrderIntent>, RegExp]>([
    ['it was rejected', { outcome: 'rejected', error: 'No buying power' }, /^Rejected: No buying power/],
    ['it filled', { outcome: 'accepted', broker: broker({ orders: [order('Filled', 10)] }) }, /^Filled/],
    ['the approval never arrived', { outcome: 'denied' }, /^Never went out/]
  ])('is unknown at once, and then tells, until dismissed: %s', async (_, x, words) => {
    await approve()
    expect(notices()).toEqual([expect.stringMatching(/^Outcome unknown/)])
    now(x)
    await connect()
    expect(notices()).toEqual([expect.stringMatching(words)])
    expect(saved()).toEqual(['i1'])
    await app.acknowledge(app.intents.get()[0])
    await settle()
    expect([notices(), saved()]).toEqual([[], []])
  })

  it('is asked about again while the connection stays up', async () => {
    await approve()
    now({ outcome: 'rejected', error: 'No buying power' })
    await vi.advanceTimersByTimeAsync(5000)
    expect(notices()).toEqual([expect.stringMatching(/^Rejected/)])
  })
})

describe('its server has no record of it any more, while its sheet is still open', () => {
  const sheet = (operation: 'cancel' | 'replace') => {
    const p = (operation === 'cancel' ? app.cancelPhase : app.changePhase).get()
    return p.kind === 'sent' ? app.outcomeOf(p.intent).text : p.kind
  }
  const noRecord = 'Outcome unknown. The server has no record of it: check your orders and positions.'

  for (const operation of ['cancel', 'replace'] as const)
    for (const [was, outcome] of [['being sent', 'pending'], ['unknown', 'unknown'], ['reviewed only', undefined]] as const)
      for (const how of ['on the next connection', 'when it is asked again on the same one'])
        it(`${operation}, last heard of as ${was}, ${how}: the sheet and the notice both say so, and it can be hidden`, async () => {
          await sendAndLose(operation)
          if (outcome) {
            await heard({ outcome })
            world.events.forEach((fn) => fn(world.server.intents.get('i1')!))
          }
          world.server.intents.clear()
          if (how === 'on the next connection') await connect()
          else await vi.advanceTimersByTimeAsync(5000)
          expect([sheet(operation), notices()]).toEqual([noRecord, [noRecord]])
          await app.acknowledge(app.intents.get()[0])
          await settle()
          expect([sheet(operation), notices(), saved()]).toEqual([noRecord, [], []])
        })
})

it('its server has no record of it any more: another cancel is not offered', async () => {
  await sendAndLose()
  await heard({ outcome: 'unknown', cancelAgain: [{ orderId: '7', orders: ['7'] }] })
  expect(app.intents.get()[0].cancelAgain).toHaveLength(1)
  world.server.intents.clear()
  await connect()
  expect(app.intents.get()[0]).toMatchObject({ gone: true, outcome: 'unknown' })
  expect(app.intents.get()[0].cancelAgain).toBeUndefined()
})

describe('the same server switched to another environment', () => {
  const switchTo = async (env: string) => {
    world.server.env = env
    app.clearIntents()
    await connect()
  }

  it('is not asked about what it was sent in the first one, and tells once it is back', async () => {
    await sendAndLose()
    now({ outcome: 'accepted', broker: broker({ cancelResult: 'filled', orders: [order('Filled', 10)] }) })
    await switchTo('sandbox')
    expect([waiting(), notices(), app.noRecord.get(), saved()]).toEqual([[], [], [], ['i1']])
    await switchTo('mock')
    expect(notices()).toEqual([expect.stringMatching(/FILLED/)])
  })

  it('does not end the following of a cancel that settled in the first one', async () => {
    await sendAndLose()
    await heard({ outcome: 'accepted', broker: broker({ cancelResult: 'cancelled', orders: [order('Cancelled')] }) })
    await switchTo('sandbox')
    expect(disk()).toMatchObject([{ id: 'i1', settledAt: expect.any(Number) }])
  })
})

describe('a bracket this phone sent loses an exit', () => {
  // 1 the entry, 2 the take profit, 3 the stop
  const leg = (id: string) => ({ instrumentType: 'Equity', symbol: 'MSFT', quantity: 10, action: id === '1' ? 'Buy to Open' : 'Sell to Close' })
  const held = (id: string, status: string, x: Partial<Order> = {}) =>
    ({ id, accountNumber: 'SIM0001', status, orderType: id === '3' ? 'Stop' : 'Limit', complexOrderId: '50', updatedAt: 5000, legs: [{ ...leg(id), remainingQuantity: status === 'Filled' ? 0 : 10 }], ...x }) as unknown as Order
  const WORKS = [held('1', 'Filled'), held('2', 'Live'), held('3', 'Live')]
  const REJECTED = [held('1', 'Filled'), held('2', 'Live'), held('3', 'Rejected', { rejectReason: 'Exchange closed.' })]
  const TEXT = 'No stop loss is working for bracket #50 (MSFT, …0001). Ended: #3 Rejected: Exchange closed.'
  const rowsOf = (orders: Order[]) => orders.map((o) => ({ id: o.id, status: o.status, quantity: 10, filledQuantity: o.status === 'Filled' ? 10 : 0, rejectReason: o.rejectReason, updatedAt: 5000 }))

  let orders: Order[]
  /** The account and the intents arrive on this connection. */
  const arrive = async (list = orders) => {
    orders = list
    app.applyAccounts([{ accountNumber: 'SIM0001', accounts: [], positions: [], orders } as unknown as AccountSnapshot], undefined)
    app.intentsListed.set(true)
    await settle()
  }
  const lose = () => {
    app.markAccountsStale()
    app.intentsListed.set(false)
  }
  const said = () => app.brackets.get().flatMap((b) => b.lost.map((x) => x.text))
  const wait = () => vi.advanceTimersByTimeAsync(5000)
  /** Both its own record and the account say so. */
  const become = async (list: Order[]) => {
    app.putIntents({ ...app.intents.get().find((i) => i.id === 'i1')!, updatedAt: ++version, broker: broker({ orderId: '1', complexOrderId: '50', orders: rowsOf(list) as never }) })
    await arrive(list)
    await wait()
  }
  let version = 0

  beforeEach(async () => {
    version = 1e13
    orders = WORKS
    const reviewed = intentOf({ operation: 'bracket', createdAt: Date.now(), expiresAt: Date.now() + 120_000, request: { 'trigger-order': { legs: [{ symbol: 'MSFT', 'instrument-type': 'Equity', action: 'Buy to Open' }] }, orders: [{ 'order-type': 'Limit', legs: [leg('2')] }, { 'order-type': 'Stop', legs: [leg('3')] }] } })
    world.server.intents.set('i1', reviewed)
    world.onSend = () => void now({ outcome: 'accepted', broker: broker({ orderId: '1', complexOrderId: '50', orders: rowsOf(WORKS) as never }) })
    await app.answerApproval({ id: 'a1', intentId: 'i1', action: 'bracket', lines: [], accountNumber: 'SIM0001', env: 'mock' } as never, true, reviewed)
    app.putIntents(world.server.intents.get('i1')!)
    await arrive()
  })

  it('nothing is said while both work; once the stop is rejected, that is', async () => {
    expect(said()).toEqual([])
    await arrive(REJECTED)
    expect(said()).toEqual([TEXT])
    expect(REJECTED.map((o) => app.lostOf(app.brackets.get(), o))).toEqual([['No stop loss working · #50'], ['No stop loss working · #50'], ['No stop loss working · #50']])
    expect(app.lostOf(app.brackets.get(), held('9', 'Live', { complexOrderId: '51' }))).toEqual([])
    expect(app.lostOf(app.brackets.get(), held('9', 'Live', { complexOrderId: undefined }))).toEqual([])
    // the entry's own result is what it was
    expect(app.outcomeOf(app.intents.get()[0])).toEqual({ text: 'Filled · order 1', tone: 'ok' })
  })

  it('it is said after a restart before anything is connected, and until it is dismissed; then not again, after another one either', async () => {
    await arrive(REJECTED)
    world.server.down = true
    await forceQuit()
    expect(said()).toEqual([TEXT])
    world.server.down = false
    await arrive()
    await wait()
    expect(said()).toEqual([TEXT])
    const [b] = app.brackets.get()
    app.dismissLost(b.id, b.lost[0])
    await wait()
    expect(said()).toEqual([])
    await forceQuit()
    await arrive()
    await wait()
    expect(app.intents.get()).toHaveLength(1)
    expect(said()).toEqual([])
    // a new one that ends too is news
    await arrive([...REJECTED, held('4', 'Rejected', { orderType: 'Stop' })])
    expect(said()).toEqual([expect.stringMatching(/#3 Rejected.*#4 Rejected/)])
  })

  it('a stop whose last report leaves out its legs is not said to be gone, and dismissing that hides no real loss', async () => {
    const blind = held('3', 'Live', { legs: [], uncertain: 'one leaves out Sell to Close MSFT', missingLegs: [leg('3')] as never })
    await arrive([held('1', 'Filled'), held('2', 'Live'), blind])
    await wait()
    expect(said()).toEqual(["It is not confirmed that a stop loss is working for bracket #50 (MSFT, …0001): tastytrade's last report of #3 leaves out what it is for."])
    expect(app.lostOf(app.brackets.get(), blind)).toEqual(['Stop loss not confirmed · #50'])
    const [b] = app.brackets.get()
    app.dismissLost(b.id, b.lost[0])
    await wait()
    expect(said()).toEqual([])
    await arrive(REJECTED)
    expect(said()).toEqual([TEXT])
  })

  describe('a take profit reads as filled, for 4 of 10 only, and the stop is gone', () => {
    const part = (status: string, x: Partial<Order> = {}) => held('2', status, { legs: [{ ...leg('2'), quantity: 10, filled: 4, remainingQuantity: 6 }] as never, ...x })
    const live = part('Live')
    const disputed = part('Filled', { uncertain: 'it is for 4 in one and 10 in another', legs: [{ ...leg('2'), quantity: 4, filled: 4, remainingQuantity: 0 }] as never })
    const cancelled = part('Cancelled')
    const others = [held('1', 'Filled'), held('3', 'Cancelled')]
    /** by what the bracket's own record says of the take profit, and what the account does: either can be the first to hear more */
    const see = async (record: Order, account: Order, ...more: Order[]) => {
      const inRecord = { id: '2', status: record.status, quantity: record.uncertain ? undefined : 10, filledQuantity: 4, uncertain: record.uncertain, updatedAt: 5000 }
      app.putIntents({ ...app.intents.get().find((i) => i.id === 'i1')!, updatedAt: ++version, broker: broker({ orderId: '1', complexOrderId: '50', orders: [inRecord, ...rowsOf([...others, ...more])] as never }) })
      await arrive([account, ...others, ...more])
      await wait()
      expect(app.brackets.get()).toHaveLength(1)
      return briefs()
    }
    const briefs = () => app.brackets.get().flatMap((b) => b.lost.map((l) => l.brief))
    const dismiss = () => app.brackets.get().forEach((b) => b.lost.forEach((l) => app.dismissLost(b.id, l)))
    const NO_STOP = ['No stop loss working · #50']
    const UNSURE = ['Take profit not confirmed · #50', 'Stop loss not confirmed · #50']
    const LOST = ['No take profit working · #50', ...NO_STOP]

    it('its record hears of it first: it is followed, and both are said to be lost once that is known', async () => {
      expect(await see(live, live)).toEqual(NO_STOP)
      expect(await see(disputed, live)).toEqual(UNSURE)
      expect(await see(disputed, disputed)).toEqual(UNSURE)
      expect(await see(disputed, cancelled)).toEqual(LOST)
      expect(await see(cancelled, cancelled)).toEqual(LOST)
    })

    it('a doubt that was dismissed hides no loss that follows', async () => {
      expect(await see(disputed, disputed)).toEqual(UNSURE)
      dismiss()
      expect(await see(disputed, disputed)).toEqual([])
      expect(await see(disputed, cancelled)).toEqual(LOST)
    })

    it('a loss that was dismissed is no news when a doubt comes and goes', async () => {
      expect(await see(live, live)).toEqual(NO_STOP)
      dismiss()
      expect(await see(disputed, disputed)).toEqual(UNSURE.slice(0, 1))
      dismiss()
      expect(await see(live, live)).toEqual([])
      // nor when the doubt was about what took its place, which turns out to be no stop
      expect(await see(live, live, held('4', 'Live', { orderType: undefined, replacesOrderId: '3' }))).toEqual(UNSURE.slice(1))
      dismiss()
      expect(await see(live, live, held('4', 'Live', { replacesOrderId: '3' }))).toEqual([])
    })
  })

  it('a loss that grew while its notice was being closed stays', async () => {
    await arrive(REJECTED)
    const [b] = app.brackets.get()
    await arrive([...REJECTED, held('4', 'Rejected', { orderType: 'Stop' })])
    app.dismissLost(b.id, b.lost[0])
    await wait()
    expect(said()).toEqual([expect.stringMatching(/#4 Rejected/)])
  })

  it('one that was said stays when no entry fills after all, until it is dismissed', async () => {
    const stop = held('3', 'Rejected', { rejectReason: 'Exchange closed.' })
    await become([held('1', 'Live'), held('2', 'Contingent'), stop])
    expect(said()).toEqual([expect.stringMatching(/^No stop loss .* if its entry filled/)])
    const none = [held('1', 'Cancelled'), held('2', 'Cancelled'), stop]
    await become(none)
    expect(said()).toEqual([expect.stringMatching(/^No stop loss /)])
    const [b] = app.brackets.get()
    app.dismissLost(b.id, b.lost[0])
    await become([...none])
    expect(said()).toEqual([])
  })

  it('it happened while the app was closed, and the bracket is older than what the server lists', async () => {
    await forceQuit()
    await arrive(REJECTED)
    await wait()
    expect(said()).toEqual([TEXT])
    app.putIntents(...Array.from({ length: 250 }, (_, n) => intentOf({ id: `n${n}`, outcome: 'accepted', createdAt: Date.now() + 1 + n })))
    expect(app.intents.get().some((i) => i.id === 'i1')).toBe(true)
  })

  it.each<[string, () => void]>([
    ['the account is not here yet', () => app.intentsListed.set(true)],
    ['the actions are not listed yet', () => app.applyAccounts([{ accountNumber: 'SIM0001', accounts: [], positions: [], orders: REJECTED } as unknown as AccountSnapshot], undefined)]
  ])('nothing is concluded while %s', async (_, half) => {
    lose()
    await settle()
    half()
    app.putIntents({ ...app.intents.get()[0], updatedAt: 1e13, broker: broker({ orderId: '1', complexOrderId: '50', orders: rowsOf(REJECTED) as never }) })
    await wait()
    expect(said()).toEqual([])
    await arrive(REJECTED)
    expect(said()).toEqual([TEXT])
  })

  it('the stop is changed: nothing is said while the new one is on its way', async () => {
    app.putIntents(intentOf({ id: 'i2', operation: 'replace', outcome: 'pending', targetOrderId: '3', createdAt: Date.now(), updatedAt: Date.now() }))
    await arrive([held('1', 'Filled'), held('2', 'Live'), held('3', 'Cancelled')])
    await vi.advanceTimersByTimeAsync(1000)
    expect(said()).toEqual([])
    await arrive([held('1', 'Filled'), held('2', 'Live'), held('3', 'Cancelled'), held('4', 'Live', { orderType: 'Stop', replacesOrderId: '3' })])
    await wait()
    expect(said()).toEqual([])
  })

  it('it is followed until nothing can be lost any more', async () => {
    await arrive([held('1', 'Filled'), held('2', 'Filled'), held('3', 'Cancelled')])
    await wait()
    expect(app.brackets.get()).toEqual([])
    expect(world.disk.get('td.brackets')).toBe('[]')
  })

  it('one without a fill is kept 30 days, as a fill can be reported late', async () => {
    await become([held('1', 'Live'), held('2', 'Contingent'), held('3', 'Contingent')])
    const none = [held('1', 'Cancelled'), held('2', 'Cancelled'), held('3', 'Cancelled')]
    await become(none)
    expect(said()).toEqual([])
    vi.setSystemTime(Date.now() + 29 * DAY)
    await arrive([...none])
    expect(app.brackets.get()).toHaveLength(1)
    vi.setSystemTime(Date.now() + 2 * DAY)
    await arrive([...none])
    expect(app.brackets.get()).toEqual([])
  })

  it('its server has no record of it any more: a loss that was told stays until it is dismissed', async () => {
    await arrive(REJECTED)
    world.server.intents.clear()
    await forceQuit()
    await arrive([])
    await wait()
    expect(said()).toEqual([TEXT])
    const [b] = app.brackets.get()
    app.dismissLost(b.id, b.lost[0])
    await forceQuit()
    await arrive([])
    expect(app.brackets.get()).toEqual([])
  })

  it.each(['mock', 'production'])('its server dropped its old record while the exits still work (%s): it is followed by the account, also after a restart', async (env) => {
    await arrive()
    world.disk.set('td.brackets', world.disk.get('td.brackets')!.replaceAll('"mock"', `"${env}"`))
    world.server = { ...serverOf('home'), env }
    await forceQuit()
    await arrive()
    await wait()
    expect(app.intents.get()).toEqual([])
    expect(app.brackets.get()).toHaveLength(1)
    expect(said()).toEqual([])
    await arrive([held('2', 'Live'), held('3', 'Cancelled')])
    await wait()
    expect(said()).toEqual(['No stop loss is working for bracket #50 (MSFT, …0001). Ended: #3 Cancelled.'])
  })

  it('its server dropped its old record and an exit was gone before the phone was back: told on a real account', async () => {
    await arrive()
    world.disk.set('td.brackets', world.disk.get('td.brackets')!.replaceAll('"mock"', '"production"'))
    world.server = { ...serverOf('home'), env: 'production' }
    await forceQuit()
    await arrive([held('2', 'Live')])
    await wait()
    expect(said()).toEqual([expect.stringMatching(/^No stop loss is working for bracket #50/)])
  })

  it('a simulator that was restarted forgets the orders too: nothing is said, and it is not followed any more', async () => {
    await arrive()
    world.server.intents.clear()
    await forceQuit()
    await arrive([])
    await wait()
    expect(said()).toEqual([])
    expect(app.brackets.get()).toEqual([])
  })

  it('away at another server nothing of it changes', async () => {
    await arrive(REJECTED)
    app.clearIntents()
    await connect(serverOf('other'), 'dev_9')
    await arrive([])
    await wait()
    expect(app.sentTo(app.brackets.get(), 'other', 'mock')).toEqual([])
    expect(said()).toEqual([TEXT])
  })

  it('a refused send is not followed', async () => {
    app.dropBracket('i1')
    const reviewed = { ...world.server.intents.get('i1')!, id: 'i3', outcome: 'reviewed' } as OrderIntent
    world.onSend = () => {
      throw world.error(ERR.badRequest, 'Refused')
    }
    await expect(app.answerApproval({ id: 'a2', intentId: 'i3', action: 'bracket', lines: [], accountNumber: 'SIM0001', env: 'mock' } as never, true, reviewed)).rejects.toThrow('Refused')
    expect(app.brackets.get()).toEqual([])
  })
})

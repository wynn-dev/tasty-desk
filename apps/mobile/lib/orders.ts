// Every order action the app takes goes through this module, on protocol v2:
//
//   review   orders.preview (a cancel: orders.prepareCancel or cancelAgain)
//            stores the exact action on the server as an intent
//   send     the trade key signs that intent (Face ID / Touch ID) and
//            orders.submit names it, once; nothing is ever resent by the app
//   outcome  only the server says what happened, in intent events
//
// Every call names its account. A lost answer means "unknown" until the server
// reports the intent (lib/orderFlow.ts, lib/intents.ts).
import { bracketExits } from '@tasty-desk/core/brackets'
import { shownVersion } from '@tasty-desk/core/cancels'
import { orderNow } from '@tasty-desk/core/changed'
import { canChangeOrder } from '@tasty-desk/core/orders'
import { isDone } from '@tasty-desk/core/orderStatus'
import { replacements } from '@tasty-desk/core/replaced'
import type { AgentApproval, ConnectionStatus, Order, OrderIntent, OrderType, TimeInForce } from '@tasty-desk/core/types'
import { ERR, RpcError, randomBase64Url, type CancelAgainParams, type CancelParams, type PreviewParams, type TastyDeskClient, type TradeConfirmer } from '@tasty-desk/protocol'
import { call, conn, getClient, onServer, signingClient, takeIntents } from './conn'
import { account, accountLive, chooseAccount, everyOrder, ordersOf, positionQty, positionStale } from './data'
import { brackets, dropBracket, followBracket, judged, listedOf, recorded, saveBrackets } from './brackets'
import { confirmTrade } from './device'
import { accountFor, writeFor, wrote } from './draftAccount'
import { closeOrder, SAY, whyNotClose, whyNotReviewed, type CloseFacts, type CloseTarget } from './closePosition'
import { forgetIntent, goneFrom, intents, intentsListed, keptSend, keptSends, outcomeOf, putIntents, putLost, saysOutcome, stateOf } from './intents'
import { withGtd } from './gtd'
import { createOrderFlow, isLostAnswer, tail, type OrderApi, type OrderFlow } from './orderFlow'
import { pinEffect } from './pricing'
import { getQuote, isFresh } from './quotes'
import { forgetServerTime, moment, serverNow, type Trip } from './serverClock'
import { dropSent, isSent, noteNotSent, noteSent, noteTold, saveSent, sent, sentTo } from './sent'
import { multiLeg, ticket } from './state'
import { answerSeen, goOn, keepAnswer, sheetSeen, unseen } from './answers'
import { createStore } from './store'
import { asChanged, buildBracket, buildOrder, closesFuture, describeApproval, describeIntent, describeSummary, emptyDraft, plainWords, standStill, validateDraft, whyNotClosing, type TicketDraft } from './ticket'
import { canSend, type Phase } from './ticketMachine'
import { learnTick } from './ticks'

/**
 * Sign an order action and send it, once. Its id is saved in between: from
 * then on this phone asks about it until the server has said what became of it.
 * `still`: throws once it is signed if it may not go out any more; nothing was sent then.
 */
async function signed<T>(i: Pick<OrderIntent, 'id' | 'env' | 'operation' | 'accountNumber'>, run: (c: TastyDeskClient, confirm: TradeConfirmer) => Promise<T>, still?: () => void): Promise<T> {
  const c = signingClient()
  const before = isSent(i.id)
  try {
    return await run(c, async (payload, prompt) => {
      const signature = await confirmTrade(payload, prompt)
      still?.()
      if (!before && c.server && c.deviceId) {
        noteSent({ id: i.id, serverId: c.server.id, env: i.env, deviceId: c.deviceId, sentAt: Date.now() })
        if (i.operation === 'bracket') followBracket({ id: i.id, serverId: c.server.id, env: i.env, accountNumber: i.accountNumber })
      }
      return signature
    })
  } catch (e) {
    // refused, or never left the phone: its id stays saved until that was seen (`sendKept`)
    if (!before && !isLostAnswer(e)) {
      noteNotSent(i.id, (e as Error).message)
      dropBracket(i.id)
    }
    throw e
  }
}

const api = {
  async preview(p: PreviewParams) {
    const i = await call('orders.preview', p)
    // An older server would send it whatever is held by then.
    if (p.closes && i.outcome === 'reviewed' && !i.effects) throw new Error('This server cannot check that the order still closes the position. Nothing was sent. Update the server.')
    return i
  },
  submit: (i, prompt) => signed(i, (c, confirm) => c.submitConfirmed(i, confirm, prompt)),
  get: (intentId) => call('intents.get', { intentId })
} satisfies OrderApi<PreviewParams>
const sink = { put: (i: OrderIntent) => putIntents(i), lost: putLost, notFound: () => void askSent() }

/** The ticket, a price change of a working order, a cancel, and a close: each reviews and sends one intent at a time. */
const ticketFlow = createOrderFlow(api, sink)
const changeFlow = createOrderFlow(api, sink)
const cancelFlow = createOrderFlow<CancelParams | CancelAgainParams>({ ...api, preview: (p) => ('intentId' in p ? call('orders.cancelAgain', p) : call('orders.prepareCancel', p)) }, sink)
const closeFlow = createOrderFlow<CloseTarget>({ ...api, preview: previewClose, submit: (i, prompt) => signed(i, (c, confirm) => c.submitConfirmed(i, confirm, prompt), stillCloses) }, sink)
const flows = [ticketFlow, changeFlow, cancelFlow, closeFlow]
onServer('intent', (i) => {
  for (const flow of flows) flow.note(i)
})

// Another server, or environment: what was reviewed or sent at the last one is not this one's, nor is
// the ticket, which can hold its quotes, chain and positions.
onServer('left', () => {
  clearTimeout(asking)
  for (const flow of flows) flow.leave()
  reviewedFrom = ''
  changing = cancelling = closing = closeTrip = undefined
  forgetServerTime()
  noRecord.set([])
  unseen.set([])
  ticket.set(emptyDraft())
  multiLeg.set(false)
})

// A replacement client has no history. Even a finished order can get a
// corrected fill. Read the displayed results the SDK isn't already refreshing.
onServer('ready', () => {
  const c = getClient()
  if (!c) return
  const tracked = new Set(c.pendingIntents)
  for (const flow of flows) {
    const p = flow.phase.get()
    if (p.kind === 'sent' && !tracked.has(p.intent.id)) void c.refreshIntent(p.intent.id).catch((e) => console.warn('intents.get', e))
  }
})

// ------------------------------------------------------------------ what was sent and not seen yet

/** Sends whose server has no record of them (the simulator forgets its orders when it restarts): only their owner can let them go. */
export const noRecord = createStore<readonly string[]>([])

const ASK_AGAIN_MS = 5000
let asking: ReturnType<typeof setTimeout> | undefined

/** Ask this server what became of what this phone sent it: on every connection, and again while one can still arrive or could not be asked about. */
async function askSent() {
  clearTimeout(asking)
  const c = getClient()
  let again = false
  for (const a of sentTo(sent.get(), c?.server?.id, conn.get().status?.env)) {
    try {
      const i = await call('intents.get', { intentId: a.id })
      if (c !== getClient()) return
      putIntents(i)
      again ||= i.outcome === 'reviewed' || !saysOutcome(i)
    } catch (e) {
      if (c !== getClient()) return
      if (!(e instanceof RpcError) || e.code !== ERR.notFound) again = true
      else if (!keptSend(a, 'not found', undefined)) dropSent(a.id)
      else {
        noRecord.set((l) => (l.includes(a.id) ? l : [...l, a.id]))
        // wherever it is on screen, it is not "being sent" or checked any more
        const shown = flows.map(({ phase }) => phase.get()).flatMap((p) => ('intent' in p && p.intent ? [p.intent] : []))
        const i = [...intents.get(), ...shown].find((x) => x.id === a.id)
        const gone = i && goneFrom(i)
        if (gone) {
          putIntents(gone)
          for (const flow of flows) flow.note(gone)
        }
      }
    }
  }
  // without a connection the next one asks
  if (again && conn.get().state === 'ready') asking = setTimeout(() => void askSent(), ASK_AGAIN_MS)
}
onServer('ready', () => void askSent())

/** The brackets sent to this server, as it is now. */
const bracketsHere = () => sentTo(brackets.get(), getClient()?.server?.id, conn.get().status?.env)

/** Brackets their server has no record of any more. */
const unrecorded = new Set<string>()

/** Ask what became of each bracket still followed: it can be older than what the server lists. One it has no record of any more is followed by the account alone. */
async function askBrackets() {
  if (!intentsListed.get()) return
  const c = getClient()
  let again = false
  for (const { id } of bracketsHere()) {
    try {
      const i = await call('intents.get', { intentId: id })
      if (c !== getClient()) return
      putIntents(i)
    } catch (e) {
      if (c !== getClient()) return
      if (!(e instanceof RpcError) || e.code !== ERR.notFound) again = true
      else {
        unrecorded.add(id)
        lookAtExits()
      }
    }
  }
  if (again) setTimeout(() => c === getClient() && void askBrackets(), ASK_AGAIN_MS)
}
intentsListed.subscribe(() => void askBrackets())

let lookAgain: ReturnType<typeof setTimeout> | undefined
/**
 * Which exits of the brackets sent from here are gone, after anything that may say so or explain it: a report of any
 * action, or of the account's orders. Only while all of it is here: a working exit is one the live account lists.
 */
function lookAtExits() {
  clearTimeout(lookAgain)
  if (!intentsListed.get()) return
  const waits: number[] = []
  const here = bracketsHere()
  const known = intents.get()
  saveBrackets(
    brackets.get().flatMap((b) => {
      const orders = here.includes(b) ? ordersOf(b.accountNumber) : undefined
      if (!orders) return b
      const gone = unrecorded.has(b.id)
      // nothing to follow it by, or a simulator that was restarted, which forgets the orders too
      if (gone && (!b.record || (b.env === 'mock' && !listedOf(b, orders)))) return b.lost.length ? b : []
      const i = known.find((x) => x.id === b.id) ?? (gone ? (b.record as OrderIntent) : undefined)
      if (!i) return b
      if (['refused', 'expired', 'denied'].includes(i.outcome)) return []
      const x = bracketExits(i, { orders, intents: known }, b.facts)
      if (x.wait) waits.push(x.wait)
      return judged(recorded(b, i), x) ?? []
    })
  )
  if (waits.length) lookAgain = setTimeout(lookAtExits, Math.min(...waits))
}
for (const s of [intents, everyOrder, intentsListed]) s.subscribe(lookAtExits)

intents.subscribe(() => {
  const serverId = getClient()?.server?.id
  if (serverId) saveSent(keptSends(sent.get(), intents.get(), serverId, conn.get().device?.id))
})

/** A review is on screen or on its way: what it was made from must not change under it. */
const inReview = (p: Phase) => p.kind === 'reviewing' || p.kind === 'reviewed'
const requestId = () => randomBase64Url(18)

// ------------------------------------------------------------------ the ticket

export const ticketPhase = ticketFlow.phase

/** Change the staged order. Any change drops the review; an order being sent cannot change. */
export function editTicket(fn: (d: TicketDraft) => TicketDraft) {
  if (ticketPhase.get().kind === 'sending') return
  const before = ticket.get()
  ticket.set((d) => withGtd(fn(d)))
  if (ticket.get() === before) return
  wrote(ticket.get())
  goOn(ticketPhase.get())
  ticketFlow.edit()
}

/** Start a new order (after a result, or to clear the ticket). */
export function newTicket(draft: TicketDraft = emptyDraft()) {
  if (ticketPhase.get().kind === 'sending') return
  goOn(ticketPhase.get())
  ticket.set(draft)
  multiLeg.set(false)
  ticketFlow.edit()
}

/** The ticket's order went out: it is the market's now, and nothing staged. Not one that was refused or never left the server. */
export const wasSent = (p: Phase = ticketPhase.get()) => p.kind === 'sent' && !['refused', 'rejected', 'expired', 'denied'].includes(p.intent.outcome)

let out = false
ticketPhase.subscribe(() => {
  const before = out
  out = wasSent()
  if (out && !before) multiLeg.set(false)
})

/** While its result is shown, the ticket has the prices its order works at now, whoever changed them. */
function followChange() {
  const p = ticketPhase.get()
  const now = p.kind === 'sent' ? orderNow(p.intent, { orders: everyOrder.get(), intents: intents.get() }) : undefined
  if (now) ticket.set((d) => asChanged(d, now))
}
for (const s of [everyOrder, intents, ticketPhase]) s.subscribe(followChange)

function paramsFor(d: TicketDraft, accountNumber: string): PreviewParams {
  const bracket = buildBracket(d, positionQty)
  if (bracket) return { accountNumber, operation: 'bracket', bracket }
  const order = buildOrder(d, positionQty)
  return { accountNumber, operation: 'place', order, closes: closesFuture(order, positionQty) }
}

let reviewedFrom = ''

/** Have the server check and store the current draft as an intent for the chosen account. */
export async function review(): Promise<void> {
  goOn(ticketPhase.get())
  // what was on the screen at this tap is the order: the market moves neither its price nor its effect any more
  ticket.set((x) => pinEffect(standStill(x)))
  const d = ticket.get()
  const errs = validateDraft(d, positionQty)
  if (errs.length) return ticketFlow.fail(errs)
  const accountNumber = account.get()?.accountNumber
  // positions decide whether each leg opens or closes: never guess them from the cache
  if (!accountNumber || !accountLive.get()) return ticketFlow.fail(['Still loading the account from the server. Try again in a moment.'])
  const own = accountFor(d)
  if (own && own !== accountNumber) return ticketFlow.fail([`This order was written for account ${tail(own)}, and account ${tail(accountNumber)} is shown now. Choose the account it is for.`])
  // the ticket's Close filled it in: it is that, or nothing
  if (d.closes) {
    if (positionStale(d.legs[0].instrument.symbol)) return ticketFlow.fail([SAY.updating])
    const why = whyNotClosing(d, positionQty)
    if (why) return ticketFlow.fail([why])
  }
  // asked for as it stands, it is for this account from here on
  wrote(d)
  const params = paramsFor(d, accountNumber)
  reviewedFrom = JSON.stringify(params)
  await ticketFlow.review({ ...params, clientRequestId: requestId() }, describeIntent)
}

/**
 * Sign what this flow has reviewed with Face ID / Touch ID and send it, once.
 * What came of it is kept until it was seen. `sheet`: the open sheet says it, not the ticket.
 */
async function sendKept(flow: Pick<OrderFlow<never>, 'phase' | 'send'>, sheet = false): Promise<void> {
  const p = flow.phase.get()
  // a second try: that the first one did not go out says nothing of this one
  if (canSend(p)) {
    if (sheet) sheetSeen()
    answerSeen(p.intent.id)
  }
  const answer = await flow.send()
  if (answer && canSend(p)) keepAnswer(p, answer, sheet)
}

/** Send the ticket's order. */
export const send = () => sendKept(ticketFlow)

// A fill or another account can turn "open" into "close": the reviewed order
// is then no longer what this ticket means.
account.subscribe(() => {
  const accountNumber = account.get()?.accountNumber
  if (!inReview(ticketPhase.get()) || !accountNumber) return
  if (JSON.stringify(paramsFor(ticket.get(), accountNumber)) !== reviewedFrom) ticketFlow.edit()
})

/** Show and trade another account (remembered per device on the server). */
export function selectAccount(accountNumber: string) {
  if (ticketPhase.get().kind === 'sending') return
  chooseAccount(accountNumber)
  call('account.select', { accountNumber }).catch((e) => console.warn('account.select', e))
}

/** The order in the ticket is for this account from now on, which is shown too. */
export function selectTicketAccount(accountNumber: string) {
  if (ticketPhase.get().kind === 'sending') return
  writeFor(ticket.get(), accountNumber)
  selectAccount(accountNumber)
}

/** The account the order in the ticket was written for is shown again, so that the ticket says and reviews what its writer meant. */
export function showTicketAccount() {
  const own = accountFor(ticket.get())
  if (own && own !== account.get()?.accountNumber) selectAccount(own)
}

// ------------------------------------------------------------------ price changes

export const changePhase = changeFlow.phase
export const sendChange = () => sendKept(changeFlow, true)

/** What a change was reviewed against. */
const materialOf = (o: Order) => JSON.stringify([o.status, o.orderType, o.timeInForce, o.gtcDate, o.price, o.priceEffect, o.stopTrigger, o.legs.map((l) => [l.symbol, l.action, l.quantity, l.remainingQuantity])])

let changing: { accountNumber: string; id: string; material: string } | undefined

/** Drop the review of a change (a new price, or the sheet closed). */
export const editChange = () => changeFlow.edit()

/** Have the server check and store a new price for a working order (same legs, type and time in force). */
export async function reviewChange(o: Order, price: number): Promise<void> {
  if (!canChangeOrder(o)) return changeFlow.fail(['tastytrade does not allow changing this order right now'])
  changing = { accountNumber: o.accountNumber, id: o.id, material: materialOf(o) }
  const stop = o.orderType === 'Stop'
  await changeFlow.review(
    {
      accountNumber: o.accountNumber,
      operation: 'replace',
      orderId: o.id,
      changes: {
        orderType: o.orderType as OrderType,
        timeInForce: o.timeInForce as TimeInForce,
        gtcDate: o.gtcDate,
        price: stop ? undefined : price,
        priceEffect: stop ? undefined : o.priceEffect,
        stopTrigger: stop ? price : o.stopTrigger
      },
      clientRequestId: requestId()
    },
    describeSummary
  )
}

/** An order that changed, ended or was replaced, by its own report or by what another device did, is not what was reviewed. */
function checkChange() {
  const a = account.get()
  if (!changing || !inReview(changePhase.get())) return
  const now = a?.accountNumber === changing.accountNumber ? a.orders.find((o) => o.id === changing!.id) : undefined
  if (!now || !replacements({ orders: a!.orders, intents: intents.get() }).works(now) || materialOf(now) !== changing.material) changeFlow.fail(['The order changed while its new price was being reviewed. Look at it again.'])
}
for (const s of [account, intents]) s.subscribe(checkChange)

// ------------------------------------------------------------------ cancels

/** What a cancel ends: one order, or everything still open of a bracket. */
export interface CancelTarget {
  accountNumber: string
  orderId?: string
  complexOrderId?: string
  /** an earlier cancel whose outcome is unknown: send another one, one of those the server offers for it */
  after?: string
}

export const cancelPhase = cancelFlow.phase

let cancelling: CancelTarget | undefined

/** Drop the review of a cancel (its sheet closed). One being sent is answered first. */
export function editCancel() {
  if (cancelPhase.get().kind === 'sending') return
  cancelling = undefined
  cancelFlow.edit()
}

/** Have the server list what a cancel of this target ends now, and store it. `note`: why the last one was not sent. */
export async function reviewCancel(target: CancelTarget, note?: string): Promise<void> {
  cancelling = target
  const { accountNumber, orderId, complexOrderId, after } = target
  const params = after ? { accountNumber, intentId: after, orderId } : { accountNumber, orderId, complexOrderId }
  await cancelFlow.review({ ...params, clientRequestId: requestId() }, describeSummary, note)
}

/**
 * Sign the reviewed cancel and send it, once. The server sends it only while
 * its orders are as the review lists them; when they are not, what they are now
 * is reviewed right away, and takes a signature of its own.
 */
export async function sendCancel(): Promise<void> {
  const target = cancelling
  await sendKept(cancelFlow, true)
  const p = cancelPhase.get()
  if (target && target === cancelling && p.kind === 'sent' && p.intent.outcome === 'refused') await reviewCancel(target, outcomeOf(p.intent).text)
}

// ------------------------------------------------------------------ closing a stock position

export const closePhase = closeFlow.phase

let closing: CloseTarget | undefined
/** When its review was asked for and answered: how late it can be at the server by now. */
let closeTrip: Trip | undefined

const known = (env: ConnectionStatus['env'] | undefined) => (env === 'unknown' ? undefined : env)
/** All that decides about a Close, as it is known now. `trip`: of the review that would be sent. */
export const closeFacts = (trip?: Trip): CloseFacts => ({
  serverId: getClient()?.server?.id,
  env: known(conn.get().status?.env),
  alone: conn.get().features.includes('orders.alone'),
  account: account.get(),
  live: accountLive.get(),
  intents: intents.get(),
  listed: intentsListed.get(),
  sends: sent.get(),
  now: serverNow(trip)
})
/** Throws while this Close may not be. */
function mustClose(t: CloseTarget | undefined, trip?: Trip) {
  const why = t ? whyNotClose(t, closeFacts(trip)) : SAY.changed
  if (why) throw new Error(why)
}
function stillCloses() {
  if (!closeTrip) throw new Error(SAY.clock)
  mustClose(closing, closeTrip)
}

/** Drop the review of a close (its sheet closed). One being sent is answered first. */
export function editClose() {
  if (closePhase.get().kind === 'sending') return
  closing = closeTrip = undefined
  closeFlow.edit()
}

/** Have the server check and store the one order that ends this position, at the price it can trade at now. */
export async function reviewClose(target: CloseTarget): Promise<void> {
  if (closePhase.get().kind === 'sending') return
  closing = target
  closeTrip = undefined
  await closeFlow.review(target, describeIntent)
  checkClose()
}

/** The order is written here and nowhere else, from the position as it was tapped; what the server stored of it must be that, field by field. */
async function previewClose(t: CloseTarget): Promise<OrderIntent> {
  mustClose(t)
  const { symbol, accountNumber } = t
  await learnTick({ symbol }, (input) => call('symbols.resolve', { input }))
  mustClose(t)
  const order = closeOrder(t, getQuote(t.streamerSymbol), isFresh(t.streamerSymbol), { symbol })
  const asked = moment()
  const i = await api.preview({ accountNumber, operation: 'place', order, closes: true, alone: true, clientRequestId: requestId() })
  const trip = { server: i.createdAt, asked, answered: moment() }
  const why = whyNotReviewed(i, t, order)
  if (why) throw new Error(why)
  mustClose(t, trip)
  closeTrip = trip
  return i
}

/** Anything that no longer allows it drops its review, and says why. */
function checkClose() {
  if (!closing || !inReview(closePhase.get())) return
  const why = whyNotClose(closing, closeFacts(closeTrip))
  if (why) closeFlow.fail([why])
}
for (const s of [account, accountLive, intents, intentsListed, sent]) s.subscribe(checkClose)

/**
 * Sign the reviewed close and send it, once. The hours, the clock and all else
 * are looked at here, and again when it is signed (`stillCloses`). What came of
 * it is told until it is closed: the position's row does not say it.
 */
export async function sendClose(): Promise<void> {
  checkClose()
  await sendKept(closeFlow, true)
  const p = closePhase.get()
  if (p.kind === 'sent') keepAnswer(p, p)
  else checkClose()
}

// ------------------------------------------------------------------ approvals

const busy = new Set<string>()

/** One at a time per order: a second tap does nothing. */
async function once<T>(key: string, fn: () => Promise<T>): Promise<T> {
  if (busy.has(key)) throw new Error('Already in progress')
  busy.add(key)
  try {
    return await fn()
  } finally {
    busy.delete(key)
  }
}

/** The other working orders of the bracket this order belongs to: cancelling the bracket ends them too. */
export const bracketMates = (o: Order, orders: readonly Order[] = []) =>
  o.complexOrderId ? orders.filter((x) => x.complexOrderId === o.complexOrderId && x.accountNumber === o.accountNumber && x.id !== o.id && isWorking(x)) : []

/** An answer of the server this phone was with when it asked. */
const putFrom = (c: TastyDeskClient | null, i: OrderIntent) => void (c && c === getClient() && takeIntents(c, i))

/** Look again for what became of an action whose outcome is unknown. Sends nothing to the market. */
export const recheck = async (i: OrderIntent) => putFrom(getClient(), await call('intents.recheck', { intentId: i.id }))
/** Seen: stop showing the warning on this phone, and never more than that, whatever this phone may do by now. The server keeps checking. */
export const hide = (i: OrderIntent) => acknowledge(i, true)
/** The same, and if this phone may trade, the order no longer holds back another close: only for a button that says so. */
export async function acknowledge(i: OrderIntent, hideOnly?: true): Promise<void> {
  try {
    putFrom(getClient(), await call('intents.acknowledge', { intentId: i.id, seen: shownVersion(i), outcome: i.outcome, hideOnly }))
    noteTold(i.id, stateOf(i))
  } catch (e) {
    if (!(e instanceof RpcError) || e.code !== ERR.notFound) throw e
    letGo(i.id)
  }
}
/** Stop following a send its server has no record of. */
export function letGo(id: string) {
  dropSent(id)
  forgetIntent(id)
}

/** What approving says, on the button and to Face ID / Touch ID. */
export const approvalWords = (a: AgentApproval) => plainWords(describeApproval(a))

/** The stored order behind an agent's request, with its review's warnings: the request leaves them out, and this phone may never have been sent the review. */
export const approvalReview = (intentId: string) => call('intents.get', { intentId })

/**
 * Answer an agent's request. Approving signs exactly what was shown and the
 * order behind it, so it takes the review that is on screen; rejecting needs
 * neither that nor a key.
 */
export function answerApproval(a: AgentApproval, approved: boolean, shown?: OrderIntent): Promise<null> {
  return once(`approval:${a.id}`, async () => {
    if (!approved) return call('approvals.respond', { id: a.id, approved: false })
    if (a.intentId && shown?.id !== a.intentId) throw new Error('Not approved: the review of this order is not on screen yet')
    // approving sends the agent's order: this phone follows it like its own
    const from = getClient()
    const before = !!shown && isSent(shown.id)
    if (shown)
      return signed(shown, (c, confirm) => c.approveConfirmed(a, confirm, approvalWords(a))).catch((e) => {
        // one that did not go out is said by the request itself, which still waits for its answer
        if (!isLostAnswer(e)) {
          if (!before) dropSent(shown.id)
        } else if (from === getClient()) {
          putLost(shown)
          void askSent()
        }
        throw e
      })
    return signingClient().approveConfirmed(a, confirmTrade, approvalWords(a))
  })
}

/** By its own report alone. What a list shows as working comes from `useOrders`, which knows of replaced orders too. */
export const isWorking = (o: Order) => !isDone(o)

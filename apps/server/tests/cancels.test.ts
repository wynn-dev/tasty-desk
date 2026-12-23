import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, it } from 'bun:test'
import type { OrderRequest } from '@tasty-desk/core/types'
import { ApiError, isTerminal, mapOrder } from '@tasty-desk/core'
import { acknowledgement, cancelResultText, shownVersion } from '@tasty-desk/core/cancels'
import { device, fixture, rawOrder, until, type Fixture } from './fakeBroker'
import { cancelOrder, pairClient, startServer, waitFor, type Harness } from './helpers'

// Getting out of an order never waits on someone else's unsent request: only
// a cancel that was claimed for sending holds back another one, and the
// broker gets at most one.

let f: Fixture
const realNow = Date.now
afterEach(() => {
  Date.now = realNow
  f?.close()
})
/** Let time pass without waiting for it, so a slow machine cannot end a review early. */
const pass = (ms: number) => {
  const now = Date.now
  Date.now = () => now() + ms
}

const cancels = () => f.broker.transmits.filter((t) => t.kind === 'cancel' || t.kind === 'cancelComplex').length
const cancelOf = (raw: { id: number }, clientRequestId: string) => ({ accountNumber: 'A1', orderId: String(raw.id), clientRequestId })
const change = (raw: { id: number }, price: number) => ({ accountNumber: 'A1', operation: 'replace' as const, orderId: String(raw.id), changes: { orderType: 'Limit' as const, timeInForce: 'Day' as const, price } })
/** The broker answers cancels only once `release` is called. */
function slowBroker() {
  let release!: () => void
  const open = new Promise<void>((r) => (release = r))
  f.broker.script = async (op, b) => {
    await open
    return b.accept(op)
  }
  return () => release()
}

describe('an unsent request blocks nobody', () => {
  it("another device's prepared cancel does not hold up the owner's", async () => {
    f = fixture()
    const o = f.broker.hold('A1')
    const other = await f.engine.prepareCancel(device('first'), cancelOf(o, 'one'))
    const mine = await f.engine.cancel(device('owner'), cancelOf(o, 'two'))
    expect(mine.outcome).toBe('accepted')
    expect(cancels()).toBe(1)
    // the prepared one is now too late: told so, not sent
    const late = await f.engine.submit(device('first'), { intentId: other.id, accountNumber: 'A1' })
    expect(late.id).toBe(other.id)
    expect(late.outcome).toBe('refused')
    expect(late.error).toContain('accepted by tastytrade')
    expect(late.error).toContain(mine.id)
    expect(cancels()).toBe(1)
  })

  it('the same for a complex order', async () => {
    f = fixture()
    f.broker.hold('A1', { 'complex-order-id': 88 })
    await f.engine.prepareCancel(device('first'), { accountNumber: 'A1', complexOrderId: '88', clientRequestId: 'one' })
    await f.engine.cancel(device('owner'), { accountNumber: 'A1', complexOrderId: '88', clientRequestId: 'two' })
    expect(cancels()).toBe(1)
  })

  it('a prepared change blocks neither a cancel nor another change', async () => {
    f = fixture()
    const o = f.broker.hold('A1')
    await f.engine.preview(device('first'), change(o, 1.1))
    expect((await f.engine.cancel(device('owner'), cancelOf(o, 'two'))).outcome).toBe('accepted')
    const p = f.broker.hold('A1')
    await f.engine.preview(device('first'), change(p, 1.1))
    const mine = await f.engine.preview(device('owner'), change(p, 1.2))
    expect((await f.engine.submit(device('owner'), { intentId: mine.id, accountNumber: 'A1' })).outcome).toBe('accepted')
    expect(f.broker.transmits.map((t) => t.kind)).toEqual(['cancel', 'replace'])
  })
})

describe('one cancel reaches the broker', () => {
  it('two principals racing at the claim: the first sends, the other is told', async () => {
    f = fixture()
    const o = f.broker.hold('A1')
    const release = slowBroker()
    // both are past every check and wait for their token, then claim in turn
    let waiting = 0
    let go!: () => void
    const gate = new Promise<void>((r) => (go = r))
    f.broker.prepare = async () => {
      waiting++
      await gate
    }
    const a = f.engine.cancel(device('first'), cancelOf(o, 'one'))
    const b = f.engine.cancel(device('second'), cancelOf(o, 'two'))
    // on a failure of either, let the assertion below report it
    await until(() => waiting === 2, 1000, 'both cancels at the boundary').catch(() => {})
    go()
    await until(() => cancels() > 0)
    release()
    const [ra, rb] = await Promise.allSettled([a, b])
    expect([ra.status, rb.status]).toEqual(['fulfilled', 'fulfilled'])
    const out = [ra, rb].map((r) => (r as PromiseFulfilledResult<Awaited<typeof a>>).value)
    expect(out.map((i) => i.outcome).sort()).toEqual(['accepted', 'refused'])
    const won = out.find((i) => i.outcome === 'accepted')!
    const lost = out.find((i) => i.outcome === 'refused')!
    expect(lost.error).toContain('being sent')
    expect(lost.error).toContain(won.id)
    expect(cancels()).toBe(1)
  })

  it('a cancel with an unknown outcome still blocks, and says so', async () => {
    f = fixture()
    const o = f.broker.hold('A1')
    f.broker.script = () => ({ kind: 'unknown', reason: 'HTTP 503' })
    const first = await f.engine.cancel(device('first'), cancelOf(o, 'one'))
    expect(first.outcome).toBe('unknown')
    const mine = await f.engine.cancel(device('owner'), cancelOf(o, 'two'))
    expect(mine.outcome).toBe('refused')
    expect(mine.error).toContain('outcome is unknown')
    expect(mine.error).toContain('This request was not sent. Recheck it:')
    expect(mine.error).toContain('You can always cancel the order at tastytrade.')
    expect(cancels()).toBe(1)
  })

  it('an unknown outcome never ages out, not even over a restart', async () => {
    f = fixture()
    const o = f.broker.hold('A1')
    f.broker.script = () => ({ kind: 'unknown', reason: 'HTTP 503' })
    const first = await f.engine.cancel(device('owner'), cancelOf(o, 'one'))
    expect(first.outcome).toBe('unknown')
    pass(600_000)
    expect((await f.engine.cancel(device('owner'), cancelOf(o, 'two'))).outcome).toBe('refused')
    f.engine.stop()
    const late = await f.restart().cancel(device('owner'), cancelOf(o, 'three'))
    expect(late.outcome).toBe('refused')
    expect(late.error).toContain(first.id)
    expect(cancels()).toBe(1)
  })

  it('a cancel the broker rejected does not block the next one', async () => {
    f = fixture()
    const o = f.broker.hold('A1')
    f.broker.script = () => ({ kind: 'rejected', status: 422, errors: [], message: 'not cancellable' })
    expect((await f.engine.cancel(device('first'), cancelOf(o, 'one'))).outcome).toBe('rejected')
    f.broker.script = null
    expect((await f.engine.cancel(device('owner'), cancelOf(o, 'two'))).outcome).toBe('accepted')
    expect(cancels()).toBe(2)
  })

  for (const who of ['first', 'owner'])
    it(`a cancel sent late in its review still holds back ${who === 'first' ? 'its own' : "another device's"} next one`, async () => {
      f = fixture()
      const o = f.broker.hold('A1')
      const release = slowBroker()
      const i = await f.engine.prepareCancel(device('first'), cancelOf(o, 'one'))
      pass(100_000)
      const sending = f.engine.submit(device('first'), { intentId: i.id, accountNumber: 'A1' })
      await until(() => cancels() === 1)
      pass(30_000) // the review is over; the DELETE is still on its way
      const next = f.engine.cancel(device(who), cancelOf(o, 'two'))
      await Bun.sleep(20)
      release()
      const r = await next
      expect(r.outcome).toBe('refused')
      expect(r.id).not.toBe(i.id)
      expect((await sending).outcome).toBe('accepted')
      expect(cancels()).toBe(1)
    })
})

describe('the request id of a second cancel', () => {
  it('stays bound to that order: it can never cancel another one', async () => {
    f = fixture()
    const me = device('owner')
    const a = f.broker.hold('A1')
    const b = f.broker.hold('A1')
    const c = f.broker.hold('B2')
    f.broker.script = () => ({ kind: 'unknown', reason: 'HTTP 503' })
    await f.engine.cancel(me, cancelOf(a, 'x'))
    const second = await f.engine.cancel(me, cancelOf(a, 'y'))
    await expect(f.engine.cancel(me, cancelOf(b, 'y'))).rejects.toThrow(/different request/)
    await expect(f.engine.cancel(me, { ...cancelOf(c, 'y'), accountNumber: 'B2' })).rejects.toThrow(/different request/)
    // the same request again: the same answer
    expect((await f.engine.cancel(me, cancelOf(a, 'y'))).id).toBe(second.id)
    expect(cancels()).toBe(1)
  })
})

describe('another cancel after an unknown one', () => {
  const lost = () => (f.broker.script = () => ({ kind: 'unknown', reason: 'HTTP 503' }))
  const owner = device('owner')
  /** An unknown cancel of a working order; `recheck` says whether a complete recheck followed. */
  async function unknownCancel(recheck = true) {
    f = fixture()
    // no scans of its own accord: each test decides what a recheck sees
    f.engine.reconciler.stop()
    const o = f.broker.hold('A1')
    lost()
    const first = await f.engine.cancel(owner, cancelOf(o, 'one'))
    expect(first.outcome).toBe('unknown')
    f.broker.script = null
    if (recheck) expect((await f.engine.recheck(first.id)).cancelAgain).toBeDefined()
    return { o, first }
  }
  const again = (first: { id: string }, clientRequestId: string, who = owner) => f.engine.prepareCancelAgain(who, { accountNumber: 'A1', intentId: first.id, clientRequestId })
  const send = (i: { id: string }, who = owner) => f.engine.submit(who, { intentId: i.id, accountNumber: 'A1' })

  it('gets the owner out: its own review says what it does, and both settle', async () => {
    const { o, first } = await unknownCancel()
    const review = await again(first, 'two')
    expect(review.outcome).toBe('reviewed')
    expect(review.resendOf).toBe(first.id)
    expect(review.summary[0]).toBe(`An earlier cancel (intent ${first.id}) has an unknown outcome. This sends another one.`)
    expect(cancels()).toBe(1) // nothing is sent before the owner confirms
    const offered = f.engine.view(first.id)!
    await until(() => Date.now() > offered.updatedAt)
    expect((await send(review)).outcome).toBe('accepted')
    // used up, in a newer version: clients drop older ones
    const used = f.engine.view(first.id)!
    expect(used.cancelAgain).toBeUndefined()
    expect(used.updatedAt).toBeGreaterThan(offered.updatedAt)
    expect(cancels()).toBe(2)
    Object.assign(o, { status: 'Cancelled', 'updated-at': Date.now() + 1000 })
    await f.engine.recheck(first.id)
    await f.engine.recheck(review.id)
    for (const id of [first.id, review.id]) expect(f.engine.view(id)).toMatchObject({ outcome: 'accepted', broker: { cancelResult: 'cancelled' } })
  })

  it('is not offered before a recheck', async () => {
    const { first } = await unknownCancel(false)
    expect(first.cancelAgain).toBeUndefined()
    await expect(again(first, 'two')).rejects.toThrow(/complete recheck/)
    expect(cancels()).toBe(1)
  })

  it('a partial, conflicting or failed recheck does not count', async () => {
    const { o, first } = await unknownCancel(false)
    const orders = [mapOrder(o)]
    const none = { orders: [], complete: true }
    f.broker.scanScript = () => ({ live: { orders, complete: true }, history: { orders: [], complete: false } })
    expect((await f.engine.recheck(first.id)).cancelAgain).toBeUndefined()
    f.broker.scanScript = () => ({ live: { orders, complete: false }, history: none })
    expect((await f.engine.recheck(first.id)).cancelAgain).toBeUndefined()
    f.broker.scanScript = () => {
      throw new Error('HTTP 503')
    }
    expect((await f.engine.recheck(first.id)).cancelAgain).toBeUndefined()
    // complete, but the order is not there, or is on another account
    f.broker.scanScript = () => ({ live: none, history: none })
    expect((await f.engine.recheck(first.id)).cancelAgain).toBeUndefined()
    f.broker.scanScript = () => ({ live: { orders: [{ ...orders[0], accountNumber: 'B2' }], complete: true }, history: none })
    expect((await f.engine.recheck(first.id)).cancelAgain).toBeUndefined()
    await expect(again(first, 'two')).rejects.toThrow(/complete recheck/)
    expect(cancels()).toBe(1)
  })

  it('a recheck that began before the cancel became unknown does not count', async () => {
    f = fixture()
    f.engine.reconciler.stop()
    const o = f.broker.hold('A1')
    let answer!: () => void
    f.broker.script = async () => {
      await new Promise<void>((r) => (answer = r))
      return { kind: 'unknown', reason: 'HTTP 503' }
    }
    const sending = f.engine.cancel(owner, cancelOf(o, 'one'))
    await until(() => cancels() === 1)
    let scanned!: () => void
    const scan = f.broker.scanOrders.bind(f.broker)
    f.broker.scanOrders = async (acct) => {
      await new Promise<void>((r) => (scanned = r))
      return scan(acct)
    }
    const row = f.engine.list({ unresolved: true })[0]
    const early = f.engine.recheck(row.id)
    answer()
    const first = await sending
    scanned()
    expect(await early).toMatchObject({ lastCheckComplete: true, outcome: 'unknown' })
    expect(f.engine.view(first.id)!.cancelAgain).toBeUndefined()
    f.broker.scanOrders = scan
    expect((await f.engine.recheck(first.id)).cancelAgain).toBeDefined()
  })

  for (const when of ['after the recheck', 'during it'])
    it(`a recheck does not count once the order was Cancel Requested and back to working ${when}`, async () => {
      f = fixture()
      f.engine.reconciler.stop()
      const o = f.broker.hold('A1')
      lost()
      const first = await f.engine.cancel(owner, cancelOf(o, 'one'))
      const back = () => {
        for (const status of ['Cancel Requested', 'Live']) {
          Object.assign(o, { status, 'updated-at': o['updated-at'] + 10 })
          f.broker.store('A1').observeOrder(mapOrder(o))
          f.engine.onOrder('A1', mapOrder(o))
        }
      }
      const orders = [mapOrder(o)]
      f.broker.scanScript = () => {
        if (when === 'during it') back()
        return { live: { orders, complete: true }, history: { orders: [], complete: true } }
      }
      await f.engine.recheck(first.id)
      if (when === 'after the recheck') {
        const review = await again(first, 'early')
        back()
        expect((await send(review)).outcome).toBe('refused')
      }
      expect(f.engine.view(first.id)).toMatchObject({ outcome: 'unknown', checks: 1 })
      expect(f.engine.view(first.id)!.cancelAgain).toBeUndefined()
      await expect(again(first, 'two')).rejects.toThrow(/complete recheck/)
      expect(cancels()).toBe(1)
      f.broker.scanScript = null
      expect((await f.engine.recheck(first.id)).cancelAgain).toBeDefined()
    })

  // Every report of the broker counts, whichever version of the order it loses to.
  type Report = [status: string, at: number]
  const stops: { heard: Report[] }[] = [
    { heard: [['Cancel Requested', 1], ['Live', 2]] },
    { heard: [['Live', 2], ['Cancel Requested', 1]] },
    { heard: [['Cancel Requested', -1]] },
    { heard: [['Cancel Requested', 0], ['Live', 2]] },
    { heard: [['Live', 3], ['Live', 2], ['Cancel Requested', 1]] },
    { heard: [['Live', 2], ['Cancel Requested', 1], ['Live', 3]] }
  ]
  for (const { heard } of stops)
    for (const when of ['after the recheck', 'during it', 'some during, some after', 'after the review'])
      it(`${heard.map(([s, at]) => `${s} (${at})`).join(', ')} ${when}: not offered until a new recheck`, async () => {
        const { o, first } = await unknownCancel(false)
        const t = Number(o['updated-at'])
        const orders = [mapOrder(o)]
        const left = [...heard]
        const hear = (n = left.length) => {
          for (const [status, at] of left.splice(0, n)) {
            const seen = mapOrder({ ...o, status, 'updated-at': t + at })
            f.engine.onOrders('A1', [seen])
            f.broker.store('A1').observeOrder(seen)
          }
        }
        f.broker.scanScript = () => {
          if (when === 'during it') hear()
          else if (when.startsWith('some')) hear(1)
          return { live: { orders, complete: true }, history: { orders: [], complete: true } }
        }
        await f.engine.recheck(first.id)
        const review = when === 'after the review' ? await again(first, 'early') : undefined
        hear()
        expect(f.engine.view(first.id)!.cancelAgain).toBeUndefined()
        expect(f.published.findLast((i) => i.id === first.id)!.cancelAgain).toBeUndefined()
        if (review) expect((await send(review)).outcome).toBe('refused')
        await expect(again(first, 'two')).rejects.toThrow(/complete recheck/)
        expect(cancels()).toBe(1)
        // the order still works: a fresh complete recheck offers it again
        Object.assign(o, { status: 'Live', 'updated-at': t + 10 })
        f.broker.scanScript = null
        expect((await f.engine.recheck(first.id)).cancelAgain).toBeDefined()
        expect((await send(await again(first, 'three'))).outcome).toBe('accepted')
        expect(cancels()).toBe(2)
      })

  // The permission does not wait for the database: another connection holds its write lock while the report arrives.
  for (const when of ['after the recheck', 'after the review', 'during the recheck'])
    for (const status of ['Cancel Requested', 'Cancelled', 'Filled'])
      it(`${status} while nothing can be saved, ${when}: not offered or sent until a new recheck`, async () => {
        const { o, first } = await unknownCancel(false)
        f.store.db.exec('PRAGMA busy_timeout = 0')
        const other = new Database(f.store.db.filename)
        const orders = [mapOrder(o)]
        const hear = () => {
          other.exec('BEGIN IMMEDIATE')
          f.engine.onOrders('A1', [mapOrder({ ...o, status, 'updated-at': Number(o['updated-at']) - 1 })])
          other.exec('ROLLBACK')
        }
        f.broker.scanScript = () => {
          if (when === 'during the recheck') hear()
          return { live: { orders, complete: true }, history: { orders: [], complete: true } }
        }
        await f.engine.recheck(first.id)
        const review = when === 'after the review' ? await again(first, 'early') : undefined
        if (when !== 'during the recheck') hear()
        other.close()
        expect(f.engine.view(first.id)!.cancelAgain).toBeUndefined()
        expect(f.published.findLast((i) => i.id === first.id)!.cancelAgain).toBeUndefined()
        if (review) expect((await send(review)).outcome).toBe('refused')
        await expect(again(first, 'two')).rejects.toThrow()
        expect(cancels()).toBe(1)
        if (status !== 'Cancel Requested') return
        f.broker.scanScript = null
        expect((await f.engine.recheck(first.id)).cancelAgain).toBeDefined()
        expect((await send(await again(first, 'three'))).outcome).toBe('accepted')
        expect(cancels()).toBe(2)
      })

  it('after a restart it takes a new complete recheck, also for a cancel reviewed before', async () => {
    const { first } = await unknownCancel()
    const review = await again(first, 'early')
    f.engine.stop()
    // the new server's own first check does not see everything
    const orders = f.broker.held.get('A1')!.map(mapOrder)
    f.broker.scanScript = () => ({ live: { orders, complete: true }, history: { orders: [], complete: false } })
    const e = f.restart()
    e.reconciler.stop()
    await e.recheck(first.id)
    expect(e.view(first.id)!.cancelAgain).toBeUndefined()
    expect((await e.submit(owner, { intentId: review.id, accountNumber: 'A1' })).outcome).toBe('refused')
    expect(cancels()).toBe(1)
    f.broker.scanScript = null
    expect((await e.recheck(first.id)).cancelAgain).toBeDefined()
    const next = await e.prepareCancelAgain(owner, { accountNumber: 'A1', intentId: first.id, clientRequestId: 'late' })
    expect((await e.submit(owner, { intentId: next.id, accountNumber: 'A1' })).outcome).toBe('accepted')
    expect(cancels()).toBe(2)
  })

  it('of a group, only the order a late report is about stops counting', async () => {
    f = fixture()
    f.engine.reconciler.stop()
    const [a, b] = [f.broker.hold('A1', { 'complex-order-id': 88 }), f.broker.hold('A1', { 'complex-order-id': 88 })]
    lost()
    const first = await f.engine.cancel(owner, { accountNumber: 'A1', complexOrderId: '88', clientRequestId: 'one' })
    expect((await f.engine.recheck(first.id)).cancelAgain).toEqual([{ orders: [String(a.id), String(b.id)] }])
    f.engine.onOrders('A1', [mapOrder({ ...a, status: 'Cancel Requested', 'updated-at': Number(a['updated-at']) - 1 })])
    expect(f.engine.view(first.id)!.cancelAgain).toEqual([{ orderId: String(b.id), orders: [String(b.id)] }])
    // the same order id on another account says nothing about this one
    f.engine.onOrders('B2', [mapOrder({ ...b, 'account-number': 'B2', status: 'Cancel Requested' })])
    expect(f.engine.view(first.id)!.cancelAgain).toHaveLength(1)
  })

  it('found by its request id: the same choices and the same expiry as by its id', async () => {
    const { first } = await unknownCancel()
    const byId = f.engine.get(owner, first.id)
    expect(byId.cancelAgain).toBeDefined()
    expect(f.engine.byRequest(owner, 'A1', 'one')).toEqual(byId)
    // never sent, and past its expiry
    const o = f.broker.hold('A1')
    const unsent = await f.engine.prepareCancel(owner, cancelOf(o, 'two'))
    pass(unsent.expiresAt - Date.now() + 1)
    expect(f.engine.byRequest(owner, 'A1', 'two').outcome).toBe('expired')
    expect(f.published.findLast((i) => i.id === unsent.id)!.outcome).toBe('expired')
    expect(f.engine.get(owner, unsent.id).outcome).toBe('expired')
  })

  it('found by its request id in another environment: expired like any, with nothing to choose or publish', async () => {
    const { first } = await unknownCancel()
    const unsent = await f.engine.prepareCancel(owner, cancelOf(f.broker.hold('A1'), 'two'))
    f.store.db.query("UPDATE intents SET env = 'sandbox'").run()
    const told = f.published.length
    pass(unsent.expiresAt - Date.now() + 1)
    expect(f.engine.byRequest(owner, 'A1', 'one')).toMatchObject({ id: first.id, env: 'sandbox', outcome: 'unknown' })
    expect(f.engine.byRequest(owner, 'A1', 'one').cancelAgain).toBeUndefined()
    expect(f.engine.byRequest(owner, 'A1', 'two').outcome).toBe('expired')
    expect(f.published).toHaveLength(told)
  })

  it('a plain cancel is still refused, so cancelling everything never sends another', async () => {
    const { o } = await unknownCancel()
    const plain = await f.engine.cancel(owner, cancelOf(o, 'two'))
    expect(plain.outcome).toBe('refused')
    expect(plain.error).toContain('another cancel can be reviewed')
    expect(cancels()).toBe(1)
  })

  it('an agent can neither review nor send one', async () => {
    const { o, first } = await unknownCancel()
    const agent = { ...device('agent'), ref: { kind: 'agent' as const, id: 'agent' }, owns: (r: { principal: { kind: string } }) => r.principal.kind === 'agent' }
    await expect(again(first, 'two', agent)).rejects.toThrow(/Only a paired device/)
    const review = await again(first, 'three')
    await expect(send(review, agent)).rejects.toThrow(/No such order intent/)
    expect((await f.engine.cancel(agent, cancelOf(o, 'four'))).outcome).toBe('refused')
    expect(cancels()).toBe(1)
  })

  it('two devices at once send one', async () => {
    const { first } = await unknownCancel()
    const other = device('phone')
    const [a, b] = await Promise.all([again(first, 'two'), again(first, 'two', other)])
    const out = await Promise.all([send(a), send(b, other)])
    expect(out.map((i) => i.outcome).sort()).toEqual(['accepted', 'refused'])
    expect(cancels()).toBe(2)
  })

  for (const status of ['Filled', 'Cancel Requested'])
    it(`nothing is sent when the order is ${status} by the time it would be`, async () => {
      const { o, first } = await unknownCancel()
      const review = await again(first, 'two')
      Object.assign(o, { status, 'updated-at': Date.now() + 1000 })
      const out = await send(review)
      expect(out.outcome).toBe('refused')
      expect(out.error).toContain(status)
      expect(cancels()).toBe(1)
    })

  it('nothing is sent when the stream reports the fill while the order is being loaded', async () => {
    const { o, first } = await unknownCancel()
    const review = await again(first, 'two')
    const load = f.broker.getOrder.bind(f.broker)
    f.broker.getOrder = async (acct, id) => {
      const stale = await load(acct, id)
      f.broker.store(acct).observeOrder(mapOrder({ ...o, status: 'Filled', 'updated-at': Date.now() + 1000 }))
      f.broker.store(acct).observeOrder = () => {}
      return stale
    }
    expect((await send(review)).outcome).toBe('refused')
    expect(cancels()).toBe(1)
  })

  it('if it ends unknown too, yet another needs its own recheck', async () => {
    const { first } = await unknownCancel()
    const [two, spare] = [await again(first, 'two'), await again(first, 'spare')]
    lost()
    expect((await send(two)).outcome).toBe('unknown')
    f.broker.script = null
    expect(f.engine.view(first.id)!.cancelAgain).toBeUndefined()
    expect((await send(spare)).outcome).toBe('refused')
    await expect(again(two, 'three')).rejects.toThrow(/complete recheck/)
    const checked = await f.engine.recheck(two.id)
    expect(checked.cancelAgain).toBeDefined()
    // only the latest one can be followed by another
    expect(f.engine.view(first.id)!.cancelAgain).toBeUndefined()
    await expect(again(first, 'four')).rejects.toThrow(/complete recheck/)
    expect((await send(await again(two, 'five'))).outcome).toBe('accepted')
    expect(cancels()).toBe(3)
  })

  it('a complex order: only what the recheck showed working; what ended since the review is not sent', async () => {
    f = fixture()
    f.engine.reconciler.stop()
    const group = { 'complex-order-id': 88 }
    const a = f.broker.hold('A1', group)
    const b = f.broker.hold('A1', group)
    lost()
    const first = await f.engine.cancel(owner, { accountNumber: 'A1', complexOrderId: '88', clientRequestId: 'one' })
    f.broker.script = null
    f.broker.scanScript = () => ({ live: { orders: [], complete: true }, history: { orders: [], complete: true } })
    expect((await f.engine.recheck(first.id)).cancelAgain).toBeUndefined()
    f.broker.scanScript = () => ({ live: { orders: [mapOrder(a)], complete: true }, history: { orders: [], complete: true } })
    expect((await f.engine.recheck(first.id)).cancelAgain).toBeDefined()
    // the group's DELETE would reach the other one too
    await expect(again(first, 'both')).rejects.toThrow(`can be cancelled again: order #${a.id}.`)
    f.broker.scanScript = null
    await f.engine.recheck(first.id)
    const [review, late] = [await again(first, 'two'), await again(first, 'three')]
    // answered, but the answer shows no order being cancelled
    expect(await send(review)).toMatchObject({ dispatch: 'acknowledged', outcome: 'unknown' })
    expect(f.broker.transmits.map((t) => t.kind)).toEqual(['cancelComplex', 'cancelComplex'])
    Object.assign(b, { status: 'Filled', 'updated-at': Date.now() + 1000 })
    expect((await send(late)).outcome).toBe('refused')
    expect(cancels()).toBe(2)
  })

  for (const status of ['Filled', 'Cancelled', 'Cancel Requested'])
    for (const group of [false, true])
      it(`the offer ends at once ${group ? 'for the order of a group that' : 'when'} the stream says ${group ? '' : 'the order '}is ${status}`, async () => {
        f = fixture()
        f.engine.reconciler.stop()
        const raw = f.broker.hold('A1', group ? { 'complex-order-id': 88 } : {})
        const other = group ? f.broker.hold('A1', { 'complex-order-id': 88, status: 'Contingent' }) : undefined
        lost()
        const first = await f.engine.cancel(owner, { accountNumber: 'A1', ...(group ? { complexOrderId: '88' } : { orderId: String(raw.id) }), clientRequestId: 'one' })
        f.broker.script = null
        expect((await f.engine.recheck(first.id)).cancelAgain).toBeDefined()
        const review = await again(first, 'two')
        Object.assign(raw, { status, 'updated-at': Date.now() + 1000 })
        f.engine.onOrder('A1', mapOrder(raw))
        // told to every client, which closes a review already open
        const left = other && { orderId: status === 'Cancel Requested' ? String(other.id) : undefined, orders: [String(other.id)] }
        for (const v of [f.published.filter((i) => i.id === first.id).at(-1)!, f.engine.list().find((i) => i.id === first.id)!]) expect(v.cancelAgain).toEqual(left && [left])
        const named = (orderId: string | undefined, clientRequestId: string) => f.engine.prepareCancelAgain(owner, { accountNumber: 'A1', intentId: first.id, orderId, clientRequestId })
        await expect(named(String(raw.id), 'three')).rejects.toThrow(/already (Filled|Cancelled)|can be sent only while/)
        expect((await send(review)).outcome).toBe('refused')
        expect(cancels()).toBe(1)
        // the other one still works, and the recheck showed it
        if (left) expect((await send(await named(left.orderId, 'four'))).outcome).not.toBe('refused')
      })

  for (const when of ['after the recheck', 'during it'])
    it(`a complex order: a recheck does not count for a member that was Cancel Requested and back to working ${when}`, async () => {
      f = fixture()
      f.engine.reconciler.stop()
      const [a, b] = [f.broker.hold('A1', { 'complex-order-id': 88 }), f.broker.hold('A1', { 'complex-order-id': 88 })]
      lost()
      const first = await f.engine.cancel(owner, { accountNumber: 'A1', complexOrderId: '88', clientRequestId: 'one' })
      const back = () => {
        for (const status of ['Cancel Requested', 'Live']) {
          Object.assign(a, { status, 'updated-at': a['updated-at'] + 10 })
          f.engine.onOrder('A1', mapOrder(a))
          expect(f.engine.view(first.id)).toMatchObject({ outcome: 'unknown' })
        }
      }
      const orders = [mapOrder(a), mapOrder(b)]
      f.broker.scanScript = () => {
        if (when === 'during it') back()
        return { live: { orders, complete: true }, history: { orders: [], complete: true } }
      }
      const checked = await f.engine.recheck(first.id)
      const one = [{ orderId: String(b.id), orders: [String(b.id)] }]
      expect(checked.cancelAgain).toEqual(when === 'during it' ? one : [{ orders: [String(a.id), String(b.id)] }])
      if (when === 'after the recheck') back()
      // the other one was shown working all along
      expect(f.engine.view(first.id)!.cancelAgain).toEqual(one)
      await expect(again(first, 'two')).rejects.toThrow(`can be cancelled again: order #${b.id}.`)
      f.broker.scanScript = null
      expect((await f.engine.recheck(first.id)).cancelAgain).toBeDefined()
    })

  it('its request id is bound to it', async () => {
    const { o, first } = await unknownCancel()
    const review = await again(first, 'two')
    expect((await again(first, 'two')).id).toBe(review.id)
    await expect(f.engine.cancel(owner, cancelOf(o, 'two'))).rejects.toThrow(/different request/)
    await expect(again(first, 'one')).rejects.toThrow(/different request/)
    expect(cancels()).toBe(1)
  })
})

// What was allowed is what the summary listed. The one who allows it takes a
// while (Face ID, an approval), and the orders move on meanwhile.
describe('a reviewed cancel goes out only while its orders are as the review listed them', () => {
  const leg = (quantity: number, remaining = quantity, action = 'Buy to Open') => ({ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: String(quantity), 'remaining-quantity': String(remaining), action, fills: [] })
  const exit = { 'complex-order-id': 88, 'complex-order-tag': 'OTOCO::order', status: 'Contingent' }
  const stop = { ...exit, 'order-type': 'Stop', price: undefined, 'stop-trigger': '0.5', 'time-in-force': 'GTC', legs: [leg(10, 10, 'Sell to Close')] }
  /** A bracket at the broker; its stop is what moves. */
  const held = () => {
    f.broker.hold('A1', { 'complex-order-id': 88, 'complex-order-tag': 'OTOCO::trigger-order', legs: [leg(10)] })
    f.broker.hold('A1', { ...exit, price: '2.0', legs: [leg(10, 10, 'Sell to Close')] })
    return f.broker.hold('A1', stop)
  }
  const one = (raw: { id: number }) => ({ orderId: String(raw.id) })
  const targets = {
    'one order': () => ({ moved: f.broker.hold('A1', { legs: [leg(10)] }), of: one }),
    'one exit of a bracket': () => ({ moved: held(), of: one }),
    'a bracket': () => ({ moved: held(), of: () => ({ complexOrderId: '88' }) })
  }
  /** At the broker, and told by the stream unless a test leaves that out. */
  const change = (raw: any, over: Record<string, unknown>, streamed = true) => {
    Object.assign(raw, over, { 'updated-at': Number(raw['updated-at']) + 5 })
    if (streamed) f.broker.store('A1').observeOrder(mapOrder(raw))
  }
  /** A broker whose cancel of a group reaches its open orders. */
  const reaches = () => {
    f.broker.script = (op, b) => {
      if (op.kind !== 'cancelComplex') return b.accept(op)
      const open = b.held.get('A1')!.filter((o) => String(o['complex-order-id']) === op.complexOrderId && !isTerminal(o.status))
      for (const o of open) change(o, { status: 'Cancel Requested' })
      return { kind: 'acknowledged', complexOrderId: op.complexOrderId, orders: open.map(mapOrder) }
    }
  }
  const prepare = (target: object, who = device('phone')) => f.engine.prepareCancel(who, { accountNumber: 'A1', clientRequestId: crypto.randomUUID(), ...target })
  const send = (i: { id: string }, who = device('phone')) => f.engine.submit(who, { intentId: i.id, accountNumber: 'A1' })

  const changes: [string, (raw: any, streamed?: boolean) => void, RegExp][] = [
    ['another price', (o, s) => change(o, { 'order-type': o['order-type'] === 'Stop' ? 'Stop Limit' : 'Limit', price: '1.25', 'price-effect': 'Debit' }, s), /\$1\.25 debit/],
    ['another stop', (o, s) => change(o, { 'order-type': 'Stop', price: undefined, 'stop-trigger': '0.6' }, s), /trigger \$0\.60/],
    ['another time in force', (o, s) => change(o, { 'time-in-force': 'Ext' }, s), /Ext/],
    ['another quantity', (o, s) => change(o, { legs: [leg(12, 12, o.legs[0].action)] }, s), /12 AAPL/],
    ['another side', (o, s) => change(o, { legs: [leg(10, 10, 'Sell Short')] }, s), /Sell Short/],
    ['another date', (o, s) => change(o, { 'time-in-force': 'GTD', 'gtc-date': '2027-01-15' }, s), /GTD until 2027-01-15/],
    ['another contract', (o, s) => change(o, { legs: [{ ...leg(10, 10, o.legs[0].action), symbol: 'MSFT' }] }, s), /10 MSFT/],
    ['a leg more', (o, s) => change(o, { legs: [...o.legs, { ...leg(1), symbol: 'MSFT' }] }, s), / \/ Buy to Open 1 MSFT/],
    ['credit for debit', (o, s) => change(o, { 'order-type': 'Limit', price: '1.0', 'price-effect': 'Credit' }, s), /\$1\.00 credit/],
    ['another role in its group, or the first one known', (o, s) => change(o, { 'complex-order-id': 88, 'complex-order-tag': 'OTOCO::trigger-order' }, s), /entry of OTOCO 88/],
    ['another kind of group', (o, s) => change(o, { 'complex-order-id': 88, 'complex-order-tag': 'OCO::order' }, s), /of OCO 88/],
    ['it waits for another order, or no longer does', (o, s) => change(o, { status: o.status === 'Contingent' ? 'Live' : 'Contingent' }, s), /Live|Contingent/],
    ['somebody else is cancelling it', (o, s) => change(o, { status: 'Cancel Requested' }, s), /Cancel Requested/],
    ['it is being replaced', (o, s) => change(o, { status: 'Replace Requested' }, s), /Replace Requested/],
    ['another price, and a part of it filled', (o, s) => change(o, { 'order-type': 'Limit', price: '1.25', 'price-effect': 'Debit', legs: [leg(10, 6, o.legs[0].action)] }, s), /6 of 10 AAPL remaining.*\$1\.25 debit/]
  ]
  /** Less left to fill: nothing the owner did not already allow. */
  const less: [string, (raw: any, streamed?: boolean) => void][] = [
    ['a part of it filled', (o, s) => change(o, { status: 'Live', legs: [leg(10, 6, o.legs[0].action)] }, s)],
    ['it filled', (o, s) => change(o, { status: 'Filled', legs: [leg(10, 0, o.legs[0].action)] }, s)],
    ['it filled and is still called Live', (o, s) => change(o, { status: 'Live', legs: [leg(10, 0, o.legs[0].action)] }, s)]
  ]
  for (const [name, target] of Object.entries(targets))
    for (const [what, happens, says] of changes)
      for (const streamed of [true, false])
        it(`${name}: ${what}, ${streamed ? 'told by the stream' : 'seen only by the last look'}`, async () => {
          f = fixture()
          reaches()
          const { moved, of } = target()
          const review = await prepare(of(moved))
          happens(moved, streamed)
          const out = await send(review)
          expect(out.outcome).toBe('refused')
          expect(out.error).toMatch(says)
          expect(out.error).toMatch(/[Nn]othing was sent/)
          expect(cancels()).toBe(0)
          // the same review never goes out later
          expect((await send(review)).outcome).toBe('refused')
          // a fresh one does, once, with the orders as they are now
          const fresh = await prepare(of(moved))
          expect(fresh.id).not.toBe(review.id)
          expect(fresh.summary).not.toEqual(review.summary)
          expect((await send(fresh)).outcome).toBe('accepted')
          expect(cancels()).toBe(1)
        })

  // In a fast market an order keeps filling while its cancel is being allowed.
  for (const [name, target] of Object.entries(targets))
    for (const [what, happens] of less)
      for (const streamed of [true, false])
        it(`${name}: ${what}, ${streamed ? 'told by the stream' : 'seen only by the last look'}: ${name !== 'a bracket' && what !== 'a part of it filled' ? 'nothing is left to cancel' : 'sent for what still works'}`, async () => {
          f = fixture()
          reaches()
          const { moved, of } = target()
          change(moved, { status: 'Live' })
          const review = await prepare(of(moved))
          happens(moved, streamed)
          const out = await send(review)
          const over = name !== 'a bracket' && what !== 'a part of it filled'
          expect(out.outcome).toBe(over ? 'refused' : 'accepted')
          if (over) expect(out.error).toMatch(/ Filled\b.*[Nn]othing was sent/)
          expect(cancels()).toBe(over ? 0 : 1)
          await send(review)
          expect(cancels()).toBe(over ? 0 : 1)
        })

  // An order that ended without filling may live on as another one, which the review did not list.
  for (const status of ['Cancelled', 'Expired', 'Rejected', 'Removed'])
    for (const filled of [0, 4])
      for (const [name, target] of Object.entries(targets))
        for (const streamed of [true, false])
          it(`${name}: it is ${status} with ${filled} of 10 filled, ${streamed ? 'told by the stream' : 'seen only by the last look'}: not sent`, async () => {
            f = fixture()
            reaches()
            const { moved, of } = target()
            const review = await prepare(of(moved))
            change(moved, { status, legs: [leg(10, 10 - filled, moved.legs[0].action)] }, streamed)
            const out = await send(review)
            expect(out.outcome).toBe('refused')
            expect(out.error).toMatch(new RegExp(`${status}${filled ? '.*4 of 10' : ''}.*[Nn]othing was sent`))
            expect(cancels()).toBe(0)
          })

  for (const streamed of [true, false])
    it(`one order: more of it left than the review listed, ${streamed ? 'told by the stream' : 'seen only by the last look'}: not sent`, async () => {
      f = fixture()
      const o = f.broker.hold('A1', { legs: [leg(10, 6)] })
      const review = await prepare({ orderId: String(o.id) })
      // the same order id with a new quantity: 6 left was allowed, 8 are
      change(o, { legs: [leg(12, 8)] }, streamed)
      expect(await send(review)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/changed since the review.*8 of 12 AAPL.*Nothing was sent/i) })
      expect(cancels()).toBe(0)
    })

  // The exit's own status may say so later than the entry's fill.
  for (const [what, n, entryIs] of [
    ['fills', 10, { status: 'Filled', legs: [leg(10, 0)] }],
    ['fills in part', 4, { status: 'Live', legs: [leg(10, 6)] }]
  ] as const)
    for (const streamed of [true, false])
      it(`one exit of a bracket, whose entry ${what} while the cancel is being allowed, ${streamed ? 'told by the stream' : 'seen only by the last look'}: not sent, and the next review says so`, async () => {
        f = fixture()
        const { moved, of } = targets['one exit of a bracket']()
        const entry = f.broker.held.get('A1')![0]
        const review = await prepare(of(moved))
        expect(review.summary.join()).not.toMatch(/The entry/)
        change(entry, entryIs, streamed)
        expect(await send(review)).toMatchObject({ outcome: 'refused', error: expect.stringContaining(`The entry #${entry.id} filled ${n} of 10`) })
        expect(cancels()).toBe(0)
        const fresh = await prepare(of(moved))
        expect(fresh.summary).toContain(`The entry #${entry.id} filled ${n} of 10: after this cancel that position is without this exit`)
        expect((await send(fresh)).outcome).toBe('accepted')
        expect(cancels()).toBe(1)
      })

  it('one exit of a bracket, whose entry the account does not list: the review says that it filled', async () => {
    f = fixture()
    const { moved, of } = targets['one exit of a bracket']()
    const entry = f.broker.held.get('A1')![0]
    change(entry, { status: 'Filled', legs: [leg(10, 0)] }, false)
    f.broker.store('A1').orders.delete(String(entry.id))
    expect((await prepare(of(moved))).summary).toContain(`The entry #${entry.id} filled 10 of 10: after this cancel that position is without this exit`)
  })

  for (const name of ['one exit of a bracket', 'a bracket'] as const)
    for (const [what, legs, still] of [
      ['its legs', undefined, "filled at least 4 of an unknown quantity; the rest couldn't be read"],
      ['how much of it filled', [{ ...leg(10), 'remaining-quantity': undefined, fills: undefined }], 'filled 4 of 10']
    ] as const)
      it(`${name}, of whose entry no report says ${what}: the review says so, and it is not sent once a fill is told`, async () => {
        f = fixture()
        reaches()
        const entry = f.broker.hold('A1', { 'complex-order-id': 88, 'complex-order-tag': 'OTOCO::trigger-order', legs })
        const target = name === 'a bracket' ? (f.broker.hold('A1', stop), { complexOrderId: '88' }) : one(f.broker.hold('A1', stop))
        const review = await prepare(target)
        const without = `after this cancel that position is without ${name === 'a bracket' ? 'these exits' : 'this exit'}`
        expect(review.summary).toContain(`What the entry #${entry.id} filled couldn't be read. If it filled, ${without}`)
        change(entry, { legs: [leg(10, 6)] })
        expect(await send(review)).toMatchObject({ outcome: 'refused', error: expect.stringContaining(`The entry #${entry.id} filled 4 of 10: ${without}`) })
        expect(cancels()).toBe(0)
        change(entry, { legs })
        const known = await prepare(target)
        expect(known.summary).toContain(`The entry #${entry.id} ${still}: ${without}`)
        expect((await send(known)).outcome).toBe('accepted')
        expect(cancels()).toBe(1)
      })

  // tastytrade leaves a replaced order out of its group.
  for (const name of ['one exit of a bracket', 'a bracket'] as const)
    for (const changes of [1, 2]) {
      const bracket = () => {
        const { moved, of } = targets[name]()
        const orders = f.broker.held.get('A1')!
        const [entry] = orders
        f.broker.getComplexOrder = async (_acct, id) => ({ id, orders: orders.filter((o) => String(o['complex-order-id']) === id && !orders.some((x) => x['replaces-order-id'] === o.id)).map(mapOrder) })
        /** Its price is changed while 5 fill; only this server's own list may leave that out. */
        const reprice = () => {
          change(entry, { status: 'Cancelled', legs: [leg(10, 5)] }, false)
          f.broker.store('A1').orders.delete(String(entry.id))
          let before = entry
          for (let n = 0; n < changes; n++) {
            if (n) change(before, { status: 'Cancelled' })
            before = f.broker.hold('A1', { 'complex-order-id': 88, 'complex-order-tag': 'OTOCO::trigger-order', 'replaces-order-id': before.id, legs: [leg(5)] })
          }
        }
        const line = `The entry #${entry.id} filled 5 of 10: after this cancel that position is without ${name === 'a bracket' ? 'these exits' : 'this exit'}`
        return { target: of(moved), reprice, line }
      }

      it(`${name}, whose entry fills in part as its price is changed (${changes}x) after the review: not sent, and the next review says so`, async () => {
        f = fixture()
        reaches()
        const { target, reprice, line } = bracket()
        const review = await prepare(target)
        expect(review.summary.join()).not.toMatch(/The entry/)
        reprice()
        expect(await send(review)).toMatchObject({ outcome: 'refused', error: expect.stringContaining(line) })
        expect(cancels()).toBe(0)
        const fresh = await prepare(target)
        expect(fresh.summary).toContain(line)
        expect((await send(fresh)).outcome).toBe('accepted')
        expect(cancels()).toBe(1)
      })
    }

  // Its legs don't say which part it has: a future's action is plain "Buy", whether it opens or closes.
  for (const name of ['one exit of a bracket', 'a bracket'] as const)
    it(`${name} on a future, whose repriced entry is told without its group and part: the review says what it filled, and a fill after it is not sent`, async () => {
      f = fixture()
      reaches()
      const future = (action: string, left: number) => ({ ...leg(2, left), 'instrument-type': 'Future', symbol: '/ESZ6', action })
      const before = f.broker.hold('A1', { 'complex-order-id': 88, 'complex-order-tag': 'OTOCO::trigger-order', legs: [future('Buy', 2)] })
      const exit = f.broker.hold('A1', { ...stop, legs: [future('Sell', 2)] })
      change(before, { status: 'Cancelled' })
      const entry = f.broker.hold('A1', { 'replaces-order-id': before.id, legs: [future('Buy', 2)] })
      const target = name === 'a bracket' ? { complexOrderId: '88' } : one(exit)
      const review = await prepare(target)
      expect(review.summary.join()).not.toMatch(/filled/)
      change(entry, { status: 'Filled', legs: [future('Buy', 0)] })
      const line = `The entry #${entry.id} filled 2 of 2: after this cancel that position is without ${name === 'a bracket' ? 'these exits' : 'this exit'}`
      expect(await send(review)).toMatchObject({ outcome: 'refused', error: expect.stringContaining(line) })
      expect(cancels()).toBe(0)
      const fresh = await prepare(target)
      expect(fresh.summary).toContain(line)
      expect((await send(fresh)).outcome).toBe('accepted')
      expect(cancels()).toBe(1)
    })

  const uncertain = 'its reports disagree about what filled'

  it('a bracket whose half-filled entry is in doubt: its review says that the size is not known', async () => {
    f = fixture()
    targets['a bracket']()
    const [entry] = f.broker.held.get('A1')!
    change(entry, { status: 'Live', legs: [leg(10, 5)] })
    const store = f.broker.store('A1')
    const shown = store.shown.bind(store)
    store.shown = (o) => ({ ...shown(o), uncertain })
    expect((await prepare({ complexOrderId: '88' })).summary.join()).toContain(`The entry #${entry.id} filled 5 of an unknown quantity: after this cancel`)
  })

  for (const doubt of ['none', 'before the review', 'since the review'] as const)
    it(`one exit of a bracket, nothing of whose entry is known to have filled, and it is in doubt: ${doubt}`, async () => {
      f = fixture()
      reaches()
      const { moved, of } = targets['one exit of a bracket']()
      const [entry] = f.broker.held.get('A1')!
      change(entry, { status: 'Live', legs: [leg(10, 10)] })
      let when = doubt === 'before the review'
      const store = f.broker.store('A1')
      const recordOf = store.recordOf.bind(store)
      store.recordOf = (id) => (id === String(entry.id) && when ? { ...recordOf(id)!, uncertain } : recordOf(id))
      const line = `What the entry #${entry.id} filled couldn't be read. If it filled, after this cancel that position is without this exit`
      const review = await prepare(of(moved))
      expect(review.summary.includes(line)).toBe(doubt === 'before the review')
      when = doubt !== 'none'
      expect(await send(review)).toMatchObject(doubt === 'since the review' ? { outcome: 'refused', error: `Changed since the review: ${line}. Nothing was sent; review it again.` } : { outcome: 'accepted' })
      expect(cancels()).toBe(doubt === 'since the review' ? 0 : 1)
    })

  // tastytrade may have no record of a replaced order any more; that must not make the rest impossible to cancel.
  for (const name of ['one exit of a bracket', 'a bracket'] as const) {
    const without = `after this cancel that position is without ${name === 'a bracket' ? 'these exits' : 'this exit'}`
    const answers: [string, Error, 'done' | 'in doubt' | 'working' | undefined, ((id: number) => string) | undefined][] = [
      ['not found, but done in our record', new ApiError('Order not found', 404), 'done', (id) => `The entry #${id} filled 5 of 10 by this server's stored record (tastytrade no longer has that order): ${without}`],
      ['not found, nor in our record', new ApiError('Order not found', 404), undefined, (id) => "What the entry #" + id + " filled before the price change couldn't be read (tastytrade no longer has that order). If it filled, " + without],
      ['not found, and still working in our record', new ApiError('Order not found', 404), 'working', (id) => `The entry #${id} filled at least 5 of 10; the rest couldn't be read (tastytrade no longer has that order): ${without}`],
      ['not found, and in our record done, but in doubt', new ApiError('Order not found', 404), 'in doubt', (id) => `The entry #${id} filled at least 5 of an unknown quantity; the rest couldn't be read (tastytrade no longer has that order): ${without}`],
      ['not to be had for now', new ApiError('Service unavailable', 503), 'done', undefined],
      ['a timeout', new ApiError('Network error', 0), 'done', undefined]
    ]
    for (const [what, error, stored, line] of answers)
      it(`${name}, whose entry before a change is ${what}: ${line ? 'the review says so, and it is sent' : 'no review'}`, async () => {
        f = fixture()
        reaches()
        const { moved, of } = targets[name]()
        const orders = f.broker.held.get('A1')!
        const [entry] = orders
        change(entry, { status: stored === 'working' ? 'Live' : 'Cancelled', legs: [leg(10, 5)] })
        if (!stored) f.forget(entry.id)
        if (stored === 'in doubt') Object.assign(f.broker.store('A1').orders.get(String(entry.id))!, { uncertain })
        orders.splice(0, 1)
        f.broker.hold('A1', { 'complex-order-id': 88, 'complex-order-tag': 'OTOCO::trigger-order', 'replaces-order-id': entry.id, legs: [leg(5)] })
        const get = f.broker.getOrder.bind(f.broker)
        f.broker.getOrder = async (acct, id) => (id === String(entry.id) ? Promise.reject(error) : get(acct, id))
        if (!line) return expect(prepare(of(moved))).rejects.toThrow(error.message)
        const review = await prepare(of(moved))
        expect(review.summary).toContain(line(entry.id))
        expect(review.summary.join()).not.toContain(`#${entry.id}: `)
        expect((await send(review)).outcome).toBe('accepted')
        expect(cancels()).toBe(1)
      })
  }

  it('one exit of a bracket, whose group cannot be read right before sending: not sent', async () => {
    f = fixture()
    const { moved, of } = targets['one exit of a bracket']()
    const review = await prepare(of(moved))
    f.broker.getComplexOrder = async () => Promise.reject(new Error('HTTP 503'))
    expect(await send(review)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/HTTP 503\. Nothing was sent; review it again/) })
    expect(cancels()).toBe(0)
  })

  it('one exit of a bracket, whose entry fills further than the review said: not sent', async () => {
    f = fixture()
    const { moved, of } = targets['one exit of a bracket']()
    const entry = f.broker.held.get('A1')![0]
    change(entry, { legs: [leg(10, 8)] })
    const review = await prepare(of(moved))
    expect(review.summary.join()).toMatch(/filled 2 of 10/)
    change(entry, { legs: [leg(10, 6)] })
    expect(await send(review)).toMatchObject({ outcome: 'refused', error: expect.stringContaining('filled 4 of 10') })
    expect(cancels()).toBe(0)
  })

  for (const name of Object.keys(targets) as (keyof typeof targets)[])
    for (const next of ['Received', 'Routed', 'In Flight', 'Live'])
      it(`${name}: a working order that is ${next} by now is the same order: sent`, async () => {
        f = fixture()
        reaches()
        const { moved, of } = targets[name]()
        change(moved, { status: 'Received' })
        const review = await prepare(of(moved))
        change(moved, { status: next })
        expect((await send(review)).outcome).toBe('accepted')
        expect(cancels()).toBe(1)
      })

  it('a bracket: one of its orders is missing from the last look: not sent', async () => {
    f = fixture()
    const { moved, of } = targets['a bracket']()
    const review = await prepare(of())
    f.broker.held.set('A1', f.broker.held.get('A1')!.filter((o) => o !== moved))
    expect(await send(review)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(new RegExp(`changed since the review.*#${moved.id}.*Nothing was sent`, 'i')) })
    expect(cancels()).toBe(0)
  })

  // The entry's first fill makes a position, and the cancel would leave it without its exits. Nothing is said
  // of what the exits do by then: they may work already, or still wait for the rest of the entry.
  for (const [what, n, entryIs] of [
    ['filled', 10, { status: 'Filled', legs: [leg(10, 0)] }],
    ['filled and is still called Live', 10, { status: 'Live', legs: [leg(10, 0)] }],
    ['filled in part and still works', 4, { status: 'Live', legs: [leg(10, 6)] }],
    ['was cancelled after a part of it filled', 4, { status: 'Cancelled', legs: [leg(10, 6)] }]
  ] as const)
    for (const streamed of [true, false])
      it(`a bracket whose entry ${what}, ${streamed ? 'told by the stream' : 'seen only by the last look'}: reviewed again with what is open now, and that the position will be without its exits`, async () => {
        f = fixture()
        reaches()
        const { of } = targets['a bracket']()
        const [entry, ...exits] = f.broker.held.get('A1')!
        const review = await prepare(of())
        expect(review.summary.join()).not.toMatch(/The entry/)
        change(entry, entryIs, streamed)
        const says = `The entry #${entry.id} filled ${n} of 10: after this cancel that position is without these exits`
        const out = await send(review)
        expect(out.outcome).toBe('refused')
        expect(out.error).toStartWith(`Changed since the review: ${says}`)
        expect(out.error).toEndWith('Nothing was sent; review it again.')
        expect(cancels()).toBe(0)
        const fresh = await prepare(of())
        const works = what.endsWith('still works') ? [entry] : []
        expect(fresh.broker!.orders.map((o) => o.id)).toEqual([...works, ...exits].map((o) => String(o.id)))
        expect(fresh.summary).toEqual([
          `Cancel complex order 88: ${works.length + 2} open orders`,
          ...works.map((o) => expect.stringMatching(new RegExp(`^#${o.id} entry .*Buy to Open 6 of 10 AAPL remaining`))),
          expect.stringMatching(new RegExp(`^#${exits[0].id} take profit`)),
          expect.stringMatching(new RegExp(`^#${exits[1].id} stop loss`)),
          says,
          'Account A1'
        ])
        expect((await send(fresh)).outcome).toBe('accepted')
        expect(cancels()).toBe(1)
      })

  it('a bracket whose entry had filled in part at its review, and fills further: sent, and the result says how much filled', async () => {
    f = fixture()
    reaches()
    const { of } = targets['a bracket']()
    const orders = f.broker.held.get('A1')!
    change(orders[0], { legs: [leg(10, 8)] })
    const review = await prepare(of())
    expect(review.summary).toContain(`The entry #${orders[0].id} filled 2 of 10: after this cancel that position is without these exits`)
    change(orders[0], { legs: [leg(10, 6)] }, false)
    const sent = await send(review)
    expect(sent).toMatchObject({ outcome: 'accepted', broker: { cancelResult: 'requested', orders: [{ filledQuantity: 4, quantity: 10 }, {}, {}] } })
    for (const o of orders) change(o, { status: 'Cancelled' })
    for (const o of orders) f.engine.onOrder('A1', mapOrder(o))
    const done = f.engine.view(review.id)!
    expect(cancelResultText(done)).toBe(`the orders ended differently · #${orders[0].id} filled 4 of 10 (Cancelled) · #${orders[1].id} Cancelled · #${orders[2].id} Cancelled · check positions`)
  })

  // The one rule: the review, made again right before sending, must say the
  // same or that a listed order has less left. Read here from the words alone.
  describe("a bracket's entry, by what it was at the review and what it is when the cancel is sent", () => {
    const states: Record<string, { status: string; legs: object[] }> = {}
    for (const filled of [0, 4, 7, 10]) {
      states[`working, ${filled} filled`] = { status: 'Live', legs: [leg(10, 10 - filled)] }
      states[`ended, ${filled} filled`] = { status: filled === 10 ? 'Filled' : 'Cancelled', legs: [leg(10, 10 - filled)] }
    }
    /** What the words of a review say: each open order with what is left of it, and each filled entry. */
    const read = (summary: string[]) => ({
      orders: summary.flatMap((l) => {
        const m = /^#(\d+) (.*?) (\d+)(?: of (\d+))? AAPL(?: remaining)? · (.*) · [\w ]+$/.exec(l)
        return m ? [{ id: m[1], left: Number(m[3]), rest: [m[2], m[4] ?? m[3], m[5]].join() }] : []
      }),
      entries: summary.flatMap((l) => {
        const m = /^The entry #(\d+) filled (\d+) of (\d+): after this cancel that position is without these exits$/.exec(l)
        return m ? [{ id: m[1], filled: m[2], whole: m[2] === m[3] }] : []
      })
    })
    const sameOrLess = (signed: string[], fresh: string[]) => {
      const [was, now] = [read(signed), read(fresh)]
      const listed = (id: string) => was.orders.find((o) => o.id === id)
      return (
        now.orders.every((o) => listed(o.id)?.rest === o.rest && o.left <= listed(o.id)!.left) &&
        was.orders.every((o) => now.orders.some((x) => x.id === o.id) || now.entries.some((x) => x.id === o.id && x.whole)) &&
        now.entries.every((e) => was.entries.some((x) => x.id === e.id && (x.filled === e.filled || listed(e.id))))
      )
    }
    /** Spelled out for an entry that moves on as orders do; from any other state only the same one may be sent. */
    const sends: Record<string, string[]> = {
      'working, 4 filled': ['working, 4 filled', 'working, 7 filled', 'working, 10 filled', 'ended, 10 filled'],
      'working, 7 filled': ['working, 7 filled', 'working, 10 filled', 'ended, 10 filled'],
      'working, 10 filled': ['working, 10 filled', 'ended, 10 filled']
    }
    const ways = {
      'told by the stream': (raw: any, over: Record<string, unknown>) => change(raw, over),
      'seen only by the last look': (raw: any, over: Record<string, unknown>) => change(raw, over, false),
      'told by an older report': (raw: any, over: Record<string, unknown>) => f.engine.onOrders('A1', [mapOrder({ ...raw, ...over, 'updated-at': raw['updated-at'] - 1 })])
    }
    for (const [way, becomes] of Object.entries(ways))
      for (const [was, before] of Object.entries(states))
        for (const [is, after] of Object.entries(states))
          it(`${was} → ${is}, ${way}`, async () => {
            f = fixture()
            const { of } = targets['a bracket']()
            const [entry, ...exits] = f.broker.held.get('A1')!
            change(entry, before)
            const review = await prepare(of())
            expect(read(review.summary).orders.map((o) => o.id)).toEqual((was.startsWith('working') && !was.includes('10') ? [entry, ...exits] : exits).map((o) => String(o.id)))
            becomes(entry, after)
            // nothing is said of the orders, so that the fresh review finds them as this one's last look did
            f.broker.script = (op) => ({ kind: 'acknowledged', complexOrderId: (op as { complexOrderId: string }).complexOrderId, orders: [] })
            const { outcome, error } = await send(review)
            const { summary } = await prepare(of(), device('fresh'))
            const may = sameOrLess(review.summary, summary)
            expect({ sent: cancels(), refused: outcome === 'refused' }, summary.join('\n')).toEqual({ sent: may ? 1 : 0, refused: !may })
            if (!may) expect(error).toMatch(/^Changed since the review: .*Nothing was sent; review it again\.$/)
            const filled = (s: string) => Number(/\d+/.exec(s)![0])
            const onwards = filled(is) >= filled(was) && (was.startsWith('working') || is.startsWith('ended'))
            if (onwards && way !== 'told by an older report') expect(may).toBe((sends[was] ?? [was]).includes(is))
            // more filled than the review said, of an entry it did not list, or none at all
            if (filled(is) > filled(was) && (was.startsWith('ended') || !filled(was))) expect(may).toBe(false)
          })
  })

  for (const streamed of [true, false])
    it(`a bracket: an order that joined it, ${streamed ? 'told by the stream after the last look' : 'seen only by the last look'}`, async () => {
      f = fixture()
      const { moved, of } = targets['a bracket']()
      const review = await prepare(of())
      change(moved, { status: 'Cancelled' })
      const join = () => f.broker.hold('A1', { ...stop, 'stop-trigger': '0.6' })
      const look = f.broker.getComplexOrder.bind(f.broker)
      if (streamed) {
        // the group as it was reviewed, and only then the new order
        change(moved, { status: 'Contingent' })
        moved.status = 'Contingent'
        f.broker.store('A1').orders.set(String(moved.id), mapOrder(moved))
        f.broker.getComplexOrder = async (acct, id) => {
          const before = await look(acct, id)
          join()
          return before
        }
      } else f.broker.held.get('A1')!.push(rawOrder({ ...stop, 'stop-trigger': '0.6' }))
      const out = await send(review)
      expect(out.outcome).toBe('refused')
      expect(out.error).toMatch(/changed since the review.*#\d+ .*Nothing was sent; review it again/i)
      expect(cancels()).toBe(0)
    })

  for (const [name, target] of Object.entries(targets)) {
    it(`${name}: is not sent when the last look fails`, async () => {
      f = fixture()
      const { moved, of } = target()
      const review = await prepare(of(moved))
      const down = async (): Promise<never> => Promise.reject(new Error('HTTP 503'))
      Object.assign(f.broker, { getOrder: down, getComplexOrder: down })
      expect(await send(review)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/HTTP 503\. Nothing was sent; review it again/) })
      expect(cancels()).toBe(0)
    })

    it(`${name}: a lost answer stays unknown, and only the choice the server then offers sends another`, async () => {
      f = fixture()
      f.engine.reconciler.stop()
      const { moved, of } = target()
      f.broker.script = () => ({ kind: 'unknown', reason: 'HTTP 503' })
      const first = await send(await prepare(of(moved)))
      expect(first.outcome).toBe('unknown')
      reaches()
      // the same review again, and a new one of the same target: neither is sent
      expect((await send(first)).outcome).toBe('unknown')
      expect(await prepare(of(moved))).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/already being cancelled/) })
      expect(cancels()).toBe(1)
      expect((await f.engine.recheck(first.id)).cancelAgain).toContainEqual(expect.objectContaining({ orders: expect.arrayContaining([String(moved.id)]) }))
      const again = () => f.engine.prepareCancelAgain(device('phone'), { accountNumber: 'A1', intentId: first.id, clientRequestId: crypto.randomUUID() })
      // it is a review like any other: what it listed must hold too
      const stale = await again()
      expect(stale.summary[0]).toMatch(/unknown outcome/)
      change(moved, { status: 'Live', 'time-in-force': 'Ext' })
      expect(await send(stale)).toMatchObject({ outcome: 'refused' })
      expect(cancels()).toBe(1)
      await f.engine.recheck(first.id)
      expect((await send(await again())).outcome).toBe('accepted')
      expect(cancels()).toBe(2)
    })
  }
})

// tastytrade's status can lag behind the fills it reports.
describe('an order that filled completely is done, whatever status it still has', () => {
  const leg = (remaining: number, action = 'Buy to Open') => ({ 'instrument-type': 'Equity', symbol: 'AAPL', quantity: '10', 'remaining-quantity': String(remaining), action, fills: [] })
  const behind = ['Received', 'Routed', 'In Flight', 'Live', 'Contingent', 'Cancel Requested', 'Replace Requested']
  for (const status of behind) {
    it(`one order called ${status}: no cancel of it can be reviewed or sent`, async () => {
      f = fixture()
      const o = f.broker.hold('A1', { status, legs: [leg(0)] })
      const asked = (clientRequestId: string) => ({ accountNumber: 'A1', orderId: String(o.id), clientRequestId })
      await expect(f.engine.prepareCancel(device('phone'), asked('review'))).rejects.toThrow(`Order ${o.id} is already Filled`)
      await expect(f.engine.cancel(device('desk'), asked('at once'))).rejects.toThrow(`Order ${o.id} is already Filled`)
      expect(cancels()).toBe(0)
    })

    it(`a bracket whose entry is called ${status}: only what still works is listed and counted`, async () => {
      f = fixture()
      const entry = f.broker.hold('A1', { status, 'complex-order-id': 88, 'complex-order-tag': 'OTOCO::trigger-order', legs: [leg(0)] })
      const exits = [0, 1].map(() => f.broker.hold('A1', { 'complex-order-id': 88, 'complex-order-tag': 'OTOCO::order', legs: [leg(10, 'Sell to Close')] }))
      for (const review of [
        await f.engine.prepareCancel(device('phone'), { accountNumber: 'A1', complexOrderId: '88', clientRequestId: 'review' }),
        await f.engine.cancel(device('desk'), { accountNumber: 'A1', complexOrderId: '88', clientRequestId: 'at once' })
      ]) {
        expect(review.summary[0]).toBe('Cancel complex order 88: 2 open orders')
        expect(review.summary.filter((l) => l.startsWith('#')).map((l) => l.slice(1).split(' ')[0])).toEqual(exits.map((o) => String(o.id)))
        expect(review.broker!.orders.map((o) => o.id)).not.toContain(String(entry.id))
      }
      expect(cancels()).toBe(1)
    })

    for (const shown of [true, false])
      for (const streamed of [true, false])
        it(`it fills while its ${shown ? 'reviewed' : 'one-call'} cancel is on its way, still called ${status}, ${streamed ? 'told by the stream' : 'seen only by the last look'}`, async () => {
          f = fixture()
          const both = [0, 1].map(() => f.broker.hold('A1', { 'complex-order-id': 88, 'complex-order-tag': 'OCO::order', legs: [leg(10, 'Sell to Close')] }))
          const fills = (o: any) => {
            Object.assign(o, { status, legs: [leg(0, 'Sell to Close')], 'updated-at': o['updated-at'] + 5 })
            if (streamed) f.broker.store('A1').observeOrder(mapOrder(o))
          }
          const target = { accountNumber: 'A1', complexOrderId: '88', clientRequestId: 'one' }
          if (shown) {
            const review = await f.engine.prepareCancel(device('phone'), target)
            for (const o of both) fills(o)
            expect(await f.engine.submit(device('phone'), { intentId: review.id, accountNumber: 'A1' })).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/Filled.*nothing was sent/i) })
          } else {
            // between the one call's own review and its last look
            const look = f.broker.getComplexOrder.bind(f.broker)
            let looks = 0
            f.broker.getComplexOrder = async (a, id) => {
              if (++looks === 2) for (const o of both) fills(o)
              return look(a, id)
            }
            expect(await f.engine.cancel(device('desk'), target)).toMatchObject({ outcome: 'refused', error: expect.stringMatching(/Filled.*nothing was sent/i) })
          }
          expect(cancels()).toBe(0)
        })
  }
})

describe('a cancel the broker is still working on', () => {
  const later = async (o: { id: number }, id: string) => {
    const now = Date.now
    Date.now = () => now() + 121_000
    try {
      return await f.engine.cancel(device('owner'), cancelOf(o, id))
    } finally {
      Date.now = now
    }
  }

  it('holds back another one past the review time while it is Cancel Requested', async () => {
    f = fixture()
    const o = f.broker.hold('A1')
    expect((await f.engine.cancel(device('owner'), cancelOf(o, 'one'))).broker?.cancelResult).toBe('requested')
    expect((await later(o, 'two')).outcome).toBe('refused')
    expect(cancels()).toBe(1)
  })

  it('is unknown again once the order is back to working, and a recheck allows another', async () => {
    f = fixture()
    f.engine.reconciler.stop()
    const o = f.broker.hold('A1')
    const first = await f.engine.cancel(device('owner'), cancelOf(o, 'one'))
    Object.assign(o, { status: 'Live', 'updated-at': Date.now() + 1000 })
    expect((await f.engine.recheck(first.id)).outcome).toBe('unknown')
    expect((await later(o, 'two')).outcome).toBe('refused')
    expect((await f.engine.recheck(first.id)).cancelAgain).toBeDefined()
    const review = await f.engine.prepareCancelAgain(device('owner'), { accountNumber: 'A1', intentId: first.id, clientRequestId: 'three' })
    expect((await f.engine.submit(device('owner'), { intentId: review.id, accountNumber: 'A1' })).dispatch).toBe('acknowledged')
    expect(cancels()).toBe(2)
  })
})

describe('a cancel that ended with a fill', () => {
  it('stays in the unresolved list of the device that sent it, behind any number of newer reviews, until that device has seen it', async () => {
    f = fixture()
    const o = f.broker.hold('A1')
    const p = f.broker.hold('A1')
    const q = f.broker.hold('A1')
    const c = await f.engine.cancel(device('owner'), cancelOf(o, 'one'))
    const clean = await f.engine.cancel(device('owner'), cancelOf(p, 'two'))
    const list = (id: string) => f.engine.list({ unresolved: true, device: id }).map((i) => i.id)
    f.engine.onOrder('A1', mapOrder({ ...p, status: 'Cancelled', 'updated-at': Date.now() + 50 }))
    expect(f.engine.view(clean.id)?.broker?.cancelResult).toBe('cancelled')
    // acknowledged before the fill is known: that hides nothing
    f.engine.acknowledge(c.id, 'owner')
    const { updatedAt } = f.engine.view(c.id)!
    await until(() => Date.now() > updatedAt)
    f.engine.onOrder('A1', mapOrder({ ...o, status: 'Filled', 'updated-at': Date.now() + 50 }))
    expect(f.engine.view(c.id)?.broker?.cancelResult).toBe('filled')
    for (let n = 0; n < 101; n++) await f.engine.prepareCancel(device('owner'), cancelOf(q, `r${n}`))
    expect(f.engine.list({ limit: 100 }).some((i) => i.id === c.id)).toBe(false)
    expect(list('owner')).toEqual([c.id])
    // another device neither gets it nor clears it
    expect(list('phone')).toEqual([])
    f.engine.acknowledge(c.id, 'phone')
    expect(list('owner')).toEqual([c.id])
    f.engine.acknowledge(c.id, 'owner', f.engine.view(c.id)!.broker!.updatedAt)
    expect(list('owner')).toEqual([])
  })

  /** The unknown cancel of one order, or of a group of two, whose DELETE was lost. */
  const lostCancel = async (group: boolean) => {
    f = fixture()
    f.engine.reconciler.stop()
    const held = group ? [f.broker.hold('A1', { 'complex-order-id': 88 }), f.broker.hold('A1', { 'complex-order-id': 88 })] : [f.broker.hold('A1')]
    f.broker.script = () => ({ kind: 'unknown', reason: 'offline' })
    const shown = await f.engine.cancel(device('owner'), { accountNumber: 'A1', ...(group ? { complexOrderId: '88' } : { orderId: String(held[0].id) }), clientRequestId: 'one' })
    f.broker.script = null
    expect(shown.outcome).toBe('unknown')
    return { held, shown }
  }
  // the rule each client applies to the acknowledgement it reads (the list keeps a cancel whose answer is unknown either way)
  const unseen = () =>
    f.engine
      .list({ unresolved: true, device: 'owner' })
      .filter((i) => i.broker?.cancelResult && !((i.acknowledgements?.find((a) => a.by === 'owner')?.seen ?? 0) >= i.broker.updatedAt!))
      .map((i) => i.id)
  const fill = (raw: any) => f.engine.onOrder('A1', mapOrder(Object.assign(raw, { status: 'Filled', 'updated-at': Date.now() + 1000 })))
  const version = (id: string) => f.engine.view(id)!.broker?.updatedAt ?? 0

  for (const group of [false, true])
    it(`an acknowledgement covers only the version it was shown, so a fill that beat it stays unseen (${group ? 'a group' : 'one order'})`, async () => {
      const { held, shown } = await lostCancel(group)
      const seen = version(shown.id)
      for (const o of held) fill(o)
      expect(f.engine.view(shown.id)).toMatchObject({ outcome: 'settled', broker: { cancelResult: 'filled' } })
      // the click on the warning arrives after the fill, from a client that names what it showed and from one that does not
      expect(f.engine.acknowledge(shown.id, 'owner', seen).acknowledgements).toMatchObject([{ by: 'owner', seen }])
      expect(unseen()).toEqual([shown.id])
      f.engine.acknowledge(shown.id, 'owner')
      expect(unseen()).toEqual([shown.id])
      // the result itself, once shown, is dismissed for good: also by a click that names more, or a late older one
      f.engine.acknowledge(shown.id, 'owner', Number.MAX_SAFE_INTEGER)
      expect(unseen()).toEqual([])
      expect(f.engine.view(shown.id)!.acknowledgements![0].seen).toBe(version(shown.id))
      f.engine.acknowledge(shown.id, 'owner', seen)
      expect(unseen()).toEqual([])
    })

  // Hidden while the cancel was on its way or its answer was lost; the answer then brings no new version of the order.
  for (const seen of ['reviewed', 'pending', 'unknown', 'rejected'] as const)
    it(`"${seen}" seen, then rejected: ${seen === 'rejected' ? 'hidden' : 'listed until that is seen too'}`, async () => {
      f = fixture()
      f.engine.reconciler.stop()
      const review = await f.engine.prepareCancel(device('owner'), cancelOf(f.broker.hold('A1'), 'one'))
      f.broker.script = () => {
        f.broker.getOrder = async () => Promise.reject(new Error('HTTP 503'))
        f.engine.acknowledge(review.id, 'owner', 0, seen)
        return { kind: 'rejected', status: 422, errors: [], message: 'Order is not cancellable' }
      }
      const c = await f.engine.submit(device('owner'), { intentId: review.id, accountNumber: 'A1' })
      expect(c.outcome).toBe('rejected')
      const list = () => f.engine.list({ unresolved: true, device: 'owner' }).map((i) => i.id)
      expect(list()).toEqual(seen === 'rejected' ? [] : [c.id])
      expect(!!acknowledgement(f.engine.view(c.id)!, 'owner')).toBe(seen === 'rejected')
      f.engine.acknowledge(c.id, 'owner', shownVersion(f.engine.view(c.id)!), 'rejected')
      expect(list()).toEqual([])
      expect(!!acknowledgement(f.engine.view(c.id)!, 'owner')).toBe(true)
    })

  for (const outcome of ['refused', 'expired'] as const)
    it(`a lost cancel hidden as unknown, which then turns out ${outcome}: its device has not seen that`, async () => {
      f = fixture()
      f.engine.reconciler.stop()
      const o = f.broker.hold('A1')
      const review = await f.engine.prepareCancel(device('owner'), cancelOf(o, 'one'))
      // the submit never arrived: the server has only the review, and the owner hid "unknown"
      expect(f.engine.acknowledge(review.id, 'owner', 0, 'unknown')).toMatchObject({ outcome: 'reviewed', acknowledgements: [{ by: 'owner', seen: 0, outcome: 'unknown' }] })
      if (outcome === 'expired') f.store.db.query('UPDATE intents SET expires_at = 1 WHERE id = ?').run(review.id)
      else {
        f.engine.onOrder('A1', mapOrder(Object.assign(o, { price: '1.05', 'updated-at': Number(o['updated-at']) + 5 })))
        await f.engine.submit(device('owner'), { intentId: review.id, accountNumber: 'A1' })
      }
      const now = f.engine.get(null, review.id)
      expect(now.outcome).toBe(outcome)
      expect(acknowledgement(now, 'owner')).toBeUndefined()
      expect(acknowledgement(f.engine.acknowledge(review.id, 'owner', shownVersion(now), outcome), 'owner')).toBeDefined()
      expect(cancels()).toBe(0)
    })

  it('two changes in the same millisecond are two versions', async () => {
    const { held, shown } = await lostCancel(false)
    const now = Date.now
    const at = now() + 5
    Date.now = () => at
    try {
      f.engine.onOrder('A1', mapOrder({ ...held[0], status: 'Cancel Requested', 'updated-at': at + 1 }))
      f.engine.acknowledge(shown.id, 'owner', version(shown.id))
      f.engine.onOrder('A1', mapOrder({ ...held[0], status: 'Filled', 'updated-at': at + 2 }))
    } finally {
      Date.now = now
    }
    expect(unseen()).toEqual([shown.id])
  })
})

describe('a cancel the broker rejects still says what became of its order', () => {
  const rejected = { kind: 'rejected' as const, status: 422, errors: [], message: 'Order is not cancellable' }
  const refused = { outcome: 'rejected', error: 'Order is not cancellable' }
  const list = () => f.engine.list({ unresolved: true, device: 'owner' }).map((i) => i.id)
  const move = (raw: any, status: string) => mapOrder(Object.assign(raw, { status, 'updated-at': Number(raw['updated-at']) + 5 }))

  it('a fill just before it, told by the stream or only by a look at the order', async () => {
    f = fixture()
    f.engine.reconciler.stop()
    for (const streamed of [true, false]) {
      const o = f.broker.hold('A1')
      f.broker.script = () => {
        const filled = move(o, 'Filled')
        if (streamed) f.broker.store('A1').observeOrder(filled)
        return rejected
      }
      const c = await f.engine.cancel(device('owner'), cancelOf(o, `c${streamed}`))
      expect(c).toMatchObject(refused)
      await until(() => f.engine.view(c.id)?.broker?.cancelResult === 'filled', 1000, 'the fill')
      expect(f.engine.view(c.id)).toMatchObject(refused)
      expect(list()).toContain(c.id)
    }
  })

  it('when that look fails, a recheck finds it, and so does the server by itself after a restart', async () => {
    f = fixture()
    f.engine.reconciler.stop()
    f.broker.getOrder = async (_acct, id) => {
      // every look works until its cancel went out
      if (f.broker.transmits.some((t) => t.kind === 'cancel' && t.orderId === id)) throw new Error('HTTP 503')
      return mapOrder([o, p].find((x) => String(x.id) === id))
    }
    const [o, p] = [f.broker.hold('A1'), f.broker.hold('A1')]
    const reviews = [await f.engine.prepareCancel(device('owner'), cancelOf(o, 'one')), await f.engine.prepareCancel(device('owner'), cancelOf(p, 'two'))]
    f.broker.script = () => rejected
    for (const r of reviews) expect(await f.engine.submit(device('owner'), { intentId: r.id, accountNumber: 'A1' })).toMatchObject(refused)
    const [c, d] = reviews.map((r) => r.id)
    move(o, 'Filled')
    expect(await f.engine.recheck(c)).toMatchObject({ ...refused, broker: { cancelResult: 'filled' } })
    f.engine.stop()
    move(p, 'Filled')
    const e = f.restart()
    await until(() => e.view(d)?.broker?.cancelResult === 'filled', 3000, 'the fill after the restart')
    expect(e.view(d)).toMatchObject(refused)
  })

  it('a group is followed until every order in it is done', async () => {
    f = fixture()
    f.engine.reconciler.stop()
    const [a, b] = [f.broker.hold('A1', { 'complex-order-id': 88 }), f.broker.hold('A1', { 'complex-order-id': 88 })]
    f.broker.script = () => (move(a, 'Filled'), rejected)
    const c = await f.engine.cancel(device('owner'), { accountNumber: 'A1', complexOrderId: '88', clientRequestId: 'one' })
    await until(() => f.engine.view(c.id)?.broker?.orders.some((o) => o.status === 'Filled'), 1000, 'the fill')
    expect(f.engine.view(c.id)!.broker!.cancelResult).toBeUndefined() // one is still working: no result yet
    f.engine.onOrder('A1', move(b, 'Cancelled'))
    expect(f.engine.view(c.id)).toMatchObject({ ...refused, broker: { cancelResult: 'mixed' } })
    expect(list()).toEqual([c.id])
  })

  it('an order it left working: listed until its device saw that, and can be cancelled as usual', async () => {
    f = fixture()
    f.engine.reconciler.stop()
    const o = f.broker.hold('A1')
    f.broker.script = () => rejected
    const c = await f.engine.cancel(device('owner'), cancelOf(o, 'one'))
    f.broker.script = null
    await f.engine.recheck(c.id)
    expect(f.engine.view(c.id)).toMatchObject({ ...refused, broker: { status: 'Live' } })
    // the owner may take it for cancelled: listed however many newer ones there are, until seen
    expect(list()).toEqual([c.id])
    f.engine.acknowledge(c.id, 'owner', f.engine.view(c.id)!.broker!.updatedAt)
    expect(list()).toEqual([])
    expect((await f.engine.cancel(device('owner'), cancelOf(o, 'two'))).outcome).toBe('accepted')
  })
})

describe('on the simulator, over two live connections', () => {
  let h: Harness
  afterEach(async () => h?.close())

  for (const target of ['stop', 'bracket'] as const)
    it(`a ${target} reviewed before its entry's price change, which part of it filled under: nothing is sent, and the next review says so`, async () => {
      h = await startServer()
      await waitFor(() => h.server.session.status.api === 'connected', 10_000, 'simulator brokerage')
      const { client } = await pairClient(h, ['read', 'preview', 'trade', 'modify'])
      const sim = h.server.session.sim!
      sim.matching = false
      const accountNumber = '5WT00002'
      await waitFor(() => !h.server.session.brokerage!.accountUnavailable(accountNumber), 10_000, 'the account')
      const send = (i: { id: string }) => client.submitIntent({ accountNumber, intentId: i.id })
      const limit = { orderType: 'Limit', timeInForce: 'Day', priceEffect: 'Debit' } as const
      const entry: OrderRequest = { ...limit, price: 200, legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 10, action: 'Buy to Open' }] }
      const placed = await send(await client.preview({ accountNumber, bracket: { entry, takeProfit: 320, stopLoss: 150, exitTif: 'GTC' } }))
      const stop = sim.allOrders().find((o) => o['account-number'] === accountNumber && String(o['order-type']).startsWith('Stop'))!
      const review = () => client.prepareCancel({ accountNumber, ...(target === 'stop' ? { orderId: String(stop.id) } : { complexOrderId: String(stop['complex-order-id']) }), clientRequestId: crypto.randomUUID() })
      const before = await review()
      const change = await client.preview({ accountNumber, orderId: placed.broker!.orderId!, changes: { ...limit, price: 201 } })
      sim.faults.push({ on: 'replace', kind: 'fill-first' })
      expect((await send(change)).outcome).toBe('accepted')
      expect((await send(before)).outcome).toBe('refused')
      expect(sim.mutations.filter((m) => m.method === 'DELETE')).toHaveLength(0)
      expect((await review()).summary.join()).toContain(`The entry #${placed.broker!.orderId} filled 5 of 10`)
    }, 20_000)

  it('a bracket whose stop another device has cancelled since the review: nothing is sent, and it says what changed', async () => {
    h = await startServer()
    await waitFor(() => h.server.session.status.api === 'connected', 10_000, 'simulator brokerage')
    const all = ['read', 'preview', 'trade', 'modify'] as const
    const { client } = await pairClient(h, [...all])
    const phone = (await pairClient(h, [...all])).client
    const sim = h.server.session.sim!
    sim.matching = false
    const accountNumber = '5WT00001'
    await waitFor(() => !h.server.session.brokerage!.accountUnavailable(accountNumber), 10_000, 'the account')
    const entry: OrderRequest = { orderType: 'Limit', timeInForce: 'Day', price: 200, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'MSFT', quantity: 1, action: 'Buy to Open' }] }
    const placed = await client.submitIntent({ accountNumber, intentId: (await client.preview({ accountNumber, bracket: { entry, takeProfit: 320, stopLoss: 150, exitTif: 'GTC' } })).id })
    const stop = sim.allOrders().find((o) => o['account-number'] === accountNumber && String(o['order-type']).startsWith('Stop') && o['complex-order-id'])!
    const review = () => client.prepareCancel({ accountNumber, complexOrderId: String(stop['complex-order-id']), clientRequestId: crypto.randomUUID() })
    const before = await review()
    expect((await cancelOrder(phone, { accountNumber, orderId: String(stop.id), clientRequestId: crypto.randomUUID() })).outcome).toBe('accepted')
    await waitFor(() => stop.status === 'Cancelled', 5000, 'the stop to end')
    const deletes = () => sim.mutations.filter((m) => m.method === 'DELETE').length
    expect(await client.submitIntent({ accountNumber, intentId: before.id })).toMatchObject({ outcome: 'refused', error: expect.stringMatching(new RegExp(`Changed since the review: #${stop.id} is Cancelled.*Nothing was sent`)) })
    expect(deletes()).toBe(1)
    const again = await review()
    expect(again.summary.join()).toContain(`#${placed.broker!.orderId}`)
    expect(again.summary.join()).not.toContain(`#${stop.id}`)
    expect((await client.submitIntent({ accountNumber, intentId: again.id })).outcome).toBe('accepted')
    expect(deletes()).toBe(2)
  }, 20_000)

  it('both devices cancel at once: one DELETE, one accepted, one clear answer', async () => {
    h = await startServer()
    await waitFor(() => h.server.session.status.api === 'connected', 10_000, 'simulator brokerage')
    const all = ['read', 'preview', 'trade', 'modify'] as const
    const a = await pairClient(h, [...all])
    const b = await pairClient(h, [...all])
    const accountNumber = '5WT00001'
    const order: OrderRequest = { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] }
    const review = await a.client.call('orders.preview', { accountNumber, operation: 'place', order, clientRequestId: crypto.randomUUID() })
    const placed = await a.client.submitIntent({ intentId: review.id, accountNumber })
    const orderId = placed.broker!.orderId!
    const cancels = await Promise.all([a, b].map((c) => c.client.prepareCancel({ accountNumber, orderId, clientRequestId: crypto.randomUUID() })))
    const out = await Promise.all([a, b].map((c, n) => c.client.submitIntent({ intentId: cancels[n].id, accountNumber })))
    expect(h.server.session.sim!.mutations.filter((m) => m.method === 'DELETE')).toHaveLength(1)
    expect(out.map((i) => i.outcome).sort()).toEqual(['accepted', 'refused'])
    expect(out.find((i) => i.outcome === 'refused')!.error).toMatch(/already being cancelled.*This request was not sent/)
  }, 20_000)

  it('a cancel lost on the way: after a recheck a device with modify gets the order cancelled, one without cannot', async () => {
    h = await startServer()
    await waitFor(() => h.server.session.status.api === 'connected', 10_000, 'simulator brokerage')
    const { client } = await pairClient(h, ['read', 'preview', 'trade', 'modify'])
    const weak = await pairClient(h, ['read', 'preview', 'trade'])
    const accountNumber = '5WT00001'
    const order: OrderRequest = { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] }
    const placed = await client.submitIntent({ intentId: (await client.call('orders.preview', { accountNumber, operation: 'place', order })).id, accountNumber })
    const orderId = placed.broker!.orderId!
    const sim = h.server.session.sim!
    sim.faults.push({ on: 'cancel', kind: 'fail-before' })
    const first = await cancelOrder(client, { accountNumber, orderId, clientRequestId: 'one' })
    expect(first.outcome).toBe('unknown')
    expect((await client.call('intents.recheck', { intentId: first.id })).cancelAgain).toBeDefined()
    await expect(weak.client.call('orders.cancelAgain', { accountNumber, intentId: first.id, clientRequestId: 'x' })).rejects.toThrow(/"modify" permission/)
    const review = await client.call('orders.cancelAgain', { accountNumber, intentId: first.id, clientRequestId: 'two' })
    expect((await client.submitIntent({ intentId: review.id, accountNumber })).outcome).toBe('accepted')
    for (const intentId of [first.id, review.id])
      await waitFor(async () => (await client.call('intents.get', { intentId })).broker?.cancelResult === 'cancelled', 8000, 'the cancel to settle')
    expect((await client.call('intents.get', { intentId: first.id })).outcome).toBe('accepted')
    expect(sim.mutations.filter((m) => m.method === 'DELETE')).toHaveLength(2)
  }, 20_000)

  it('a device finds its own request by its request id, however many came after; nobody else does', async () => {
    h = await startServer()
    await waitFor(() => h.server.session.status.api === 'connected', 10_000, 'simulator brokerage')
    const a = await pairClient(h, ['read', 'preview', 'trade', 'modify'])
    const b = await pairClient(h, ['read', 'preview', 'trade', 'modify', 'admin'])
    const blind = await pairClient(h, ['preview'])
    const accountNumber = '5WT00001'
    const order: OrderRequest = { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] }
    const mine = await a.client.call('orders.preview', { accountNumber, operation: 'place', order, clientRequestId: 'lost' })
    expect(mine.clientRequestId).toBe('lost')
    for (let n = 0; n < 101; n++) await b.client.call('orders.preview', { accountNumber, operation: 'place', order, clientRequestId: `b${n}` })
    const find = (who: typeof a, acct = accountNumber, clientRequestId = 'lost') => who.client.call('intents.get', { accountNumber: acct, clientRequestId })
    expect((await find(a)).id).toBe(mine.id)
    for (const no of [() => find(b), () => find(a, '5WT00002'), () => find(a, accountNumber, 'other')]) await expect(no()).rejects.toMatchObject({ code: 'not_found' })
    await expect(find(blind)).rejects.toThrow(/"read" permission/)
    // sent before the server was switched to another environment: there still is a record
    h.store.db.query("UPDATE intents SET env = 'sandbox' WHERE id = ?").run(mine.id)
    expect(await find(a)).toMatchObject({ id: mine.id, env: 'sandbox' })
  }, 20_000)

  it('modify is all it takes: a device without preview reviews and sends another cancel, but no order', async () => {
    h = await startServer()
    await waitFor(() => h.server.session.status.api === 'connected', 10_000, 'simulator brokerage')
    const trader = (await pairClient(h, ['read', 'preview', 'trade'])).client
    const closer = (await pairClient(h, ['read', 'modify'])).client
    const accountNumber = '5WT00001'
    const order: OrderRequest = { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] }
    const reviewOrder = () => trader.call('orders.preview', { accountNumber, operation: 'place', order })
    const placed = await trader.submitIntent({ intentId: (await reviewOrder()).id, accountNumber })
    const sim = h.server.session.sim!
    const deletes = () => sim.mutations.filter((m) => m.method === 'DELETE').length
    sim.faults.push({ on: 'cancel', kind: 'fail-before' })
    const first = await cancelOrder(closer, { accountNumber, orderId: placed.broker!.orderId!, clientRequestId: 'one' })
    expect((await closer.call('intents.recheck', { intentId: first.id })).cancelAgain).toBeDefined()
    const review = await closer.call('orders.cancelAgain', { accountNumber, intentId: first.id, clientRequestId: 'two' })
    // the trader lacks modify, and the review is not theirs
    await expect(trader.submitIntent({ intentId: review.id, accountNumber })).rejects.toThrow()
    expect(deletes()).toBe(1)
    expect((await closer.submitIntent({ intentId: review.id, accountNumber })).outcome).toBe('accepted')
    expect(deletes()).toBe(2)
    // everything but a cancel still needs preview
    await expect(closer.submitIntent({ intentId: (await reviewOrder()).id, accountNumber })).rejects.toThrow(/"preview" permission/)
  }, 20_000)

  it('another cancel rejected because the order just filled: the device that sent it is told of the fill, until it has seen it', async () => {
    h = await startServer()
    await waitFor(() => h.server.session.status.api === 'connected', 10_000, 'simulator brokerage')
    const { client } = await pairClient(h, ['read', 'preview', 'trade', 'modify'])
    const phone = (await pairClient(h, ['read', 'modify'])).client
    const accountNumber = '5WT00001'
    const order: OrderRequest = { orderType: 'Limit', timeInForce: 'Day', price: 1, priceEffect: 'Debit', legs: [{ instrumentType: 'Equity', symbol: 'AAPL', quantity: 1, action: 'Buy to Open' }] }
    const placed = await client.submitIntent({ intentId: (await client.call('orders.preview', { accountNumber, operation: 'place', order })).id, accountNumber })
    h.server.session.sim!.faults.push({ on: 'cancel', kind: 'fail-before' }, { on: 'cancel', kind: 'fill-first' })
    const first = await cancelOrder(phone, { accountNumber, orderId: placed.broker!.orderId!, clientRequestId: 'one' })
    await client.call('intents.recheck', { intentId: first.id })
    const review = await client.call('orders.cancelAgain', { accountNumber, intentId: first.id, clientRequestId: 'two' })
    expect(await client.submitIntent({ intentId: review.id, accountNumber })).toMatchObject({ outcome: 'rejected', error: 'Order is not cancellable' })
    const listed = async () => (await client.call('intents.list', { unresolved: true })).find((i) => i.id === review.id)
    await waitFor(async () => (await listed())?.broker?.cancelResult === 'filled', 8000, 'the fill')
    expect(await listed()).toMatchObject({ outcome: 'rejected', error: 'Order is not cancellable' })
    await expect(client.call('intents.acknowledge', { intentId: review.id, seen: 'now' as never })).rejects.toThrow(/seen must be a number/)
    await expect(client.call('intents.acknowledge', { intentId: review.id, outcome: 'gone' as never })).rejects.toThrow(/outcome must be one of reviewed, /)
    await client.call('intents.acknowledge', { intentId: review.id })
    expect(await listed()).toBeDefined()
    await client.call('intents.acknowledge', { intentId: review.id, seen: (await listed())!.broker!.updatedAt, outcome: 'unknown' })
    expect(await listed()).toBeDefined()
    await client.call('intents.acknowledge', { intentId: review.id, seen: (await listed())!.broker!.updatedAt, outcome: 'rejected' })
    expect(await listed()).toBeUndefined()
  }, 20_000)
})

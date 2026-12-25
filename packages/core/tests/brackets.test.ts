import { describe, expect, it } from 'vitest'
import { bracketExits, exitResult, sameNotice, type BracketFacts } from '../src/brackets'
import { isDone, namedLeg } from '../src/orderStatus'
import { keepTakenOn } from '../src/replaced'
import type { IntentBrokerOrder, LegAction, Order, OrderIntent, OrderRequest } from '../src/types'

// A bracket of 10 MSFT: entry 1, take profit 2, stop loss 3. What takes the place of one is numbered from 4.
interface Is {
  id: string
  type: 'Limit' | 'Stop' | 'Stop Limit'
  status: string
  filled?: number
  reason?: string
  entry?: boolean
  /** took the place of */
  from?: string
}
const entry = (status: string, extra: Partial<Is> = {}): Is => ({ id: '1', type: 'Limit', status, entry: true, ...extra })
const tp = (status: string, extra: Partial<Is> = {}): Is => ({ id: '2', type: 'Limit', status, ...extra })
const sl = (status: string, extra: Partial<Is> = {}): Is => ({ id: '3', type: 'Stop', status, ...extra })
const rejected = { reason: 'Exchange closed.' }

const row = (o: Is): IntentBrokerOrder => ({ id: o.id, status: o.status, role: o.id === '1' ? 'trigger' : 'exit', quantity: 10, filledQuantity: o.filled ?? (o.status === 'Filled' ? 10 : undefined), rejectReason: o.reason, updatedAt: 5 })
const leg = (o: Pick<Is, 'entry'>) => ({ symbol: 'MSFT', 'instrument-type': 'Equity', quantity: 10, action: o.entry ? 'Buy to Open' : 'Sell to Close' })
const inAccount = (o: Is, extra: object = {}) =>
  ({ id: o.id, accountNumber: '5WT00001', status: o.status, orderType: o.type, complexOrderId: '50', replacesOrderId: o.from, rejectReason: o.reason, updatedAt: 5, legs: [{ ...leg(o), filled: o.filled }], ...extra }) as unknown as Order
const bracket = (rows: IntentBrokerOrder[], orders: object[] = [{ 'order-type': 'Limit', legs: [leg({})] }, { 'order-type': 'Stop', legs: [leg({})] }]) =>
  ({ id: 'b', operation: 'bracket', outcome: 'accepted', accountNumber: '5WT00001', env: 'mock', createdAt: 1, updatedAt: 5, request: { 'trigger-order': { legs: [leg({ entry: true })] }, orders }, broker: { orderId: '1', complexOrderId: '50', orders: rows } }) as unknown as OrderIntent
const action = (operation: string, extra: object) => ({ id: 'x', operation, outcome: 'accepted', accountNumber: '5WT00001', env: 'mock', createdAt: 2, ...extra }) as unknown as OrderIntent
/** a cancel from Tasty Desk that was for exactly `targets`; what the server found beside them since is not */
const cancel = (targets: string[], outcome = 'accepted', members: string[] = []) => action('cancel', { targetComplexOrderId: '50', outcome, broker: { orders: [...targets.map((id) => ({ id, role: 'target' })), ...members.map((id) => ({ id, role: 'member' }))] } })
const change = (from: string, to: string | undefined, outcome = 'accepted') => action('replace', { targetOrderId: from, outcome, broker: to && { orderId: to, orders: [] } })

const LATER = 1e9
/** as it is once nothing more is about to be heard */
const look = (all: Is[], intents: OrderIntent[] = [], orders = all.map((o) => inAccount(o)), before?: BracketFacts) => {
  const i = bracket(all.map(row))
  return bracketExits(i, { orders, intents }, bracketExits(i, { orders, intents }, before, 0).facts, LATER)
}

const TP = 'take profit'
const SL = 'stop loss'
/** `lost`: which exits are said to be gone, and with which ended orders. `later`: where that is different when the app is first opened a day after, as the account then lists only what works. */
const CASES: [string, Is[], OrderIntent[], { lost: string[]; ended?: string; ifFilled?: true }, { lost: string[]; ended?: string }?][] = [
  // nothing to say
  ['both work', [entry('Filled'), tp('Live'), sl('Live')], [], { lost: [] }],
  ['both wait for the entry', [entry('Live'), tp('Contingent'), sl('Contingent')], [], { lost: [] }],
  ['the take profit filled', [entry('Filled'), tp('Filled'), sl('Cancelled')], [], { lost: [] }],
  ['the stop filled', [entry('Filled'), tp('Cancelled'), sl('Filled')], [], { lost: [] }],
  ['the take profit filled and the stop was rejected', [entry('Filled'), tp('Filled'), sl('Rejected')], [], { lost: [] }],
  ['both were cancelled from here', [entry('Filled'), tp('Cancelled'), sl('Cancelled')], [cancel(['2', '3'])], { lost: [] }],
  // a day later the account no longer tells that it was the stop
  ['the stop was cancelled from here', [entry('Filled'), tp('Live'), sl('Cancelled')], [cancel(['3'])], { lost: [] }, { lost: [SL], ended: '#3 Cancelled' }],
  ['the entry never filled', [entry('Cancelled'), tp('Cancelled'), sl('Cancelled')], [], { lost: [] }],
  ['the entry never filled and an exit was rejected', [entry('Rejected'), tp('Cancelled'), sl('Rejected')], [], { lost: [] }],
  ['the entry was changed and never filled', [entry('Cancelled'), entry('Expired', { id: '4', from: '1' }), tp('Cancelled'), sl('Cancelled')], [], { lost: [] }],
  ['the stop was changed and works', [entry('Filled'), tp('Live'), sl('Cancelled'), sl('Live', { id: '5', from: '3' })], [], { lost: [] }],
  ['a change of the stop was rejected and the stop still works', [entry('Filled'), tp('Live'), sl('Live'), sl('Rejected', { id: '5', from: '3' })], [], { lost: [] }],
  ['the stop became a stop limit', [entry('Filled'), tp('Live'), sl('Cancelled'), sl('Live', { id: '5', from: '3', type: 'Stop Limit' })], [], { lost: [] }],
  // the first report
  ['the stop was rejected', [entry('Filled'), tp('Live'), sl('Rejected', rejected)], [], { lost: [SL], ended: '#3 Rejected: Exchange closed' }],
  ['the take profit was rejected', [entry('Filled'), tp('Rejected', rejected), sl('Live')], [], { lost: [TP], ended: '#2 Rejected: Exchange closed' }],
  ['the stop expired', [entry('Filled'), tp('Live'), sl('Expired')], [], { lost: [SL], ended: '#3 Expired' }],
  ['the stop was cancelled elsewhere', [entry('Filled'), tp('Live'), sl('Cancelled')], [], { lost: [SL], ended: '#3 Cancelled' }],
  ['both are gone', [entry('Filled'), tp('Cancelled'), sl('Rejected')], [], { lost: [TP, SL], ended: '#2 Cancelled, #3 Rejected' }],
  ['the entry filled in part, and the stop was rejected', [entry('Cancelled', { filled: 4 }), tp('Live'), sl('Rejected')], [], { lost: [SL], ended: '#3 Rejected' }],
  ['the entry filled in part, and both work', [entry('Cancelled', { filled: 4 }), tp('Live'), sl('Live')], [], { lost: [] }],
  ['the take profit filled in part, and the stop was cancelled', [entry('Filled'), tp('Cancelled', { filled: 3 }), sl('Cancelled')], [], { lost: [TP, SL], ended: '#2 Cancelled, 3 of 10 filled, #3 Cancelled' }],
  ['the entry works, and the stop was rejected', [entry('Live'), tp('Contingent'), sl('Rejected')], [], { lost: [SL], ended: '#3 Rejected', ifFilled: true }],
  // the entry was changed while nobody looked (M1, M8)
  ['the entry was changed elsewhere, and the stop was rejected', [entry('Cancelled'), tp('Live'), sl('Rejected'), entry('Filled', { id: '4', from: '1' })], [], { lost: [SL], ended: '#3 Rejected' }],
  ['the entry was changed elsewhere, and both were rejected', [entry('Cancelled'), tp('Rejected'), sl('Rejected'), entry('Filled', { id: '4', from: '1' })], [], { lost: [TP, SL], ended: '#2 Rejected, #3 Rejected' }],
  ['the entry was changed elsewhere, and both work', [entry('Cancelled'), tp('Live'), sl('Live'), entry('Filled', { id: '4', from: '1' })], [], { lost: [] }],
  ['the entry was changed here, and the stop was rejected', [entry('Cancelled'), tp('Live'), sl('Rejected'), entry('Filled', { id: '4', from: '1' })], [change('1', '4')], { lost: [SL], ended: '#3 Rejected' }],
  ['the entry was changed here and waits, and the stop was rejected', [entry('Cancelled'), tp('Contingent'), sl('Rejected'), entry('Live', { id: '4', from: '1' })], [change('1', '4')], { lost: [SL], ended: '#3 Rejected', ifFilled: true }],
  // what a cancel from here was not for (M9)
  ['a new stop came after the group was cancelled from here, and was cancelled elsewhere', [entry('Filled'), tp('Cancelled'), sl('Cancelled'), sl('Cancelled', { id: '5', from: '3' })], [cancel(['2', '3'], 'accepted', ['5'])], { lost: [SL], ended: '#2 Cancelled, #3 Cancelled, #5 Cancelled' }, { lost: [TP, SL], ended: '#2 Cancelled, #3 Cancelled, #5 Cancelled' }],
  ['the new stop was cancelled from here', [entry('Filled'), tp('Live'), sl('Cancelled'), sl('Cancelled', { id: '5', from: '3' })], [cancel(['5'])], { lost: [] }, { lost: [SL], ended: '#3 Cancelled, #5 Cancelled' }],
  // a cancel nobody knows the outcome of excuses nothing, sent from this computer or from another device (M10, M11)
  ...(['unknown', 'settled', 'rejected', 'refused', 'pending'] as const).flatMap((outcome): (typeof CASES)[number][] => [
    [`the stop was rejected, and a cancel of both is ${outcome}`, [entry('Filled'), tp('Live'), sl('Rejected')], [cancel(['2', '3'], outcome)], { lost: [SL], ended: '#3 Rejected' }],
    [`the stop was cancelled, and a cancel of both is ${outcome}`, [entry('Filled'), tp('Live'), sl('Cancelled')], [cancel(['2', '3'], outcome)], { lost: [SL], ended: '#3 Cancelled' }]
  ]),
  ['the stop was rejected or expired, whatever was cancelled from here', [entry('Filled'), tp('Cancelled'), sl('Rejected')], [cancel(['2', '3'])], { lost: [SL], ended: '#2 Cancelled, #3 Rejected' }, { lost: [TP, SL], ended: '#2 Cancelled, #3 Rejected' }],
  // the stop became a limit (M12)
  ['the stop became a limit, which works, and the take profit was rejected', [entry('Filled'), tp('Rejected', rejected), sl('Cancelled'), tp('Live', { id: '5', from: '3' })], [change('3', '5')], { lost: [SL], ended: '#2 Rejected: Exchange closed, #3 Cancelled' }],
  ['the stop became a limit, and both work', [entry('Filled'), tp('Live'), sl('Cancelled'), tp('Live', { id: '5', from: '3' })], [change('3', '5')], { lost: [SL], ended: '#3 Cancelled' }],
  ['the stop became a limit, which was rejected', [entry('Filled'), tp('Cancelled'), sl('Cancelled'), tp('Rejected', { id: '5', from: '3', ...rejected })], [change('3', '5'), cancel(['2'])], { lost: [TP, SL], ended: '#2 Cancelled, #3 Cancelled, #5 Rejected: Exchange closed' }],
  // a cancel excuses only the exit it was for (M14)
  ['the take profit was cancelled from here, and the stop became a limit', [entry('Filled'), tp('Cancelled'), sl('Cancelled'), tp('Live', { id: '5', from: '3' })], [cancel(['2']), change('3', '5')], { lost: [SL], ended: '#2 Cancelled, #3 Cancelled' }],
  ['the stop became a limit, and both were cancelled from here', [entry('Filled'), tp('Cancelled'), sl('Cancelled'), tp('Cancelled', { id: '5', from: '3' })], [change('3', '5'), cancel(['2', '5'])], { lost: [] }],
  // changed elsewhere and rejected (M13)
  ['the stop was changed elsewhere, and the new one rejected', [entry('Filled'), tp('Live'), sl('Cancelled'), sl('Rejected', { id: '5', from: '3', ...rejected })], [], { lost: [SL], ended: '#3 Cancelled, #5 Rejected: Exchange closed' }]
]

describe('the exits a bracket asked for and no longer has', () => {
  for (const [what, all, intents, soon, later = soon] of CASES)
    for (const [opened, { lost, ended, ifFilled }] of [['soon', soon], ['a day later', later]] as [string, typeof soon][])
      it(`${what}, opened ${opened}`, () => {
        const x = look(all, intents, all.filter((o) => opened === 'soon' || !isDone(row(o))).map((o) => inAccount(o)))
        expect(x.lost.map((l) => l.text)).toEqual(lost.map((exit) => `No ${exit} is working for bracket #50 (MSFT, …0001)${ifFilled ? ' if its entry filled' : ''}. Ended: ${ended}.`))
        expect(x.lost.map((l) => l.brief)).toEqual(lost.map((exit) => `No ${exit} working · #50`))
      })

  it('an app that saw it happen says the same after the account dropped what ended', () => {
    for (const [what, all, intents, soon] of CASES) {
      const seen = look(all, intents)
      const dropped = look(all, [], all.filter((o) => !isDone(row(o))).map((o) => inAccount(o)), seen.facts)
      expect([what, dropped.lost]).toEqual([what, seen.lost])
      expect(seen.lost.map((l) => l.exit)).toEqual(soon.lost)
    }
  })

  it('a cancel from here excuses only the exit it was for, however long ago the account listed it', () => {
    const before = look([entry('Filled'), tp('Live'), sl('Live')]).facts
    const works = (o: Is) => [inAccount(o)]
    expect(look([entry('Filled'), tp('Live'), sl('Cancelled')], [cancel(['3'])], works(tp('Live')), before)).toMatchObject({ lost: [], excused: [{ exit: SL }] })
    const limit = tp('Live', { id: '5', from: '3' })
    expect(look([entry('Filled'), tp('Cancelled'), sl('Cancelled'), limit], [cancel(['2']), change('3', '5')], works(limit), before)).toMatchObject({ lost: [{ exit: SL }], excused: [] })
  })
  it('nor does it excuse a later order that was that exit (M15)', () => {
    const before = look([entry('Filled'), tp('Cancelled'), sl('Cancelled'), sl('Live', { id: '4', from: '2' })], [cancel(['3']), change('2', '4')]).facts
    const all = [entry('Filled'), tp('Cancelled'), sl('Cancelled'), sl('Cancelled', { id: '4', from: '2' }), tp('Live', { id: '5', from: '4' })]
    for (const orders of [all, all.slice(-1)]) expect(look(all, [cancel(['3']), change('2', '4')], orders.map((o) => inAccount(o)), before)).toMatchObject({ lost: [{ exit: SL }], excused: [] })
  })
  it('nor an earlier one that worked beside it (M16)', () => {
    const at = (three: Is, ...more: Is[]) => [entry('Filled'), tp('Cancelled'), three, sl('Cancelled', { id: '4', from: '2' }), ...more]
    const here = [change('2', '4'), cancel(['4'])]
    const before = look(at(sl('Live')), here).facts
    const limit = tp('Live', { id: '5', from: '3' })
    for (const orders of [at(sl('Cancelled'), limit), [limit]]) expect(look(at(sl('Cancelled'), limit), here, orders.map((o) => inAccount(o)), before)).toMatchObject({ lost: [{ exit: SL, ended: ['3'] }] })
    // both cancelled from here
    expect(look(at(sl('Cancelled')), [...here, cancel(['3'])])).toMatchObject({ lost: [], excused: [{ exit: TP }, { exit: SL }] })
  })
  it('of two orders that took the place of one, one that is that exit and was not rejected is enough', () => {
    const all = (five: string) => [entry('Filled'), tp('Live'), sl('Cancelled'), tp('Rejected', { id: '4', from: '3' }), sl(five, { id: '5', from: '3' })]
    expect(look(all('Cancelled'), [cancel(['5'])])).toMatchObject({ lost: [], excused: [{ exit: SL }] })
    expect(look(all('Rejected'), [cancel(['5'])])).toMatchObject({ lost: [{ exit: SL, ended: ['3', '5'] }] })
  })
  it('all exits taken off from here says nothing of one that was never heard of', () => {
    expect(look([entry('Filled'), tp('Cancelled')], [cancel(['2'])]).lost.map((l) => l.exit)).toEqual([SL])
  })
  it('one that was only asked for one exit has only that one to lose', () => {
    const i = bracket([row(entry('Filled')), row(sl('Rejected'))], [{ 'order-type': 'Stop', legs: [leg({})] }])
    expect(bracketExits(i, { orders: [], intents: [] }).lost.map((l) => l.exit)).toEqual([SL])
  })
  // tastytrade's report that the changed order was cancelled comes late
  describe('an exit that was replaced protects nothing, whatever it still reads', () => {
    const works = [entry('Filled'), tp('Live'), sl('Live')]
    const five = (type: Is['type'], status: string, extra: Partial<Is> = {}): Is => ({ id: '5', type, status, from: '3', ...extra })
    /** as an app keeps it that saw each of these, one after the other */
    const after = (...steps: Is[][]) => {
      const seen = new Set<string>()
      return look(steps.at(-1)!, [], steps.map((all) => keepTakenOn(seen, all.map((o) => inAccount(o)))).at(-1))
    }
    const says = (x: ReturnType<typeof look>) => x.lost.map((l) => l.text)
    const text = (rest: string) => [`No stop loss is working for bracket #50 (MSFT, …0001).${rest}`]

    it('the new stop was cancelled elsewhere', () => {
      const x = after(works, [...works, five('Stop', 'Live')], [...works, five('Stop', 'Cancelled')])
      expect(says(x)).toEqual(text(' Ended: #5 Cancelled. #3 was replaced by #5; its end is not reported yet.'))
      expect(x.wait).toBe(0)
      // the late report changes the words, not which loss it is: one that was dismissed stays so
      const reported = after(works, [...works, five('Stop', 'Live')], [entry('Filled'), tp('Live'), sl('Cancelled'), five('Stop', 'Cancelled')])
      expect(says(reported)).toEqual(text(' Ended: #3 Cancelled, #5 Cancelled.'))
      expect(reported.lost[0]!.ended).toEqual(x.lost[0]!.ended)
    })
    it('the new order is a limit', () => {
      const x = after(works, [...works, five('Limit', 'Live')])
      expect(says(x)).toEqual(text(' #3 was replaced by #5; its end is not reported yet.'))
      expect(x.lost[0]!.ended).toEqual(['3'])
    })
    it('two changes in a row, of which only the last is a limit', () => {
      const all = [...works, five('Stop', 'Live'), five('Limit', 'Live', { id: '6', from: '5' })]
      expect(says(after(works, all))).toEqual(text(' #3 was replaced by #5; its end is not reported yet. #5 was replaced by #6; its end is not reported yet.'))
    })
    it('the new stop filled in part before it was cancelled', () => {
      expect(says(after([...works, five('Stop', 'Cancelled', { filled: 4 })]))).toEqual(text(' Ended: #5 Cancelled, 4 of 10 filled. #3 was replaced by #5; its end is not reported yet.'))
    })
    it('nothing is lost while the new stop works, or once it filled', () => {
      expect(says(after(works, [...works, five('Stop', 'Live')]))).toEqual([])
      expect(says(after(works, [...works, five('Stop', 'Filled')]))).toEqual([])
    })
    it('the old stop still works after a change that was rejected or has no answer', () => {
      expect(says(after(works, [...works, five('Limit', 'Received')], [...works, five('Limit', 'Rejected')]))).toEqual([])
      for (const outcome of ['pending', 'unknown', 'rejected', 'refused', 'reviewed']) expect(look(works, [change('3', outcome === 'unknown' ? '5' : undefined, outcome)]).lost).toEqual([])
      // accepted, and nothing is reported of the new order yet
      expect(look(works, [change('3', '5')]).lost).toEqual([])
    })
    it('warns when it is unknown whether the old stop still works', () => {
      expect(says(after([...works, five('Stop', 'Cancelled')]))).toEqual(text(' Ended: #5 Cancelled. It is not known whether #3 still works: it was changed to #5, which is Cancelled.'))
    })
    it('a stop that became a limit, all of it cancelled from here, is no news', () => {
      const all = [entry('Filled'), tp('Cancelled'), sl('Live'), five('Limit', 'Cancelled')]
      expect(look(all, [change('3', '5'), cancel(['2', '5'])])).toMatchObject({ lost: [], excused: [{ exit: TP }, { exit: SL }] })
    })
  })
  describe('an exit whose last report leaves out what it is for is still that exit, and nobody can rely on it', () => {
    /** as the account has it when that report lacks its legs */
    const blind = (o: Is, left: object[] = [leg(o)]) => inAccount(o, { legs: [], uncertain: 'one leaves out a leg', missingLegs: left.map((l: any) => ({ symbol: l.symbol, action: l.action, instrumentType: 'Equity', quantity: 10, filled: o.filled })) })
    const at = (stop: Order, all: Is[], before?: BracketFacts) => look(all, [], [...all.slice(0, 2).map((o) => inAccount(o)), stop], before)
    const says = (x: ReturnType<typeof look>) => x.lost.map((l) => l.text)
    const NOT_SURE = "It is not confirmed that a stop loss is working for bracket #50 (MSFT, …0001): tastytrade's last report of #3 leaves out what it is for."

    it.each<[string, Is, Is, string[]]>([
      ['works', tp('Live'), sl('Live'), [NOT_SURE]],
      ['waits for the entry', tp('Contingent'), sl('Contingent'), [NOT_SURE]],
      ['filled', tp('Cancelled'), sl('Filled'), [TP, SL].map(() => `It is not confirmed that an exit filled in full for bracket #50 (MSFT, …0001): tastytrade's reports of #3 disagree: one leaves out a leg. Ended: #2 Cancelled.`)],
      ['was cancelled', tp('Live'), sl('Cancelled'), ['No stop loss is working for bracket #50 (MSFT, …0001). Ended: #3 Cancelled, unconfirmed.']],
      ['was cancelled in part', tp('Live'), sl('Cancelled', { filled: 4 }), ['No stop loss is working for bracket #50 (MSFT, …0001). Ended: #3 Cancelled, 4 of 10 filled, unconfirmed.']],
      ['was rejected', tp('Live'), sl('Rejected', rejected), ['No stop loss is working for bracket #50 (MSFT, …0001). Ended: #3 Rejected, unconfirmed: Exchange closed.']]
    ])('a stop that %s', (_what, two, three, text) => {
      const all = [entry('Filled'), two, three]
      expect(says(at(blind(three), all))).toEqual(text)
      // no line of it when the report is whole, unless it ended
      expect(says(at(inAccount(three), all))).toEqual(text[0]?.startsWith('It is not confirmed') ? [] : text.map((t) => t.replace(', unconfirmed', '')))
    })

    it('says so where there is little room, and never beside a word of loss', () => {
      const [l] = at(blind(sl('Live')), [entry('Filled'), tp('Live'), sl('Live')]).lost
      expect(l).toMatchObject({ exit: SL, unconfirmed: true, brief: 'Stop loss not confirmed · #50' })
      expect(l!.text).not.toMatch(/No stop loss/)
    })

    it('is known by its type when not even its missing leg has a name', () => {
      expect(says(at(blind(sl('Live'), [{ symbol: '', action: '' }]), [entry('Filled'), tp('Live'), sl('Live')]))).toEqual([NOT_SURE])
    })

    it('one whose report leaves out its type too, as it was known to be or as it can only be', () => {
      const all = [entry('Filled'), tp('Live'), sl('Live')]
      const untyped = { ...blind(all[2]!), orderType: undefined as never }
      // opened just now, and after a whole report was seen
      expect(says(at(untyped, all))).toEqual([NOT_SURE])
      expect(says(at(untyped, all, look(all).facts))).toEqual([NOT_SURE])
      const ended = [entry('Filled'), tp('Live'), sl('Cancelled')]
      expect(says(at({ ...untyped, status: 'Cancelled' }, ended, look(all).facts))).toEqual(['No stop loss is working for bracket #50 (MSFT, …0001). Ended: #3 Cancelled, unconfirmed.'])
    })

    it('one whose report leaves out only its type', () => {
      const [first, two] = [entry('Filled'), tp('Live')].map((o) => inAccount(o))
      const untyped = (o: Is) => inAccount(o, { orderType: undefined })
      const NO_TYPE = NOT_SURE.replace('what it is for', 'its order type')
      const all = [entry('Filled'), tp('Live'), sl('Live')]
      expect(says(at(untyped(all[2]!), all))).toEqual([NO_TYPE])
      expect(says(at(untyped(all[2]!), all, look(all).facts))).toEqual([NO_TYPE])
      expect(says(look(all, [], [first!, untyped(all[1]!), inAccount(all[2]!)]))).toEqual([NO_TYPE.replace('stop loss', 'take profit').replace('#3', '#2')])
      // in the place of one that was the stop
      const next = [...all.slice(0, 2), sl('Cancelled'), sl('Live', { id: '5', from: '3' })]
      expect(says(look(next, [], [first!, two!, inAccount(next[2]!), untyped(next[3]!)]))).toEqual([`${NO_TYPE.replace('#3', '#5')} Ended: #3 Cancelled.`])
      // it is the take profit, and the stop is known to have ended
      const gone = [...all.slice(0, 2), sl('Rejected')]
      expect(says(look(gone, [], [first!, untyped(gone[1]!), inAccount(gone[2]!)]))).toContain('No stop loss is working for bracket #50 (MSFT, …0001). Ended: #3 Rejected.')
    })

    it('a futures stop sent as Sell and reported as Sell to Close is an exit, also when its leg is missing', () => {
      const fut = (action: string) => ({ symbol: '/ESH7', instrumentType: 'Future', quantity: 1, action })
      const i = bracket([entry('Live'), sl('Contingent')].map(row), [{ 'order-type': 'Stop', legs: [fut('Sell')] }])
      const first = inAccount(entry('Live'), { legs: [fut('Buy to Open')] })
      const stop = inAccount(sl('Contingent'), { legs: [fut('Sell to Close')] })
      const lacks = { ...stop, legs: [], uncertain: 'one leaves out a leg', missingLegs: stop.legs.filter(namedLeg) }
      const doubt = bracketExits(i, { orders: [first, lacks], intents: [] }, undefined, LATER)
      expect(doubt.lost.map((l) => l.brief)).toEqual(['Stop loss not confirmed · #50'])
      expect(doubt.facts.entries).toEqual(['1'])
      expect(bracketExits(i, { orders: [first, stop], intents: [] }, doubt.facts, LATER).lost).toEqual([])
      expect(bracketExits(i, { orders: [first, stop], intents: [] }, undefined, LATER).lost).toEqual([])
    })

    it('another stop that is known to work is enough', () => {
      const all = [entry('Filled'), tp('Live'), sl('Live')]
      expect(look(all, [], [...all.slice(0, 2).map((o) => inAccount(o)), blind(all[2]!), inAccount(sl('Live', { id: '5' }))]).lost).toEqual([])
    })

    it('one that ended stays named beside one in doubt', () => {
      const all = [entry('Filled'), tp('Live'), sl('Rejected'), sl('Live', { id: '5' })]
      expect(says(look(all, [], [...all.slice(0, 3).map((o) => inAccount(o)), blind(all[3]!)]))).toEqual([`${NOT_SURE.replace('#3', '#5')} Ended: #3 Rejected.`])
    })

    it('an entry whose legs are missing is no exit', () => {
      const all = [entry('Live'), tp('Contingent'), sl('Contingent')]
      expect(look(all, [], [blind(all[0]!), ...all.slice(1).map((o) => inAccount(o))]).lost).toEqual([])
    })

    it('its end is another notice than the doubt, and what one says does not dismiss the other', () => {
      const works = [entry('Filled'), tp('Live'), sl('Live')]
      const doubt = at(blind(works[2]!), works)
      const gone = at(inAccount(sl('Cancelled')), [entry('Filled'), tp('Live'), sl('Cancelled')], doubt.facts)
      expect(sameNotice(doubt.lost[0]!, gone.lost[0]!)).toBe(false)
      expect(gone.lost[0]!.ended.every((id) => doubt.lost[0]!.ended.includes(id))).toBe(false)
    })
  })
  describe('an exit in doubt counts neither as filled nor as working', () => {
    const says = (all: Is[], ...change: [string, object][]) => {
      const orders = all.map((o) => inAccount(o, Object.fromEntries(change)[o.id]))
      return look(all, [], orders).lost.map((l) => l.text)
    }
    const works = [entry('Filled'), tp('Live'), sl('Live')]
    const about = (exit: string) => `It is not confirmed that a ${exit} is working for bracket #50 (MSFT, …0001): `
    const NO_STOP = 'No stop loss is working for bracket #50 (MSFT, …0001). Ended: #3 Rejected.'
    const LIMIT = 'the order type is Limit in the last one'
    const SPENT = { uncertain: 'one says Live with nothing left to fill', legs: [{ ...leg({}), remainingQuantity: 0 }] }

    it.each<[string, Is[], [string, object][], string[]]>([
      ['none', works, [], []],
      ['a stop that one report calls a limit', works, [['3', { uncertain: LIMIT }]], [`${about(SL)}tastytrade's reports of #3 disagree: ${LIMIT}.`]],
      ['a stop without a type', works, [['3', { orderType: undefined }]], [`${about(SL)}tastytrade's last report of #3 leaves out its order type.`]],
      ['a take profit without a type', works, [['2', { orderType: undefined }]], [`${about(TP)}tastytrade's last report of #2 leaves out its order type.`]],
      ['both, without a type', works, [['2', { orderType: undefined }], ['3', { orderType: undefined }]], [TP, SL].map((x) => `${about(x)}tastytrade's last report of #2 leaves out its order type; tastytrade's last report of #3 leaves out its order type.`)],
      ['a stop without a type in the place of another', [entry('Filled'), tp('Live'), sl('Cancelled'), sl('Live', { id: '5', from: '3' })], [['5', { orderType: undefined }]], [`${about(SL)}tastytrade's last report of #5 leaves out its order type. Ended: #3 Cancelled.`]],
      ['a take profit that works with nothing left to fill, and a rejected stop', [entry('Filled'), tp('Live'), sl('Rejected')], [['2', SPENT]], [`${about(TP)}tastytrade's reports of #2 disagree: ${SPENT.uncertain}. Ended: #3 Rejected.`, NO_STOP]],
      ['a take profit without a type, and a rejected stop', [entry('Filled'), tp('Live'), sl('Rejected')], [['2', { orderType: undefined }]], [`${about(TP)}tastytrade's last report of #2 leaves out its order type. Ended: #3 Rejected.`, NO_STOP]],
      ['a market order, which is known to be no stop', [entry('Filled'), tp('Live'), sl('Rejected'), tp('Live', { id: '5' })], [['5', { orderType: 'Market', uncertain: 'x' }]], [NO_STOP]]
    ])('in doubt: %s', (_what, all, change, text) => expect(says(all, ...change)).toEqual(text))

    it('one that reads as filled for less than the whole is no proof that the position is closed, and is followed until it is', () => {
      const all = [entry('Filled'), tp('Filled'), sl('Cancelled')]
      const four = { uncertain: 'it is for 4 in one and 10 in another', legs: [{ ...leg({}), quantity: 4, remainingQuantity: 0 }] }
      const [first, two, three] = all.map((o) => inAccount(o))
      const doubt = look(all, [], [first!, inAccount(all[1]!, four), three!])
      const text = `It is not confirmed that an exit filled in full for bracket #50 (MSFT, …0001): tastytrade's reports of #2 disagree: ${four.uncertain}. Ended: #3 Cancelled.`
      expect(doubt).toMatchObject({ over: false, lost: [{ exit: TP, text, unconfirmed: true }, { exit: SL, text, unconfirmed: true }] })
      // a stop that still works is not said to be in doubt
      const beside = [entry('Filled'), tp('Filled'), sl('Live')]
      expect(look(beside, [], [first!, inAccount(all[1]!, four), inAccount(beside[2]!)]).lost.map((l) => l.exit)).toEqual([TP])
      // it had filled 4 of 10, or it is whole after all
      const part = [all[0]!, tp('Cancelled', { filled: 4 }), all[2]!]
      expect(look(part, [], undefined, doubt.facts).lost.map((l) => l.brief)).toEqual(['No take profit working · #50', 'No stop loss working · #50'])
      expect(look(all, [], [first!, two!, three!], doubt.facts)).toMatchObject({ over: true, lost: [] })
    })

    it('and it is not over while the only one that could have filled is in doubt', () => {
      const all = [entry('Filled'), tp('Live'), sl('Rejected')]
      expect(look(all, [], [inAccount(all[0]!), inAccount(all[1]!, SPENT), inAccount(all[2]!)]).over).toBe(false)
    })
  })
  it('a plain order and a bracket that never went out have none', () => {
    expect(look([]).lost).toEqual([])
    expect(bracketExits({ ...bracket([]), outcome: 'rejected' }, { orders: [], intents: [] })).toMatchObject({ lost: [], over: true, filled: false })
  })
  it('an exit outside the group counts when it took the place of one of its orders, and another account never does', () => {
    const at = (extra: object) => look([entry('Filled'), tp('Live'), sl('Cancelled')], [], [inAccount(entry('Filled')), inAccount(tp('Live')), inAccount(sl('Cancelled')), inAccount(sl('Live', { id: '5' }), extra)]).lost.length
    expect(at({ complexOrderId: undefined, replacesOrderId: '3' })).toBe(0)
    expect(at({ complexOrderId: undefined })).toBe(1)
    expect(at({ accountNumber: '5WT00002', replacesOrderId: '3' })).toBe(1)
  })
  it('the entry is known by what it does, whatever it is tagged and typed', () => {
    const all = [entry('Cancelled'), entry('Live', { id: '4', from: '1', type: 'Stop' }), tp('Live'), sl('Rejected')]
    expect(look(all, [], all.map((o) => inAccount(o, { complexOrderTag: 'OTOCO::order' }))).lost.map((l) => l.exit)).toEqual([SL])
  })
})

describe('what is about to be heard is waited for, a few seconds and no longer', () => {
  const works = [entry('Filled'), tp('Live')]
  const orders = [...works, sl('Cancelled')].map((o) => inAccount(o))
  const cases: [string, Is[], OrderIntent[]][] = [
    ['a change of the stop has no answer yet', [...works, sl('Cancelled')], [change('3', undefined, 'pending')]],
    ['a change of the stop was accepted, and the new one is nowhere yet', [...works, sl('Cancelled')], [change('3', '5')]],
    ['the account does not list the new one yet', [...works, sl('Cancelled'), sl('Live', { id: '5' })], []],
    ['a cancel of the stop has no answer yet', [...works, sl('Cancelled')], [cancel(['3'], 'pending')]],
    ['the stop is not listed anywhere yet', works, []]
  ]
  for (const [what, all, intents] of cases)
    it(what, () => {
      const i = bracket(all.map(row))
      const known = { orders: all === works ? orders.slice(0, 2) : orders, intents }
      const first = bracketExits(i, known, undefined, 1000)
      expect(first).toMatchObject({ wait: 5000, over: false })
      const second = bracketExits(i, known, first.facts, 5999)
      expect(second.wait).toBe(1)
      expect(bracketExits(i, known, second.facts, 6000)).toMatchObject({ wait: 0, lost: [{ exit: SL }] })
      // also when the clock was set back meanwhile
      expect(bracketExits(i, known, second.facts, 10).wait).toBe(5000)
    })
  it('nothing is, when an exit was rejected, whatever was asked for it', () => {
    for (const x of [change('3', undefined, 'pending'), cancel(['2', '3'], 'pending'), cancel(['2', '3'], 'unknown')])
      expect(bracketExits(bracket([...works, sl('Rejected')].map(row)), { orders, intents: [x] })).toMatchObject({ wait: 0, lost: [{ exit: SL }] })
  })
  it('nor when its change was refused', () => {
    expect(bracketExits(bracket([...works, sl('Cancelled')].map(row)), { orders, intents: [change('3', undefined, 'refused')] })).toMatchObject({ wait: 0, lost: [{ exit: SL }] })
  })
  it('nor while a change or a cancel is on its way for an exit that still works', () => {
    const all = [...works, sl('Rejected')]
    expect(bracketExits(bracket(all.map(row)), { orders: all.map((o) => inAccount(o)), intents: [change('2', undefined, 'pending'), cancel(['2'], 'unknown')] })).toMatchObject({ wait: 0, lost: [{ exit: SL }] })
  })
})

it('a bracket is over when none of its orders works, and all of them are known', () => {
  const over = (...all: Is[]) => look(all).over
  expect(over(entry('Live'), tp('Rejected'), sl('Rejected'))).toBe(false)
  expect(over(entry('Filled'))).toBe(false)
  expect(over(entry('Filled'), tp('Live'), sl('Rejected'))).toBe(false)
  expect(over(entry('Filled'), tp('Cancelled'))).toBe(false)
  expect(over(entry('Filled'), tp('Filled'))).toBe(true)
  expect(over(entry('Filled'), tp('Rejected'), sl('Rejected'))).toBe(true)
  // until its fill is reported after all
  expect(look([entry('Cancelled')])).toMatchObject({ over: true, filled: false })
})

describe('exitResult: what an exit makes against the entry price', () => {
  const entry = (action: LegAction, quantity: number, price: number | undefined, extra: Partial<OrderRequest> = {}): OrderRequest => ({ orderType: 'Limit', timeInForce: 'Day', price, legs: [{ instrumentType: 'Equity', symbol: 'X', quantity, action }], ...extra })
  const cases: [string, OrderRequest, number, number, number, number][] = [
    ['stock long, target', entry('Buy to Open', 100, 280), 300, 1, 2000, 0.0714],
    ['stock long, stop', entry('Buy to Open', 100, 280), 271, 1, -900, -0.0321],
    ['stock short, target', entry('Sell to Open', 100, 280), 270, 1, 1000, 0.0357],
    ['stock short, stop', entry('Sell to Open', 100, 280), 285, 1, -500, -0.0179],
    ['part of a share', entry('Buy to Open', 0.5, 280), 300, 1, 10, 0.0714],
    ['option long', entry('Buy to Open', 3, 1.2), 2.4, 100, 360, 1],
    ['option sold', entry('Sell to Open', 2, 4.5), 9, 100, -900, -1],
    ['/ES long', entry('Buy', 1, 6800), 6810.25, 50, 512.5, 0.0015],
    ['/ES short', entry('Sell', 2, 6800), 6790, 50, 1000, 0.0015],
    ['/ZB in 1/32', entry('Buy', 1, 118.5), 118.53125, 1000, 31.25, 0.0003],
    ['option on /ES', entry('Buy to Open', 1, 20), 15, 50, -250, -0.25],
    ['stop limit entry: from its limit', entry('Buy to Open', 10, 101, { orderType: 'Stop Limit', stopTrigger: 100 }), 111, 1, 100, 0.099],
    ['stop entry: from its trigger', entry('Buy to Open', 10, undefined, { orderType: 'Stop', stopTrigger: 100 }), 110, 1, 100, 0.1]
  ]
  it.each(cases)('%s', (_n, order, exit, multiplier, dollars, part) => {
    const r = exitResult(order, exit, multiplier)!
    expect(r.dollars).toBe(dollars)
    expect(r.part).toBeCloseTo(part, 4)
  })

  it('is nothing when any of it is not known', () => {
    const order = entry('Buy to Open', 100, 280)
    expect(exitResult(order, 300, undefined)).toBeUndefined()
    expect(exitResult(order, undefined, 1)).toBeUndefined()
    expect(exitResult(order, NaN, 1)).toBeUndefined()
    expect(exitResult(entry('Buy to Open', 100, undefined), 300, 1)).toBeUndefined()
    expect(exitResult(entry('Buy to Open', 0, 280), 300, 1)).toBeUndefined()
    expect(exitResult({ ...order, orderType: 'Market' }, 300, 1)).toBeUndefined()
    expect(exitResult({ ...order, orderType: 'Stop' }, 300, 1)).toBeUndefined()
    expect(exitResult({ ...order, legs: [order.legs[0]!, order.legs[0]!] }, 300, 1)).toBeUndefined()
  })
})

import { INTENT_OUTCOMES, type IntentOutcome, type OrderIntent } from '@tasty-desk/core/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { clearIntents, intents, outcomeOf, putIntents, putLost, saysOutcome } from '../lib/intents'
import { createOrderFlow } from '../lib/orderFlow'
import { step } from '../lib/ticketMachine'
import { intentOf } from './intents'

vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))

/** What each outcome says of an order. "Not sent" only where nothing can have gone out. */
const WORDS: Record<IntentOutcome, string> = {
  reviewed: 'Outcome unknown',
  pending: 'Sending',
  accepted: 'Sent',
  rejected: 'Rejected',
  refused: 'Not sent',
  expired: 'Not sent',
  denied: 'Not sent',
  unknown: 'Outcome unknown',
  settled: 'Cancel outcome unknown'
}
/** Reports that do not say what happened: without an outcome, and with one this app does not know. */
const UNSAID = [undefined, null, '', 'held', 'Accepted'] as unknown as IntentOutcome[]
const report = (outcome: IntentOutcome, x: Partial<OrderIntent> = {}) => intentOf({ updatedAt: 2000, ...x, outcome })
const known = () => intents.get()[0]

beforeEach(() => {
  clearIntents()
  vi.useRealTimers()
})

describe('what an outcome says', () => {
  it.each(INTENT_OUTCOMES)('%s', (outcome) => {
    expect(outcomeOf(report(outcome)).text.startsWith(WORDS[outcome])).toBe(true)
    expect(outcomeOf(report(outcome, { wasUnknown: true })).text.startsWith('Never went out')).toBe(WORDS[outcome] === 'Not sent')
  })

  it.each(UNSAID)('%s: unknown, never "Not sent"', (outcome) => {
    for (const operation of ['place', 'replace', 'cancel', 'bracket'] as const)
      for (const wasUnknown of [undefined, true] as const)
        expect(outcomeOf(report(outcome, { operation, wasUnknown, error: 'x' }))).toEqual({ text: 'Outcome unknown. The server is checking; it is never resent.', tone: 'wait' })
  })
})

describe('a report that does not say what happened', () => {
  it.each(UNSAID)('%s: replaces no report that did', (outcome) => {
    for (const before of INTENT_OUTCOMES) {
      clearIntents()
      putIntents(report(before))
      const was = known()
      putIntents(report(outcome, { updatedAt: 3000 }))
      expect(known()).toEqual(was)

      const sent = { kind: 'sent', intent: report(before), label: 'x' } as const
      expect(step(sent, { type: 'intent', intent: report(outcome, { updatedAt: 3000 }) })).toBe(sent)
      expect(step({ ...sent, kind: 'sending' }, { type: 'answered', intent: report(outcome, { updatedAt: 3000 }) })).toMatchObject({ kind: 'sent', intent: sent.intent })
    }
  })

  it.each(UNSAID)('%s: alone it is unknown, until one says it', (outcome) => {
    for (const after of INTENT_OUTCOMES) {
      clearIntents()
      putIntents(report(outcome, { updatedAt: 3000 }))
      expect(known().outcome).toBe('unknown')
      // asked for again, the same version says it whole
      putIntents(report(after, { updatedAt: 3000 }))
      expect(known().outcome).toBe(after)
    }
  })

  it.each(UNSAID)('%s: a lost send is asked about until the server says it', async (outcome) => {
    vi.useFakeTimers()
    const answers = [report(outcome), report('accepted')]
    const api = {
      preview: async () => intentOf(),
      submit: async (): Promise<OrderIntent> => {
        const { ERR, RpcError } = await import('@tasty-desk/protocol')
        throw new RpcError(ERR.connectionLost, 'lost')
      },
      get: vi.fn(async () => answers.shift()!)
    }
    const flow = createOrderFlow(api, { put: putIntents, lost: putLost, notFound: () => {} })
    await flow.review({ accountNumber: 'SIM0001', operation: 'place', clientRequestId: 'r' }, () => 'x')
    await flow.send()
    await vi.advanceTimersByTimeAsync(0)
    expect(known().outcome).toBe('unknown')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(api.get).toHaveBeenCalledTimes(2)
    expect(flow.phase.get()).toMatchObject({ kind: 'sent', intent: { outcome: 'accepted' } })
  })
})

it('a lost answer leaves what the server already said of that send as it is', () => {
  putIntents(report('accepted'))
  putLost(intentOf())
  expect(known()).toMatchObject({ outcome: 'accepted', wasUnknown: undefined })
  expect(saysOutcome(known())).toBe(true)
})

it('a sent order whose reports disagree is no success, and says so', () => {
  const said = (x: object) => outcomeOf(report('accepted', { operation: 'place', broker: { orderId: '7', orders: [{ id: '7', status: 'Live', quantity: 10, ...x }] } } as Partial<OrderIntent>))
  const uncertain = 'the price is 850 in the last one'
  expect(said({})).toEqual({ text: 'Sent · order 7', tone: 'ok' })
  expect(said({ uncertain })).toEqual({ text: 'Sent, unconfirmed · order 7', tone: 'wait' })
  expect(said({ filledQuantity: 4 })).toEqual({ text: '4 of 10 filled · order 7', tone: 'wait' })
  expect(said({ filledQuantity: 4, uncertain })).toEqual({ text: '4 of 10 filled, unconfirmed · order 7', tone: 'wait' })
  expect(said({ status: 'Filled' })).toEqual({ text: 'Filled · order 7', tone: 'ok' })
  expect(said({ status: 'Filled', uncertain })).toEqual({ text: 'Filled, unconfirmed · order 7', tone: 'wait' })
  expect(said({ status: 'Cancelled', filledQuantity: 4, uncertain })).toEqual({ text: 'Cancelled, 4 of 10 filled, unconfirmed · order 7', tone: 'bad' })
})

it.each(['place', 'replace'] as const)('an accepted %s stays unconfirmed when the individual read answers 404', (operation) => {
  for (const flags of [{ uncertain: 'the last list of live orders leaves it out' }, { notFound: true }]) {
    const broker = { orderId: '7', orders: [{ id: '7', status: 'Live', ...flags }] }
    expect(outcomeOf(report('accepted', { operation, broker }))).toEqual({ text: 'Sent, unconfirmed · order 7', tone: 'wait' })
  }
})

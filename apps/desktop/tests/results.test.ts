import { describe, expect, it } from 'vitest'
import { outcomeWords } from '../src/shared/cancels'
import { askedWords, noticeWords, orderResults, resultVerdict, verdict, type OrderResult } from '../src/shared/results'
import type { OrderIntent } from '../src/shared/types'

const order = (extra: object = {}) =>
  ({ id: 'a', operation: 'place', accountNumber: 'A1', own: true, outcome: 'accepted', summary: ['Buy to Open 1 MSFT (Equity)', 'Limit $1.01 debit, Day', 'Account A1'], createdAt: 10, updatedAt: 10, ...extra }) as unknown as OrderIntent
const text = (extra: object) => verdict(order(extra)).text

describe('what came of an order, said once', () => {
  it('names what happened, then why', () => {
    expect(text({ outcome: 'rejected', error: 'Rejected: Margin check failed.' })).toBe('Rejected: Margin check failed')
    expect(text({ outcome: 'rejected', broker: { rejectReason: 'Margin check failed' } })).toBe('Rejected: Margin check failed')
    expect(text({ outcome: 'refused', error: 'The order changed' })).toBe('Refused: The order changed')
    expect(text({ outcome: 'refused' })).toBe('Refused')
    expect(text({ outcome: 'rejected', error: 'Rejected' })).toBe('Rejected')
    expect(text({ outcome: 'expired', error: 'The review expired before it was sent' })).toBe('Expired before it was sent')
    expect(outcomeWords('Not sent', 'Touch ID was cancelled.')).toBe('Not sent: Touch ID was cancelled')
    expect(resultVerdict({ id: 'a', at: 1, accountNumber: 'A1', error: 'Touch ID was cancelled' }).text).toBe('Not sent: Touch ID was cancelled')
  })

  it('never says of an unknown outcome that it failed, or that it may be sent again', () => {
    const v = verdict(order({ outcome: 'unknown', error: 'timed out' }))
    expect(v).toMatchObject({ kind: 'warn', brief: 'Outcome unknown' })
    expect(v.text).toBe('Outcome unknown, it will not be sent again. See Orders')
  })
})

describe('the one line of the status bar', () => {
  const cancel = (cancelResult: string, orders: object[] = [], extra: object = {}) => order({ operation: 'cancel', outcome: 'settled', broker: { cancelResult, orders }, ...extra })
  it('has what happened apart from the rest, and both are the whole text', () => {
    const said: [OrderIntent, string, string | undefined][] = [
      [order({ outcome: 'rejected', error: 'Margin: too low' }), 'Rejected', ': Margin: too low'],
      [order({ outcome: 'refused' }), 'Refused', undefined],
      [order({ operation: 'cancel', broker: { cancelResult: 'requested' } }), 'Cancel requested', ', not confirmed yet'],
      [cancel('filled', [{ id: '7', status: 'Filled' }]), 'FILLED before the cancel took effect', ' · #7 Filled'],
      [cancel('partial', [{ id: '7', status: 'Cancelled', quantity: 10, filledQuantity: 5 }]), 'partly filled, rest cancelled', ' · #7 filled 5 of 10 (Cancelled)'],
      [cancel('mixed', [{ id: '7', status: 'Filled' }]), 'the orders ended differently', ' · #7 Filled · check positions'],
      [cancel('other', [{ id: '7', status: 'Expired' }]), 'ended without a confirmed cancel', ' · #7 Expired']
    ]
    for (const [i, brief, why] of said) {
      const v = verdict(i)
      expect([v.brief ?? v.text, v.why]).toEqual([brief, why])
      expect(`${brief}${why ?? ''}`).toBe(v.text)
    }
    const gone = 'The simulator was restarted; this order no longer exists.'
    expect(verdict(order({ outcome: 'unknown', gone: true, error: gone }))).toEqual({ kind: 'warn', text: gone, brief: 'No longer exists' })
  })
})

describe('the order in a notice', () => {
  it('is short, without its account', () => {
    expect(noticeWords(order())).toBe('Buy to Open 1 MSFT, limit 1.01')
    expect(noticeWords(order({ summary: ['Buy to Open 1 MSFT (Equity)', 'Limit $1.01 debit, GTC', 'Account A1'] }))).toBe('Buy to Open 1 MSFT, limit 1.01, GTC')
    const spread = ['Sell to Open 1 AAPL  261218P00100000 (Equity Option)', 'Buy to Open 1 AAPL  261218P00095000 (Equity Option)', 'Limit $1.20 credit, Day', 'Account A1']
    expect(noticeWords(order({ summary: spread }))).toMatch(/^Sell to Open 1 .*100.* \/ Buy to Open 1 .*95.*, limit 1\.20 credit$/)
  })

  it('of a bracket says so, with its exits', () => {
    const summary = ['Buy to Open 1 MSFT (Equity)', 'Limit $1.01 debit, Day', 'Exits (GTC): take profit $500.00, stop loss $0.50 → Sell to Close 1', 'Account A1']
    expect(noticeWords(order({ operation: 'bracket', summary }))).toBe('Bracket: Buy to Open 1 MSFT, limit 1.01, exits (GTC): take profit 500.00, stop loss 0.50')
  })
})

describe('the order in a result', () => {
  it('names an option in a change and in a cancel as everywhere else', () => {
    const leg = 'Buy to Open 1 SPY 271215C00900000 (Equity Option)'
    const change = order({ operation: 'replace', summary: ['Change order #7 (Live, Limit $0.01 debit, Day) to:', leg, 'Limit $0.02 debit, Day', 'Account A1'] })
    expect(askedWords(change)).toBe('Change order #7 (Live, Limit $0.01 debit, Day) to: Buy to Open 1 SPY 12/15/27 900C (Equity Option) · Limit $0.02 debit, Day')
    expect(noticeWords(change)).toBe('Change order #7 (Live, Limit $0.01 debit, Day) to: Buy to Open 1 SPY 12/15/27 900C, limit 0.02')
    expect(askedWords(order({ operation: 'cancel', targetOrderId: '7', summary: ['Cancel order #7', `#7 ${leg}`, 'Account A1'] }))).toBe('Cancel #7 Buy to Open 1 SPY 12/15/27 900C (Equity Option)')
  })
})

it('an exit a bracket lost is a problem of its own, whatever its entry came to', () => {
  const lost = { exit: 'stop loss' as const, complexOrderId: '50', at: 30, ended: ['3'], brief: 'No stop loss working · #50', text: 'No stop loss is working for bracket #50 (MSFT, …A1). Ended: #3 Rejected.' }
  const i = order({ operation: 'bracket', lostExits: [lost], broker: { orderId: '1', orders: [] } })
  const all = orderResults([{ id: 'a', at: 20, accountNumber: 'A1', intent: i }], new Map([[i.id, i]]))
  expect(all.map((r) => [r.ids, r.kind, r.accountNumber, r.text])).toEqual([
    [['a/stop loss/3'], 'bad', 'A1', lost.text],
    [['a'], 'ok', 'A1', 'Sent #1']
  ])
  expect(all[0].asked).toMatch(/MSFT/)
})

describe('the order of results', () => {
  it('a saved success waits for display and follows the latest order until then', () => {
    const sent = { id: 'a', at: 10, unseen: true, accountNumber: 'A1', intent: order({ broker: { orderId: '7', status: 'Live' } }) }
    const filled = order({ broker: { orderId: '7', status: 'Filled' } })
    const latest = new Map([['a', filled]])
    expect(orderResults([sent], latest)).toMatchObject([{ text: 'Sent #7 · Filled', fadeAt: undefined }])
    expect(orderResults([{ ...sent, unseen: false, unlockedAt: 9000 }], latest)).toMatchObject([{ text: 'Sent #7 · Filled', fadeAt: 13000 }])
    latest.set('a', order({ followed: true, outcome: 'rejected' }))
    expect(orderResults([sent], latest)).toMatchObject([{ kind: 'bad', text: 'Rejected' }])
  })

  it('unlock gives a success four seconds without putting it ahead of a newer failure or unknown order', () => {
    const sent = { id: 'a', at: 10, unlockedAt: 9000, accountNumber: 'A1', intent: order() }
    const failed = { id: 'b', at: 20, accountNumber: 'A1', error: 'Refused' }
    const unknown = order({ id: 'c', outcome: 'unknown', createdAt: 30 })
    const lines = orderResults([sent, failed], new Map([[unknown.id, unknown]]))
    expect(lines.map((r) => [r.kind, r.fadeAt])).toEqual([
      ['warn', undefined],
      ['bad', undefined],
      ['ok', 13000]
    ])
  })

  const ids = (...all: OrderIntent[]) => orderResults([] as OrderResult[], new Map(all.map((i) => [i.id, i]))).map((r) => r.ids[0])
  const failed = { outcome: 'rejected', followed: true }
  it('is newest first: a late rejection is news, another check of an unknown one is not', () => {
    const unknown = order({ id: 'u', outcome: 'unknown', createdAt: 10, updatedAt: 90 })
    expect(ids(unknown, order({ id: 'r', ...failed, createdAt: 20, updatedAt: 30 }))).toEqual(['r', 'u'])
    expect(ids(order({ id: 'r', ...failed, createdAt: 5, updatedAt: 30 }), unknown)).toEqual(['r', 'u'])
  })
})

it('a sent order whose reports disagree is no success: it stays until they agree, and says so', () => {
  const at = (x: object, operation: 'place' | 'replace' = 'place') => order({ operation, broker: { orderId: '7', orders: [{ id: '7', status: 'Live', ...x }] } } as Partial<OrderIntent>)
  const line = (i: OrderIntent, r = {}) => orderResults([{ id: 'a', at: 20, accountNumber: 'A1', intent: i, ...r }], new Map([[i.id, i]])).map(({ kind, text, fadeAt }) => [kind, text, fadeAt])
  const uncertain = 'the price is 850 in the last one'
  expect(line(at({}))).toEqual([['ok', 'Sent #7', 4020]])
  expect(line(at({ uncertain }))).toEqual([['warn', 'Sent #7 · Live, unconfirmed', undefined]])
  expect(line(at({ uncertain }), { unlockedAt: 30 })).toEqual([['warn', 'Sent #7 · Live, unconfirmed', undefined]])
  expect(line(at({ uncertain, status: 'Cancelled', filledQuantity: 4 }))).toEqual([['warn', 'Sent #7 · Cancelled, 4 filled, unconfirmed', undefined]])
  expect(line(at({ uncertain }, 'replace'))).toEqual([['warn', 'Change sent · Live, unconfirmed', undefined]])
})

it.each(['place', 'replace'])('an accepted %s keeps its warning after the individual read answers 404', (operation) => {
  const sent = order({ operation, broker: { orderId: '7', orders: [{ id: '7', status: 'Live' }] } })
  const result = { id: sent.id, accountNumber: sent.accountNumber, at: 20, intent: sent }
  for (const flags of [{ uncertain: 'the last list of live orders leaves it out' }, { notFound: true }]) {
    const latest = order({ operation, broker: { orderId: '7', orders: [{ ...sent.broker!.orders[0], ...flags }] } })
    expect(orderResults([result], new Map([[sent.id, latest]]))).toMatchObject([
      { kind: 'warn', text: `${operation === 'place' ? 'Sent #7' : 'Change sent'} · Live, unconfirmed`, fadeAt: undefined }
    ])
  }
})

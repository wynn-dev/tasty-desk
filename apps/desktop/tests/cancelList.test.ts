import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { isPackaged: false }, powerMonitor: {}, systemPreferences: {} }))

const { cancelPrompt, cancelTargets } = await import('../src/main/cancels')
const { cancelFailure, cancelGroups, cancelLines, neverSent, unseenCancelResult, unseenFailure } = await import('../src/shared/cancels')
const { batchStatus, cancelResultText } = await import('../src/renderer/src/orders')

const intent = (id: string, extra: object = {}) =>
  ({ id, operation: 'cancel', accountNumber: 'A1', principal: { kind: 'device', id: 'me' }, own: true, outcome: 'accepted', targetOrderId: id, summary: [`Cancel order #${id}`, `#${id}`, 'Account A1'], updatedAt: 1, ...extra }) as any
/** a review as the server gives it: a headline, one line per order, the account */
const one = (id: string, account: string, line: string) => intent(id, { accountNumber: account, targetOrderId: id, summary: [`Cancel order #${id}`, line, `Account ${account}`], broker: { orders: [{ id }] } })
const bracket = intent('g', {
  targetOrderId: undefined,
  targetComplexOrderId: '88',
  summary: ['Cancel complex order 88: 2 open orders', '#5001 take profit of OTOCO 88: Sell to Close 10 AAPL', '#5002 stop loss of OTOCO 88: Sell to Close 10 AAPL', 'The entry #5000 filled 10 of 10: after this cancel that position is without these exits', 'Account A1'],
  broker: { orders: [{ id: '5001' }, { id: '5002' }] }
})

describe('what a cancel will hit: only what the server reviewed', () => {
  it('names the target and nothing passed along with it', () => {
    expect(cancelTargets([{ accountNumber: 'A1', orderId: '8', label: '#7 Buy to Open 1 AAPL' }])).toEqual([{ accountNumber: 'A1', orderId: '8' }])
    expect(cancelTargets([{ accountNumber: 'A1', complexOrderId: 'C1' }, { accountNumber: 'A1', complexOrderId: 'C1' }])).toHaveLength(1)
  })

  it('refuses the whole batch when one target is not exactly one order or bracket', () => {
    for (const bad of [{ accountNumber: 'A1' }, { orderId: '7' }, { accountNumber: 'A1', orderId: '7', complexOrderId: 'C1' }, null])
      expect(() => cancelTargets([{ accountNumber: 'A1', orderId: '8' }, bad])).toThrow('Nothing was sent')
  })

  it("shows every line of the server's list in the dialog and in the Touch ID prompt, per account", () => {
    const list = [one('7', 'A1', '#7 Buy to Open 1 AAPL'), bracket, one('7', 'B2', '#7 Buy to Open 1 TSLA')]
    expect(cancelGroups(list)).toEqual([
      { title: '3 orders on A1', lines: ['#7 Buy to Open 1 AAPL', ...bracket.summary.slice(0, -1)] },
      { title: '1 order on B2', lines: ['#7 Buy to Open 1 TSLA'] }
    ])
    const prompt = cancelPrompt(list)
    expect(prompt).toMatch(/^cancel 3 orders on A1: #7 Buy to Open 1 AAPL; Cancel complex order 88: 2 open orders; #5001 /)
    for (const i of list) for (const line of cancelLines(i)) expect(prompt).toContain(line)
  })

  it('drops none of a large batch', () => {
    const [g] = cancelGroups(Array.from({ length: 501 }, (_, i) => one(String(1000 + i), 'A1', `#${1000 + i} Buy to Open 1 AAPL`)))
    expect(g.title).toBe('501 orders on A1')
    expect(g.lines).toHaveLength(501)
    expect(g.lines[500]).toContain('#1500')
  })

  it('a cancel that was never sent is reviewed again; one that may have gone out is not', () => {
    for (const outcome of ['refused', 'expired', 'denied']) expect(neverSent(intent('1', { outcome }))).toBe(true)
    for (const outcome of ['reviewed', 'pending', 'unknown', 'accepted', 'rejected', 'settled']) expect(neverSent(intent('1', { outcome }))).toBe(false)
  })
})

describe('what became of a cancel (finding 12)', () => {
  const results = (...list: any[]) => list.map((i) => ({ target: { accountNumber: 'A1', orderId: i.id }, intent: i }))

  it('follows each cancel, not its first answer', () => {
    const r = results(intent('1', { broker: { cancelResult: 'requested' } }), intent('2', { outcome: 'pending' }))
    expect(batchStatus(r, new Map())).toEqual(['2 cancel(s) requested, not confirmed yet'])
    const later = new Map([['1', intent('1', { broker: { cancelResult: 'cancelled' } })], ['2', intent('2', { outcome: 'unknown' })]])
    expect(batchStatus(r, later)).toEqual(['1 cancel outcome(s) unknown (never resent automatically): #2'])
    later.set('2', intent('2', { outcome: 'refused', wasUnknown: true })) // has its own notice
    expect(batchStatus(r, later)).toEqual([])
    later.set('2', intent('2', { broker: { cancelResult: 'cancelled' } }))
    expect(batchStatus(r, later)).toEqual([])
  })

  it('reports what was refused or never sent, with the reason', () => {
    const r = [...results(intent('1', { outcome: 'rejected', error: 'Too late' })), { target: { accountNumber: 'A1', orderId: '2' }, error: 'Tasty Desk is locked' }]
    expect(batchStatus(r, new Map())).toEqual(['2 of 2 cancel(s) did not go through: #1: rejected: Too late; Order #2: Tasty Desk is locked'])
  })

  it('reports a failure that was unknown first, until dismissed', () => {
    const i = intent('1', { outcome: 'refused', wasUnknown: true })
    expect(unseenFailure(i)).toBe(true)
    expect(unseenFailure({ ...i, acknowledgedAt: 5 })).toBe(false)
    expect(unseenFailure({ ...i, outcome: 'accepted' })).toBe(false)
    expect(unseenFailure({ ...i, wasUnknown: undefined })).toBe(false)
  })

  it.each(['Cancelled', 'Expired', 'Rejected', 'Removed', 'Partially Removed'])('an order that ended %s: only its own status says how', (status) => {
    const text = (cancelResult: string, filledQuantity: number) => cancelResultText(intent('1', { outcome: 'settled', broker: { cancelResult, orders: [{ id: '7', status, quantity: 10, filledQuantity }] } }))
    expect(text('partial', 4)).toBe(`partly filled, rest ${status.toLowerCase()} · #7 filled 4 of 10 (${status})`)
    if (status !== 'Cancelled') expect(text('other', 0)).toBe(`ended without a confirmed cancel · #7 ${status}`)
  })

  it('never calls "other" a fill, and gives the number filled', () => {
    const other = intent('1', { broker: { cancelResult: 'other', orders: [{ id: '7', status: 'Expired', quantity: 10, filledQuantity: 0 }] } })
    expect(cancelResultText(other)).not.toMatch(/fill/i)
    expect(cancelResultText(other)).toContain('#7 Expired')
    expect(cancelResultText(intent('1', { broker: { cancelResult: 'partial', orders: [{ id: '7', status: 'Cancelled', quantity: 10, filledQuantity: 5 }] } }))).toContain('#7 filled 5 of 10 (Cancelled)')
    expect(cancelFailure(other)).toBeUndefined()
  })

  it('keeps a result this computer sent until it has been seen, whichever device it was then', () => {
    const done = (extra = {}) => intent('1', { broker: { cancelResult: 'partial', updatedAt: 100 }, ...extra })
    expect(unseenCancelResult(done())).toBe(true)
    expect(unseenCancelResult(done({ principal: { kind: 'device', id: 'before pairing again' } }))).toBe(true)
    expect(unseenCancelResult(done({ acknowledgedAt: 150 }))).toBe(false)
    expect(unseenCancelResult(done({ own: undefined }))).toBe(false)
    for (const cancelResult of ['requested', 'cancelled', undefined]) expect(unseenCancelResult(intent('1', { broker: { cancelResult } }))).toBe(false)
  })
})

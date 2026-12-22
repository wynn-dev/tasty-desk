import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { isPackaged: false }, powerMonitor: {}, systemPreferences: {} }))

const { cancelPrompt, cancelTargets, describeCancels } = await import('../src/main/cancels')
const { cancelFailure, unseenCancelResult, unseenFailure } = await import('../src/shared/cancels')
const { batchStatus, cancelResultText } = await import('../src/renderer/src/orders')
const { cancelTerms } = await import('../src/shared/terms')

const order = (id: string, symbol: string, extra = {}) =>
  ({ id, status: 'Live', orderType: 'Limit', timeInForce: 'Day', price: 1, legs: [{ instrumentType: 'Equity', symbol, quantity: 1, action: 'Buy to Open' }], ...extra }) as any
const accounts = new Map<string, any>([
  ['A1', { orders: [order('7', 'AAPL'), order('8', 'MSFT'), order('20', 'NVDA', { complexOrderId: 'C1' }), order('21', 'NVDA', { complexOrderId: 'C1', status: 'Contingent' }), order('22', 'NVDA', { complexOrderId: 'C1', status: 'Filled' })] }],
  ['B2', { orders: [order('7', 'TSLA')] }]
])
const intent = (id: string, extra: object = {}) =>
  ({ id, operation: 'cancel', accountNumber: 'A1', principal: { kind: 'device', id: 'me' }, outcome: 'accepted', summary: [], updatedAt: 1, ...extra }) as any

describe('what a cancel will hit (finding 11)', () => {
  it('comes from the target, never from a label passed along with it', () => {
    const t = cancelTargets([{ accountNumber: 'A1', orderId: '8', label: '#7 Buy to Open 1 AAPL' }])
    expect(t).toEqual([{ accountNumber: 'A1', orderId: '8' }])
    expect(cancelPrompt(t, accounts)).toMatch(/^cancel 1 order on A1: #8 .*MSFT/)
    expect(cancelPrompt(t, accounts)).not.toContain('AAPL')
  })

  it('names the order of its own account when two accounts share an order number', () => {
    const { groups } = describeCancels(cancelTargets([{ accountNumber: 'A1', orderId: '7' }, { accountNumber: 'B2', orderId: '7' }]), accounts)
    expect(groups.map((g) => g.title)).toEqual(['1 order on A1', '1 order on B2'])
    expect(groups[0].lines[0]).toContain('AAPL')
    expect(groups[1].lines[0]).toContain('TSLA')
  })

  it('lists a bracket once, with each order still working', () => {
    const t = cancelTargets([{ accountNumber: 'A1', complexOrderId: 'C1' }, { accountNumber: 'A1', complexOrderId: 'C1' }])
    const { groups } = describeCancels(t, accounts)
    expect(groups).toHaveLength(1)
    expect(groups[0].title).toBe('1 bracket on A1')
    expect(groups[0].lines).toHaveLength(1)
    expect(groups[0].lines[0]).toMatch(/^bracket #C1: #20 .*, #21 /)
    expect(groups[0].lines[0]).not.toContain('#22')
  })

  it('leaves out an order of a bracket that filled completely, whatever status it still has', () => {
    const member = (id: string, remainingQuantity: number) => order(id, 'NVDA', { accountNumber: 'A1', complexOrderId: 'C1', legs: [{ instrumentType: 'Equity', symbol: 'NVDA', quantity: 10, remainingQuantity, action: 'Buy to Open' }] })
    const bracket = cancelTargets([{ accountNumber: 'A1', complexOrderId: 'C1' }])
    const orders = [member('20', 0), member('21', 6), member('22', 10)]
    const [line] = describeCancels(bracket, new Map([['A1', { orders } as any]])).groups[0].lines
    expect(line).toMatch(/^bracket #C1: #21 .*, #22 /)
    expect(line).not.toContain('#20')
    // nor does the button that sends it name that order
    expect(cancelTerms(bracket, orders)).toMatch(/^bracket #C1: #21 .* \/ #22 [^#]*$/)
  })

  it("gives each order in full, in the words of the server's own cancel review", () => {
    const gtd = new Map([['A1', { orders: [order('9', 'AMD', { orderType: 'Stop Limit', price: 94.5, priceEffect: 'Credit', stopTrigger: 95, timeInForce: 'GTD', gtcDate: '2030-01-15', legs: [{ instrumentType: 'Equity', symbol: 'AMD', quantity: 10, remainingQuantity: 4, action: 'Sell to Close' }] })] } as any]])
    expect(cancelPrompt(cancelTargets([{ accountNumber: 'A1', orderId: '9' }]), gtd)).toBe(
      'cancel 1 order on A1: #9 Sell to Close 4 of 10 AMD remaining · Stop Limit $94.50 credit, trigger $95.00, GTD until 2030-01-15 · Live'
    )
  })

  it('drops none of a large batch, and says when an order is not in the list', () => {
    const t = cancelTargets(Array.from({ length: 501 }, (_, i) => ({ accountNumber: 'A1', orderId: String(1000 + i) })))
    const { groups } = describeCancels(t, accounts)
    expect(groups[0].title).toBe('501 orders on A1')
    expect(groups[0].lines).toHaveLength(501)
    expect(groups[0].lines[500]).toBe('#1500 (not in the list this app has)')
  })

  it('refuses the whole batch when one target is not exactly one order or bracket', () => {
    for (const bad of [{ accountNumber: 'A1' }, { orderId: '7' }, { accountNumber: 'A1', orderId: '7', complexOrderId: 'C1' }, null])
      expect(() => cancelTargets([{ accountNumber: 'A1', orderId: '8' }, bad])).toThrow('Nothing was sent')
  })
})

describe('what became of a cancel (finding 12)', () => {
  const results = (...list: any[]) => list.map((i) => ({ label: `#${i.id}`, intent: i }))

  it('follows each cancel, not its first answer', () => {
    const r = results(intent('1', { broker: { cancelResult: 'requested' } }), intent('2', { outcome: 'pending' }))
    expect(batchStatus(r, new Map())).toEqual(['2 cancel(s) requested, not confirmed yet'])
    const later = new Map([['1', intent('1', { broker: { cancelResult: 'cancelled' } })], ['2', intent('2', { outcome: 'unknown' })]])
    expect(batchStatus(r, later)).toEqual(['1 cancel outcome(s) unknown (never resent automatically): #2'])
    later.set('2', intent('2', { broker: { cancelResult: 'cancelled' } }))
    expect(batchStatus(r, later)).toEqual([])
  })

  it('reports what was refused or never sent, with the reason', () => {
    const r = [...results(intent('1', { outcome: 'rejected', error: 'Too late' })), { label: '#2', error: 'Tasty Desk is locked' }]
    expect(batchStatus(r, new Map())).toEqual(['2 of 2 cancel(s) did not go through: #1: rejected: Too late; #2: Tasty Desk is locked'])
  })

  it('follows a stand-in to the server record that replaced it, a refusal included', () => {
    const r = results(intent('local-r1', { outcome: 'unknown' }))
    const now = new Map([
      ['local-r1', intent('local-r1', { outcome: 'unknown', acknowledgedAt: 5, replacedBy: '9' })],
      ['9', intent('9', { outcome: 'refused', error: 'already being cancelled' })]
    ])
    expect(batchStatus(r, now)).toEqual(['1 of 1 cancel(s) did not go through: #local-r1: refused: already being cancelled'])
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

  it('keeps a result until this device has seen it, and shows it again if it changes', () => {
    const done = (extra = {}) => intent('1', { broker: { cancelResult: 'partial', updatedAt: 100 }, ...extra })
    expect(unseenCancelResult(done(), 'me')).toBe(true)
    expect(unseenCancelResult(done({ acknowledgements: [{ by: 'me', at: 150, seen: 100 }] }), 'me')).toBe(false)
    expect(unseenCancelResult(done({ acknowledgements: [{ by: 'me', at: 150, seen: 50 }] }), 'me')).toBe(true)
    expect(unseenCancelResult(done(), 'another')).toBe(false)
    for (const cancelResult of ['requested', 'cancelled', undefined]) expect(unseenCancelResult(intent('1', { broker: { cancelResult } }), 'me')).toBe(false)
  })
})

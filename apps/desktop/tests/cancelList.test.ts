import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { isPackaged: false }, powerMonitor: {}, systemPreferences: {} }))

const { cancelPrompt, cancelTargets } = await import('../src/main/cancels')
const { cancelFailure, cancelGroups, cancelLines, neverSent, unseenCancelResult, unseenFailure } = await import('../src/shared/cancels')
const { cancelResultText } = await import('@tasty-desk/core/cancels')
const { askedWords, orderResults } = await import('../src/shared/results')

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
  const lines = (results: any[], ...now: any[]) => orderResults(results.map((r) => ({ at: 1, accountNumber: 'A1', ...r, id: r.id ?? r.intent.id })), new Map(now.map((i) => [i.id, i]))).map((r) => [r.kind, r.asked, r.text])
  const seven = (extra: object = {}) => ({ ...one('7', 'A1', '#7 Buy to Open 1 AAPL'), createdAt: 1, ...extra })

  it('follows each cancel, not its first answer', () => {
    const first = [{ intent: seven({ outcome: 'pending' }) }]
    const asked = 'Cancel #7 Buy to Open 1 AAPL'
    expect(lines(first)).toEqual([['ok', asked, 'Sending…']])
    expect(lines(first, seven({ broker: { cancelResult: 'requested', orders: [] } }))).toEqual([['ok', asked, 'Cancel requested, not confirmed yet']])
    expect(lines(first, seven({ broker: { cancelResult: 'cancelled', orders: [] } }))).toEqual([['ok', asked, 'Cancelled']])
    expect(lines(first, seven({ outcome: 'unknown' }))).toEqual([['warn', asked, expect.stringContaining('Outcome unknown')]])
    expect(lines(first, seven({ outcome: 'unknown', acknowledgedAt: 5 }))).toEqual([])
    for (const wasUnknown of [undefined, true]) expect(lines(first, seven({ outcome: 'refused', error: 'Too late', wasUnknown }))).toEqual([['bad', asked, 'Did not go through: refused: Too late']])
    const fill = { broker: { cancelResult: 'partial', orders: [{ id: '7', status: 'Cancelled', quantity: 10, filledQuantity: 5 }] } }
    expect(lines(first, seven(fill))).toEqual([['warn', asked, 'partly filled, rest cancelled · #7 filled 5 of 10 (Cancelled)']])
    expect(lines(first, seven({ ...fill, acknowledgedAt: 5 }))).toEqual([])
  })

  it('says why something was not sent, until the server knows better', () => {
    const declined = [{ intent: seven({ outcome: 'reviewed' }), error: 'Touch ID was cancelled' }]
    expect(lines(declined)).toEqual([['bad', 'Cancel #7 Buy to Open 1 AAPL', 'Not sent: Touch ID was cancelled']])
    expect(lines(declined, seven({ outcome: 'expired' }))).toEqual([['bad', 'Cancel #7 Buy to Open 1 AAPL', 'Not sent: Touch ID was cancelled']])
    expect(lines(declined, seven({ broker: { cancelResult: 'cancelled', orders: [] } }))).toEqual([['ok', 'Cancel #7 Buy to Open 1 AAPL', 'Cancelled']])
    expect(lines([{ id: 'r1', said: 'BUY 1 AAPL · LMT 1', error: 'Not connected' }])).toEqual([['bad', 'BUY 1 AAPL · LMT 1', 'Not sent: Not connected']])
  })

  it('is only of what this computer sent, and names a change by its order and attempted price', () => {
    expect(lines([], seven({ outcome: 'unknown', own: undefined }), seven({ id: 'x', outcome: 'refused' }))).toEqual([])
    const change = { operation: 'replace', summary: ['Change order #7 (Live) to:', 'Buy to Open 1 AAPL', 'Limit 1.75 Debit, Day', 'Account A1 · SIMULATOR'] }
    expect(askedWords(intent('c', change))).toBe('Change order #7 (Live) to: Buy to Open 1 AAPL · Limit 1.75 Debit, Day')
    expect(askedWords(intent('c', { summary: ['An earlier cancel (intent 1) has an unknown outcome. This sends another one.', ...seven().summary] }))).toBe('Cancel #7 Buy to Open 1 AAPL')
    expect(askedWords(bracket)).toMatch(/^Cancel complex order 88: 2 open orders, #5001 .* these exits$/)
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

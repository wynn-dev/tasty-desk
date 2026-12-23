import type { OrderIntent } from '@tasty-desk/core/types'
import { expect, it } from 'vitest'
import { intentTerms } from '../src/shared/terms'

it("a change is confirmed in the words of the server's review alone", () => {
  const summary = ['Change order #7 (Live, Limit $1.00 debit, Day) to:', 'Buy to Open 100 AAPL (Equity)', 'Limit $1.10 debit, Day', 'Account A1 · SIMULATOR']
  const change = { id: 'i1', env: 'mock', accountNumber: 'A1', operation: 'replace', targetOrderId: '7', summary, request: { 'order-type': 'Limit', 'time-in-force': 'Day', price: '1.1' } } as unknown as OrderIntent
  expect(intentTerms(change)).toBe(`replace ${summary.join(' · ')} · A1`)
})

import type { AccountSnapshot } from '@tasty-desk/core/types'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { applyAccount, chooseAccount, clearAccounts } from '../lib/data'
import { ASK_MS, LONG_MS, settlingOf } from '../lib/settling'

const asked = vi.hoisted(() => [] as unknown[])
vi.mock('../lib/conn', () => ({ getClient: () => undefined, call: async (...a: unknown[]) => (asked.push(a), new Promise(() => {})) }))

let seq = 0
const snap = (stale: boolean) =>
  applyAccount({ accountNumber: 'SIM0001', epoch: 'e', seq: ++seq, orders: [], positions: [{ symbol: 'NVDA', accountNumber: 'SIM0001', quantity: 1, stale }] } as unknown as AccountSnapshot)

beforeEach(() => {
  vi.useFakeTimers()
  asked.length = 0
  chooseAccount('SIM0001')
})
afterEach(async () => {
  clearAccounts()
  await Promise.resolve()
  vi.useRealTimers()
})

it('after a fill: updating, the server asked once after 5 s, said in words after 15 s, and over with the next report', async () => {
  snap(true)
  await vi.advanceTimersByTimeAsync(ASK_MS - 1)
  expect([settlingOf('NVDA'), asked]).toEqual(['updating', []])
  snap(true) // news of something else does not start the wait again
  await vi.advanceTimersByTimeAsync(1)
  expect(asked).toEqual([['account.snapshot', { accountNumber: 'SIM0001' }]])
  await vi.advanceTimersByTimeAsync(LONG_MS - ASK_MS)
  expect(settlingOf('NVDA')).toBe('late')
  expect(asked).toHaveLength(1)
  snap(false)
  await vi.advanceTimersByTimeAsync(0)
  expect(settlingOf('NVDA')).toBeUndefined()
  snap(true)
  await vi.advanceTimersByTimeAsync(1)
  expect(settlingOf('NVDA')).toBe('updating')
})

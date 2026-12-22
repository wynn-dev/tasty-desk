import { expect, it, vi } from 'vitest'
import type { ChainExpiration } from '../src/shared/types'
import { useExpirationScan, type ExpirationScan } from '../src/renderer/src/panels/options/scan'
import { release, retain } from '../src/renderer/src/store/quotes'

// Drive the store's subscribe and snapshot callbacks without mounting a panel.
const batches = new Set<() => void>()
let subscribe: (cb: () => void) => () => void
let snapshot: () => ExpirationScan | undefined
vi.mock('react', () => ({
  useMemo: (make: () => unknown) => make(),
  useSyncExternalStore: (sub: typeof subscribe, get: typeof snapshot) => {
    subscribe = sub
    snapshot = get
  }
}))
vi.mock('../src/renderer/src/store/quotes', () => ({
  onQuoteBatch: (cb: () => void) => {
    batches.add(cb)
    return () => batches.delete(cb)
  },
  release: vi.fn(),
  retain: vi.fn(),
  getLiveQuote: () => ({ ts: Date.now(), delta: 0.5, openInterest: 10 }),
  getLiveIv: () => 0.2
}))

it('shares a scan, keeps it for a quick return, then expires it after the last panel leaves', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('window', globalThis)
  try {
    useExpirationScan({ strikes: [{ strike: 100, callStreamer: 'C', putStreamer: 'P' }] } as ChainExpiration)
    const close = subscribe(() => {})
    const closeOther = subscribe(() => {})
    await vi.advanceTimersByTimeAsync(1)
    expect(snapshot()).toBeUndefined()
    batches.forEach((f) => f())
    await vi.advanceTimersByTimeAsync(0)
    expect(batches.size).toBe(0)
    expect(snapshot()?.reported).toBe(2)
    expect(retain).toHaveBeenCalledTimes(1)
    expect(release).toHaveBeenCalledTimes(1)
    close()
    closeOther()
    await vi.advanceTimersByTimeAsync(30_000)
    const leave = subscribe(() => {})
    expect(snapshot()?.reported).toBe(2)
    await vi.advanceTimersByTimeAsync(31_000)
    expect(snapshot()?.reported).toBe(2)
    leave()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(snapshot()).toBeUndefined()
    // Leaving in the middle of a read must free the queue and its subscriptions.
    const cancel = subscribe(() => {})
    await vi.advanceTimersByTimeAsync(1)
    expect(batches.size).toBe(1)
    cancel()
    await vi.advanceTimersByTimeAsync(0)
    expect(batches.size).toBe(0)
    expect(release).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})

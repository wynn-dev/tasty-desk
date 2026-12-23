// A tapped position or watched option is followed itself; its underlying's chain opens on it.
import type { Instrument, OptionChain } from '@tasty-desk/core/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { openFollowed, select, selection } from '../lib/analytics'

vi.mock('../lib/conn', () => ({ call: async () => undefined, conn: { get: () => ({}), subscribe: () => () => {} }, clientRef: { get: () => undefined, subscribe: () => () => {} }, onServer: () => {} }))
vi.mock('../lib/quotes', () => ({ getQuote: () => undefined, quoteTick: { get: () => 0, subscribe: () => () => {} }, subscribeSymbol: () => () => {} }))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))

const strike = (date: string, k: number) => ({ strike: k, call: `NVDA  ${date}C${k}`, put: `NVDA  ${date}P${k}`, callStreamer: '', putStreamer: '' })
const chain = {
  underlying: 'NVDA',
  expirations: [
    { date: '2026-12-31', root: 'NVDA', dte: 8, strikes: [strike('261231', 180), strike('261231', 190)] },
    { date: '2027-01-08', root: 'NVDA', dte: 16, strikes: [strike('270108', 180), strike('270108', 190)] }
  ]
} as unknown as OptionChain
// as Positions and Watch hand it over: no underlying
const put = (): Instrument => ({ symbol: 'NVDA  270108P180', instrumentType: 'Equity Option', streamerSymbol: '.NVDA270108P180' })

beforeEach(() => selection.set({}))

describe('following an option', () => {
  it("opens its underlying's chain on its expiration and strike, again at the next tap", () => {
    vi.useFakeTimers()
    const tapped = put()
    openFollowed(chain, tapped)
    const first = selection.get().NVDA
    expect(first).toMatchObject({ expiry: '2027-01-08|NVDA', open: { strike: 180 } })
    // the chain is shown again, on an expiration picked by hand since
    select('NVDA', { expiry: '2026-12-31|NVDA', open: undefined })
    openFollowed(chain, tapped)
    expect(selection.get().NVDA).toMatchObject({ expiry: '2026-12-31|NVDA', open: undefined })
    vi.advanceTimersByTime(500)
    openFollowed(chain, put())
    expect(selection.get().NVDA.open).toMatchObject({ strike: 180 })
    expect(selection.get().NVDA.open!.n).not.toBe(first.open!.n)
    vi.useRealTimers()
  })
  it('leaves the chain of a stock, or of a contract it does not have, where it is', () => {
    openFollowed(chain, { symbol: 'NVDA', instrumentType: 'Equity', streamerSymbol: 'NVDA' })
    openFollowed(chain, { ...put(), symbol: 'NVDA  250108P180' })
    expect(selection.get()).toEqual({})
  })
})

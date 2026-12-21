import { describe, expect, it } from 'vitest'
import { SymbolResolver, futuresTradingDate } from '../src/symbolResolver'
import type { TastyApi } from '../src/api/tasty'

// Finding #21: /ES must roll. The alias is keyed by the futures trading date
// (US/Eastern, a session opening at 18:00 ET belongs to the next day) and expires.

const fut = (symbol: string, exp: string) => ({ symbol, 'streamer-symbol': symbol, 'product-code': 'ES', 'expiration-date': exp, 'is-tradeable': true, 'notional-multiplier': '50' })

describe('futures alias', () => {
  it('uses the US/Eastern futures trading date', () => {
    // 2026-12-18 17:30 ET is still the 18th; 18:30 ET is already the 19th's session
    expect(futuresTradingDate(Date.parse('2026-12-18T22:30:00Z'))).toBe('2026-12-18')
    expect(futuresTradingDate(Date.parse('2026-12-18T23:30:00Z'))).toBe('2026-12-19')
  })

  it('rolls /ES to the next contract after expiry instead of caching forever', async () => {
    let now = Date.parse('2026-12-17T15:00:00Z')
    let calls = 0
    const api = {
      futures: async () => {
        calls++
        return [fut('/ESZ6', '2026-12-18'), fut('/ESH7', '2027-03-19')]
      }
    } as unknown as TastyApi
    const r = new SymbolResolver(api, () => now)
    expect((await r.resolve('/ES')).symbol).toBe('/ESZ6')
    expect((await r.resolve('/ES')).symbol).toBe('/ESZ6')
    expect(calls).toBe(1)
    now = Date.parse('2026-12-19T15:00:00Z')
    expect((await r.resolve('/ES')).symbol).toBe('/ESH7')
    expect(calls).toBe(2)
    // within a trading date it still re-checks after the TTL
    now += 2 * 3600_000
    await r.resolve('/ES')
    expect(calls).toBe(3)
  })
})

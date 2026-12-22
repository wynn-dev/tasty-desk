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

describe('share classes and option roots', () => {
  /** Knows the names tastytrade uses, and records what it is asked for. */
  const setup = () => {
    const asked: string[] = []
    const known = ['BRK/B', 'BF/B', 'SPX', 'AAPL']
    const api = {
      equities: async (symbols: string[]) => {
        asked.push(...symbols)
        return symbols.filter((s) => known.includes(s)).map((s) => ({ symbol: s, 'streamer-symbol': s, 'option-tick-sizes': [{ value: '0.05' }] }))
      },
      futures: async () => [fut('/ESZ6', '2099-12-18')]
    } as unknown as TastyApi
    return { r: new SymbolResolver(api), asked }
  }

  it.each([
    ['BRK.B', 'BRK/B'],
    ['brk.b', 'BRK/B'],
    ['BRK/B', 'BRK/B'],
    ['BF.B', 'BF/B'],
    ['SPX', 'SPX'],
    ['AAPL', 'AAPL']
  ])('stock or index %s is looked up as %s', async (input, symbol) => {
    const { r, asked } = setup()
    expect((await r.resolve(input)).symbol).toBe(symbol)
    expect(asked).toEqual([symbol])
  })

  it('leaves futures alone', async () => {
    const { r, asked } = setup()
    expect(await r.resolve('/ES')).toMatchObject({ symbol: '/ESZ6', underlying: '/ES' })
    expect(asked).toEqual([])
  })

  it.each([
    ['BRKB  261224C00245000', 'BRK/B', '.BRKB261224C245'],
    ['BFB   261224C00045000', 'BF/B', '.BFB261224C45'],
    ['SPX   261218P06000000', 'SPX', '.SPX261218P6000'],
    ['SPXW  261224P06000000', 'SPX', '.SPXW261224P6000'],
    ['SPXO  261224P06000000', 'SPX', '.SPXO261224P6000'],
    ['AAPL  261224C00270000', 'AAPL', '.AAPL261224C270']
  ])('option %s is on %s and stays the same contract', async (option, underlying, streamerSymbol) => {
    for (const resolve of [(r: SymbolResolver) => r.resolve(option), (r: SymbolResolver) => r.resolveTyped(option, 'Equity Option')]) {
      const { r, asked } = setup()
      expect(await resolve(r)).toMatchObject({ symbol: option, streamerSymbol, underlying, tickSizes: [{ value: 0.05 }] })
      expect(asked).toEqual([underlying])
    }
  })
})

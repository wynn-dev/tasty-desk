import { describe, expect, it } from 'vitest'
import { layoutCols, type TextWidths } from '../src/renderer/src/panels/watchlistLayout'
import { mergeImported, newListError, withUniqueNames } from '../src/renderer/src/watchlists'

const list = (name: string, ...syms: string[]) => ({ name, items: syms.map((s) => ({ symbol: s, instrumentType: 'Equity' as const, streamerSymbol: s })) })
const names = (ls: { name: string }[]) => ls.map((l) => l.name)

describe('importing tastytrade watchlists', () => {
  const remote = [list('Tech', 'AAPL', 'MSFT'), list('Futures', '/ES')]

  it('importing again adds nothing', () => {
    const once = mergeImported([list('Main', 'SPY')], remote)
    expect(names(once)).toEqual(['Main', 'Tech', 'Futures'])
    expect(mergeImported(once, remote)).toEqual(once)
  })

  it('never changes a list you already have, and still imports only once', () => {
    const mine = [list('Tech', 'NVDA')]
    const once = mergeImported(mine, remote)
    expect(names(once)).toEqual(['Tech', 'Tech (tt)', 'Futures'])
    expect(once[0]).toBe(mine[0])
    expect(mergeImported(once, remote)).toEqual(once)
  })

  it('a changed remote list comes in under its own new name', () => {
    const once = mergeImported([list('Tech', 'NVDA')], remote)
    const twice = mergeImported(once, [list('Tech', 'AAPL')])
    expect(names(twice)).toEqual(['Tech', 'Tech (tt)', 'Futures', 'Tech (tt 2)'])
    expect(mergeImported(twice, [list('Tech', 'AAPL')])).toEqual(twice)
  })

  it('lists saved with the same name by older versions become separate again, none dropped', () => {
    const saved = [list('Tech (tt)', 'A'), list('Tech (tt)', 'B'), list('Tech (tt)', 'C'), list('Main')]
    const fixed = withUniqueNames(saved)
    expect(names(fixed)).toEqual(['Tech (tt)', 'Tech (tt) (2)', 'Tech (tt) (3)', 'Main'])
    expect(fixed.map((l) => l.items)).toEqual(saved.map((l) => l.items))
    expect(withUniqueNames(fixed)).toEqual(fixed)
  })

  it('a new list needs a name of its own', () => {
    expect(newListError(remote, 'Energy')).toBeNull()
    expect(newListError(remote, '  ')).toMatch(/Enter a name/)
    expect(newListError(remote, ' tech ')).toMatch(/already have a list named “Tech”/)
  })
})

describe('watchlist columns', () => {
  const text: TextWidths = { sym: 46, last: 42, chg: 36, pct: 47, bid: 42, ask: 42, vol: 42, high: 42, low: 42 }

  it('every number has room for itself and a gutter at any width, or is not shown', () => {
    for (let width = 145; width <= 1200; width++) {
      const cols = layoutCols(width, text)
      let x = 0
      for (const c of cols) {
        expect(c.x).toBe(x)
        x += c.w
        if (c.id !== 'act' && c.id !== 'sym') expect(c.w, `${c.id} at ${width}`).toBeGreaterThanOrEqual(text[c.id] + 12)
      }
      expect(cols.map((c) => c.id)).toEqual(expect.arrayContaining(['sym', 'last']))
      expect(x, `total at ${width}`).toBeLessThanOrEqual(width)
    }
  })

  it('drops CHG first: % says the same', () => {
    const at = (w: number, t = text) => layoutCols(w, t).map((c) => c.id).join()
    expect(at(467)).toBe('sym,last,chg,pct,bid,ask,act')
    expect(at(330)).toBe('sym,last,pct,bid,ask,act')
    expect(at(206)).toBe('sym,last,pct,act')
    // too narrow for bid and ask, but CHG fits again
    expect(at(260)).toBe('sym,last,chg,pct,act')
    // longer prices need the room sooner
    expect(at(330, { ...text, last: 63, bid: 63, ask: 63 })).toBe('sym,last,chg,pct,act')
  })

  // A group is at least 160 px wide; a classic scrollbar takes 15 of them.
  it('in the narrowest group the last price goes before any of the symbol', () => {
    const at = (t: TextWidths) => layoutCols(145, t)
    expect(at(text).map((c) => c.id).join()).toBe('sym,last,act')
    for (const t of [text, { ...text, last: 80 }, { ...text, sym: 96 }]) {
      const cols = at(t)
      expect(cols[0]!.id).toBe('sym')
      expect(cols[0]!.w).toBeGreaterThanOrEqual(t.sym + 12)
      expect(cols.reduce((n, c) => n + c.w, 0)).toBeLessThanOrEqual(145)
    }
    expect(at({ ...text, sym: 96 }).map((c) => c.id).join()).toBe('sym,act')
  })
})

import { describe, expect, it } from 'vitest'
import { layoutCols, normalizeWatchlistColumns, type TextWidths, type WatchlistColumnId } from '../src/renderer/src/panels/watchlistLayout'
import { applyEdit, mergeImported, mergeOwn, newListError, renamedTo, withUniqueNames } from '../src/shared/watchlists'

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
    // renamed, it may keep its own name in other letters
    expect(newListError(remote, 'TECH', 'Tech')).toBeNull()
    expect(newListError(remote, 'futures', 'Tech')).toMatch(/“Futures”/)
  })
})

describe('lists shared with other devices', () => {
  const main = list('Main', 'SPY', 'QQQ')

  it('the lists of this computer join the ones of the server by name, the symbols of the server first', () => {
    const merged = mergeOwn([list('Main', 'TLT', 'SPY'), list('Phone', 'GLD')], [main, list('phone', 'SLV'), list('Desk', '/ES')])
    expect(merged).toEqual([list('Main', 'TLT', 'SPY', 'QQQ'), list('Phone', 'GLD', 'SLV'), list('Desk', '/ES')])
    expect(mergeOwn(merged, [main])).toBe(merged)
  })

  it('names the server would refuse, twins but for the case or too long, become names of their own', () => {
    const long = 'x'.repeat(70)
    const fixed = names(withUniqueNames([list('Tech'), list('tech'), list(long, 'A'), list(long, 'B')]))
    expect(fixed).toEqual(['Tech', 'tech (2)', 'x'.repeat(64), `${'x'.repeat(60)} (2)`])
  })

  it('an edit made twice changes nothing the second time', () => {
    const item = list('', 'AAPL').items[0]!
    for (const e of [
      { op: 'add', list: 'Main', item },
      { op: 'add', list: 'Gone', item },
      { op: 'add', list: 'Main', item, above: ['Gone', 'SPY'] },
      { op: 'remove', list: 'Main', symbol: 'SPY' },
      { op: 'move', list: 'Main', symbol: 'SPY', anchor: 'QQQ', after: true },
      { op: 'rename', list: 'Main', to: 'Mine' },
      { op: 'create', list: 'New' },
      { op: 'delete', list: 'Main' },
      { op: 'import', lists: [list('Main', 'IWM')] }
    ] as const) {
      const once = applyEdit([main], e as never)
      expect(once, e.op).not.toEqual([main])
      expect(applyEdit(once, e as never), e.op).toBe(once)
    }
  })

  it('tells a renamed list from a deleted one', () => {
    const before = [main, list('Tech', 'NVDA')]
    expect(renamedTo(before, [main, list('Chips', 'NVDA')], 'Tech')).toBe('Chips')
    expect(renamedTo(before, [main], 'Tech')).toBeUndefined()
    expect(renamedTo(before, [main, list('TECH', 'AMD')], 'Tech')).toBe('TECH')
    // the same symbols in a list that was already there is not the renamed one
    expect(renamedTo([...before, list('Copy', 'NVDA')], [main, list('Copy', 'NVDA')], 'Tech')).toBeUndefined()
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

  it('the name of a stock option is whole beside price and %; a longer name gets what room is left and takes no price away', () => {
    const cols = layoutCols(276, { ...text, sym: 117 })
    expect(cols.map((c) => c.id).join()).toBe('sym,last,pct,act')
    expect(cols[0]!.w).toBeGreaterThanOrEqual(117 + 12)
    for (let w = 145; w <= 900; w++) expect(layoutCols(w, { ...text, sym: 170 }).map((c) => c.id), `at ${w}`).toEqual(layoutCols(w, { ...text, sym: 128 }).map((c) => c.id))
    // 140 + 54 + 59 are needed, and the remove button has 24: 13 px are left
    expect(layoutCols(290, { ...text, sym: 170 }).map((c) => `${c.id} ${c.w}`).join()).toBe('sym 153,last 54,pct 59,act 24')
  })

  const chosen = (w: number, ...ids: WatchlistColumnId[]) => layoutCols(w, text, 6, ids).map((c) => c.id).join()

  it('shows the chosen ones in their own order, and all of them chosen by hand are the default', () => {
    const all = normalizeWatchlistColumns(undefined)
    for (let w = 100; w < 900; w += 7) expect(layoutCols(w, text, 6, all)).toEqual(layoutCols(w, text))
    expect(chosen(500, 'low', 'last')).toBe('sym,last,low,act')
    expect(chosen(500)).toBe('sym,act')
    expect(normalizeWatchlistColumns(['low', 'gone', 'last'])).toEqual(['last', 'low'])
    expect(normalizeWatchlistColumns([])).toEqual([])
    expect(normalizeWatchlistColumns('last')).toEqual(all)
  })

  it('a chosen column shows as soon as there is room, not only in a wide panel', () => {
    expect(chosen(260, 'last', 'pct', 'vol')).toBe('sym,last,pct,vol,act')
    expect(chosen(260, 'last', 'high', 'low')).toBe('sym,last,high,low,act')
  })

  it('too narrow, the chosen ones go in the same order', () => {
    expect(chosen(370, 'last', 'pct', 'bid', 'ask', 'vol')).toBe('sym,last,pct,bid,ask,vol,act')
    expect(chosen(330, 'last', 'pct', 'bid', 'ask', 'vol')).toBe('sym,last,pct,bid,ask,act')
    // the room bid and ask leave is enough for one that went before them
    expect(chosen(260, 'last', 'pct', 'bid', 'ask', 'vol')).toBe('sym,last,pct,vol,act')
    expect(chosen(206, 'last', 'pct', 'bid', 'ask', 'vol')).toBe('sym,last,pct,act')
    // without % the change stays in its place
    expect(chosen(206, 'last', 'chg', 'bid', 'ask')).toBe('sym,last,chg,act')
    // the last one keeps its place beside a slimmer remove button
    expect(chosen(145, 'vol')).toBe('sym,vol,act')
  })
})

describe('a sorted column', () => {
  const text: TextWidths = { sym: 46, last: 42, chg: 36, pct: 47, bid: 42, ask: 42, vol: 42, high: 42, low: 42 }
  it('stays in a panel too narrow for the others, and any width still fits', () => {
    for (const keep of ['vol', 'low', 'chg', 'ask'] as const)
      for (let width = 145; width <= 900; width++) {
        const cols = layoutCols(width, text, 6, undefined, keep)
        expect(cols.map((c) => c.id), `${keep} at ${width}`).toContain(keep)
        expect(cols.reduce((n, c) => n + c.w, 0)).toBeLessThanOrEqual(width)
      }
    expect(layoutCols(260, text, 6, undefined, 'sym')).toEqual(layoutCols(260, text))
  })
})

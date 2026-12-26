import { describe, expect, it } from 'vitest'
import { columnTotal, finder, groupPositions, linesOf, sortPositions, withHeadings, type PositionSort } from '../src/renderer/src/panels/positionList'
import { holdOrder } from '../src/renderer/src/components/heldOrder'
import { POSITION_COLUMNS, type PositionColumnId } from '../src/renderer/src/panels/positionColumns'
import type { Position, Quote } from '../src/shared/types'

const TODAY = '2026-12-11'
const stock = (symbol: string, quantity: number, over: Partial<Position> = {}) =>
  ({ key: symbol, accountNumber: 'A', symbol, instrumentType: 'Equity', underlying: symbol, quantity, multiplier: 1, averageOpenPrice: 100, closePrice: 100, realizedDayGain: 0, createdAt: '2020-01-02', streamerSymbol: symbol, ...over }) as Position
const option = (root: string, rest: string, quantity: number, over: Partial<Position> = {}) =>
  stock(root, quantity, { key: `${root}${rest}`, symbol: `${root.padEnd(6)}${rest}`, instrumentType: 'Equity Option', multiplier: 100, averageOpenPrice: 5, closePrice: 5, streamerSymbol: `.${root}${rest}`, ...over })
const future = (symbol: string, quantity: number) => stock(symbol, quantity, { instrumentType: 'Future', underlying: '/ES', multiplier: 50 })

const at = (price: number, over: Partial<Quote> = {}) => ({ bid: price, ask: price, ...over }) as Quote
const column = (id: PositionColumnId) => POSITION_COLUMNS.find((c) => c.id === id)!
const order = (positions: Position[], sort: PositionSort | undefined, quotes: Record<string, Quote> = {}) => sortPositions(groupPositions(positions), sort, (s) => quotes[s!], TODAY).map((p) => p.key)
const total = (id: PositionColumnId, positions: Position[], quotes: Record<string, Quote>, live = (_: string | undefined) => true) => {
  const { value, waiting } = columnTotal(column(id), positions, (s) => quotes[s!], live, TODAY)
  return { text: column(id).total?.(value), waiting }
}

describe('sorting positions', () => {
  const near = option('AAPL', '261218C00270000', -2)
  const far = option('AAPL', '270115C00290000', 1)
  const all = [stock('TSLA', 5), far, stock('AMD', -3), near, stock('AAPL', 10)]
  const quotes = { TSLA: at(90), AAPL: at(101), AMD: at(90), '.AAPL261218C00270000': at(4), '.AAPL270115C00290000': at(3) }

  it('is A to Z by underlying by itself, and Z to A at the second press', () => {
    expect(order(all, undefined)).toEqual([far.key, near.key, 'AAPL', 'AMD', 'TSLA'])
    expect(order(all, { by: 'symbol', dir: 'asc' })).toEqual([far.key, near.key, 'AAPL', 'AMD', 'TSLA'])
    expect(order(all, { by: 'symbol', dir: 'desc' })).toEqual(['TSLA', 'AMD', far.key, near.key, 'AAPL'])
  })

  it('puts an underlying where its total stands and sorts the positions in it, never pulling them apart', () => {
    // AAPL: +10 +200 -200 = 10; AMD 30; TSLA -50
    expect(order(all, { by: 'open', dir: 'desc' }, quotes)).toEqual(['AMD', near.key, 'AAPL', far.key, 'TSLA'])
    expect(order(all, { by: 'open', dir: 'asc' }, quotes)).toEqual(['TSLA', far.key, 'AAPL', near.key, 'AMD'])
  })

  it('where a column has no total, by the first of its positions, and without a value last both ways', () => {
    expect(order(all, { by: 'dte', dir: 'asc' })).toEqual([near.key, far.key, 'AAPL', 'AMD', 'TSLA'])
    const more = [...all, option('TSLA', '261211C00300000', 1)]
    expect(order(more, { by: 'dte', dir: 'asc' })).toEqual(['TSLA261211C00300000', 'TSLA', near.key, far.key, 'AAPL', 'AMD'])
    expect(order(more, { by: 'dte', dir: 'desc' })).toEqual([far.key, near.key, 'AAPL', 'TSLA261211C00300000', 'TSLA', 'AMD'])
    // no price at all, not even the last close
    const unpriced = all.map((p) => (p.key === 'AMD' ? p : { ...p, closePrice: undefined }))
    expect(order(unpriced, { by: 'open', dir: 'desc' }, { AMD: quotes.AMD })[0]).toBe('AMD')
    expect(order(unpriced, { by: 'open', dir: 'asc' }, { AMD: quotes.AMD })[0]).toBe('AMD')
  })

  it('every column sorts, by the number it shows', () => {
    const greek = { iv: 0.3, delta: 0.5, gamma: 0.02, theta: -0.1, vega: 0.3 }
    const positions = [option('AMD', '261218C00100000', 1), option('TSLA', '270115C00100000', 4, { averageOpenPrice: 6 })]
    const quotes = { '.AMD261218C00100000': at(5.5, greek), '.TSLA270115C00100000': at(9, { ...greek, iv: 0.6 }) }
    for (const { id } of POSITION_COLUMNS) {
      const [most, least] = id === 'theta' ? ['AMD', 'TSLA'] : ['TSLA', 'AMD']
      expect(order(positions, { by: id, dir: 'desc' }, quotes)[0], id).toMatch(most)
      expect(order(positions, { by: id, dir: 'asc' }, quotes)[0], id).toMatch(least)
    }
  })
})

describe('the lines of the list', () => {
  const call = option('AAPL', '261218C00270000', 1)
  const put = option('AAPL', '261218P00270000', 1)
  const keysOf = (positions: Position[]) => {
    const groups = groupPositions(positions)
    return withHeadings(sortPositions(groups, undefined, () => undefined, TODAY), groups, (p) => p.key)
  }
  const show = (keys: string[], positions: Position[], folded: string[] = []) => linesOf(keys, new Map(positions.map((p) => [p.key, p])), folded).map((l) => (l.p ? `${l.leg ? '  ' : ''}${l.key}` : `${l.name} ${l.found}`))

  it('an underlying held in several has a line of its own, and folds into it', () => {
    const held = [stock('AAPL', 1), call, stock('AMD', 1)]
    expect(show(keysOf(held), held)).toEqual(['AAPL 2', '  AAPL', `  ${call.key}`, 'AMD'])
    expect(show(keysOf(held), held, ['AAPL', 'AMD'])).toEqual(['AAPL 2', 'AMD'])
  })

  it('in use, no line comes or goes above another, whatever is opened and closed', () => {
    const before = [stock('AAPL', 1), call, stock('AMD', 1), stock('TSLA', 1), option('TSLA', '261218C00270000', 1)]
    const amd = option('AMD', '261218C00100000', 1)
    // one of two of AAPL is closed and another one opened, and AMD gets a second
    const after = [stock('AAPL', 1), put, stock('AMD', 1), amd, ...before.slice(3)]
    const was = keysOf(before)
    const keys = holdOrder(was, keysOf(after))
    expect(keys.slice(0, was.length)).toEqual(was)
    const all = [...before, ...after]
    expect(show(keys, all)).toEqual([...show(was, before), put.key, 'AMD 1', `  ${amd.key}`])
    // the new one of AAPL is not hidden by the fold of TSLA, which it happens to stand below
    expect(show(keys, all, ['TSLA'])).toContain(put.key)
  })
})

describe('what an underlying adds up to', () => {
  const call = option('AAPL', '261218C00270000', -2)
  const held = [stock('AAPL', 200), call]
  const quotes = { AAPL: at(103), [call.streamerSymbol!]: at(4, { delta: 0.4, gamma: 0.02, theta: -0.1, vega: 0.3 }) }

  it('adds what can be added, and nothing else has a total', () => {
    expect(POSITION_COLUMNS.filter((c) => c.total).map((c) => c.id)).toEqual(['value', 'day', 'open', 'delta', 'gamma', 'theta', 'vega'])
    expect(total('open', held, quotes)).toEqual({ text: '+800.00', waiting: undefined })
    expect(total('day', held, quotes)).toEqual({ text: '+800.00', waiting: undefined })
    expect(total('value', held, quotes)).toEqual({ text: '19,800.00', waiting: undefined })
    expect(total('delta', held, quotes)).toEqual({ text: '120', waiting: undefined })
    // shares have no gamma, theta or vega: the total lacks nothing without them
    expect(total('theta', held, quotes)).toEqual({ text: '20.00', waiting: undefined })
  })

  it('says what it lacks, and still shows what is known', () => {
    expect(total('open', held, { AAPL: at(103) }, (s) => s === 'AAPL')).toEqual({ text: '+600.00', waiting: expect.stringContaining('AAPL 12/18/26 270C') })
    // an older price counts, and is said
    expect(total('open', held, quotes, (s) => s !== 'AAPL')).toEqual({ text: '+800.00', waiting: expect.stringMatching(/AAPL$/) })
    expect(total('open', held.map((p) => ({ ...p, closePrice: undefined })), {}, () => false).text).toBe('—')
    // the contract is not looked up yet: its previous close, 200 dollars away, is not added, and it is not worth 0
    const unknown = [held[0], { ...call, streamerSymbol: undefined, closePrice: 4 }]
    expect(total('open', unknown, { AAPL: at(103) }, (s) => s === 'AAPL')).toEqual({ text: '+600.00', waiting: expect.stringContaining('AAPL 12/18/26 270C') })
    expect(total('value', unknown, { AAPL: at(103) }, (s) => s === 'AAPL')).toEqual({ text: '20,600.00', waiting: expect.stringContaining('AAPL 12/18/26 270C') })
    expect(total('open', [unknown[1]], {}, () => false).text).toBe('—')
    // no price is in the delta of shares
    expect(total('delta', [stock('AAPL', 200)], {}, () => false)).toEqual({ text: '200', waiting: undefined })
    expect(total('delta', held, { ...quotes, [call.streamerSymbol!]: at(4) })).toEqual({ text: '200', waiting: expect.stringContaining('(Delta)') })
    expect(total('open', [stock('AAPL', 200, { averageOpenPrice: undefined })], quotes).waiting).toContain('average cost')
    expect(total('open', [stock('AAPL', 200, { stale: true })], quotes).waiting).toContain('position')
    // a future is not worth its price: nothing is missing from the value beside it
    expect(total('value', [future('/ESH7', 1)], { '/ESH7': at(6800) }).waiting).toBeUndefined()
  })
})

describe('finding positions', () => {
  const positions = [stock('F', 1), stock('FDX', 1), option('FDX', '261218C00270000', 1), option('AAPL', '261218P00270000', 1), option('AAPL', '270115P00250000', 1), future('/ESH7', 1), future('/ESM7', -1)]
  const found = (text: string) => positions.filter(finder(text, positions)).map((p) => p.key)

  it('by the start of a word, any case, all words', () => {
    expect(found('fd')).toEqual(['FDX', 'FDX261218C00270000'])
    expect(found('aapl')).toHaveLength(2)
    expect(found('AAPL 250')).toEqual(['AAPL270115P00250000'])
    expect(found('12/18')).toEqual(['FDX261218C00270000', 'AAPL261218P00270000'])
    expect(found('/es')).toEqual(['/ESH7', '/ESM7'])
    expect(found('esh')).toEqual(['/ESH7'])
    expect(found('zzz')).toEqual([])
  })

  it('a symbol that is held finds that one only', () => {
    expect(found('f')).toEqual(['F'])
  })
})

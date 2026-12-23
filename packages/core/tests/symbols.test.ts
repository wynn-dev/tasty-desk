import { describe, expect, it } from 'vitest'
import { buildOcc, chartStateKey, classifyInput, formatStrike, occToStreamer, optionLabel, parseFutureContract, parseOcc, spell, underlyingSymbol } from '../src/symbols'

describe('OCC symbols', () => {
  it('parses and rebuilds', () => {
    const p = parseOcc('AAPL  230818C00197500')!
    expect(p).toEqual({ root: 'AAPL', expiration: '2023-08-18', type: 'C', strike: 197.5 })
    expect(buildOcc(p)).toBe('AAPL  230818C00197500')
    expect(buildOcc({ root: 'SPXW', expiration: '2022-05-20', type: 'C', strike: 4025 })).toBe('SPXW  220520C04025000')
  })
  it('has one spelling, however many spaces it comes with', () => {
    for (const s of ['AAPL  230818C00197500', 'AAPL 230818C00197500', 'AAPL230818C00197500', ' AAPL   230818C00197500 ']) expect(spell(s)).toBe('AAPL  230818C00197500')
    for (const s of ['AAPL', 'BRK/B', '/ESZ2', './ESZ2 E1AZ2 221205P3720', 'BTC/USD', undefined]) expect(spell(s as string)).toBe(s as string)
  })
  it('converts to dxFeed streamer symbols', () => {
    expect(occToStreamer('AAPL  230818C00197500')).toBe('.AAPL230818C197.5')
    expect(occToStreamer('SPY   221118P00400000')).toBe('.SPY221118P400')
    expect(occToStreamer('XYZ   250117C00000500')).toBe('.XYZ250117C0.5')
    expect(formatStrike(1050.55)).toBe('1050.55')
  })
  it('labels options', () => {
    expect(optionLabel('AAPL  230818C00197500')).toBe('AAPL 08/18 197.5C')
    expect(optionLabel('./ESZ2 E1AZ2 221205P3720')).toBe('ESZ2 12/05 3720P (E1AZ2)')
  })
})

describe('underlying of a symbol', () => {
  it.each([
    ['AAPL  261224C00270000', 'AAPL'],
    ['AAPL1 261224C00270000', 'AAPL'],
    ['BRKB1 261224C00245000', 'BRK/B'],
    ['SPXW  261224P06000000', 'SPX'],
    ['SPXO  261224P06000000', 'SPX'],
    ['SPX   261218P06000000', 'SPX'],
    ['BRK.B 261224C00245000', 'BRK/B'],
    ['BRKB  261224C00245000', 'BRK/B'],
    ['BFB   261224C00245000', 'BF/B'],
    ['BRKA  261224C00245000', 'BRK/A'],
    ['BFA   261224C00245000', 'BF/A'],
    ['BRK.B', 'BRK/B'],
    ['SPX', 'SPX'],
    ['/ES', '/ES'],
    ['./ESZ6 E1AZ6 261205P6720', '/ESZ6'],
    ['/ESZ6', '/ESZ6'],
    ['AAPL', 'AAPL'],
    ['BRK/B', 'BRK/B'],
    ['BTC/USD', 'BTC/USD']
  ])('%s -> %s', (symbol, underlying) => {
    expect(underlyingSymbol(symbol)).toBe(underlying)
  })
})

describe('input classification', () => {
  it.each([
    ['aapl', 'equity'],
    ['BRK/B', 'equity'],
    ['/ES', 'future-product'],
    ['/esz6', 'future'],
    ['/6EZ6', 'future'],
    ['/ZBH27', 'future'],
    ['./ESZ2 E1AZ2 221205P3720', 'future-option'],
    ['AAPL  230818C00197500', 'equity-option'],
    ['BTC/USD', 'crypto']
  ])('%s -> %s', (input, kind) => {
    expect(classifyInput(input).kind).toBe(kind)
  })
  it('parses future contracts', () => {
    expect(parseFutureContract('/ESZ6')).toEqual({ product: 'ES', month: 'Z', year: '6' })
    expect(parseFutureContract('/ES')).toBeNull()
  })
})

it.each([
  [' spy ', 'chart/SPY'],
  ['brk.b', 'chart/BRK/B'],
  ['BRK/B', 'chart/BRK/B'],
  ['aapl230818c00197500', 'chart/AAPL__230818C00197500'],
  ['AAPL  230818C00197500', 'chart/AAPL__230818C00197500'],
  ['/es', 'chart//ES'],
  ['/esz6', 'chart//ESZ6'],
  ['./esz6 e3az6 261218c6000', 'chart/./ESZ6_E3AZ6_261218C6000']
])('shares the desktop chart key for %s', (symbol, key) => {
  expect(chartStateKey(symbol)).toBe(key)
})

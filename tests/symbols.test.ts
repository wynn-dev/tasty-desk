import { describe, expect, it } from 'vitest'
import { buildOcc, classifyInput, formatStrike, occToStreamer, optionLabel, parseFutureContract, parseOcc } from '@shared/symbols'

describe('OCC symbols', () => {
  it('parses and rebuilds', () => {
    const p = parseOcc('AAPL  230818C00197500')!
    expect(p).toEqual({ root: 'AAPL', expiration: '2023-08-18', type: 'C', strike: 197.5 })
    expect(buildOcc(p)).toBe('AAPL  230818C00197500')
    expect(buildOcc({ root: 'SPXW', expiration: '2022-05-20', type: 'C', strike: 4025 })).toBe('SPXW  220520C04025000')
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

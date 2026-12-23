// The vol views and the strip against the simulator's own chains and quotes.
import { TastyApi } from '@tasty-desk/core'
import { buildSurface, chainLevels, enrichChain, expirationKey, expirationKind, expirationViews, ivAtCallDelta, metricsIvFor, resolveSelection, sigmaLabels, toSlices, yearsToExpiry, type Slice } from '@tasty-desk/core/options'
import type { Quote } from '@tasty-desk/core/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { pickExpirations, pickStrikes } from '../../server/src/analytics/surface'
import { MockTransport } from '../../server/src/sim/transport'
import { sampleStrip, tagsMeet } from '../lib/chain'
import { cellSelection, heatDeltas, heatReadout, missingSlice, namedRows } from '../lib/vol'

let sim: MockTransport
let api: TastyApi
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.parse('2026-12-22T14:00:00Z'))
  sim = new MockTransport()
  api = new TastyApi(sim)
})
afterEach(() => void vi.useRealTimers())

const quote = (s: string): Quote => ({ ...sim.market.optionQuote(sim.market.parseOptionStreamer(s)!), ts: Date.now() }) as Quote

async function slicesOf(symbol: string): Promise<Slice[]> {
  const spot = sim.market.equity(symbol).price
  const metrics = (await api.marketMetrics([symbol]))[0]
  return toSlices(
    buildSurface(
      pickExpirations((await api.equityChain(symbol)).expirations, 12).map((e) => {
        const t = yearsToExpiry(e.date, e.settlement)
        const strikes = pickStrikes(e, spot, metricsIvFor(metrics, e.date, e.settlement)!, t, 125)
        return { ...e, kind: expirationKind(e.type), spot, t, strikes: strikes.map((s) => ({ strike: s.strike, call: s.call ? quote(s.call) : undefined, put: s.put ? quote(s.put) : undefined })) }
      })
    )
  )
}

describe('an expiration the surface does not have', () => {
  it('is named, with the one shown instead', async () => {
    const slices = await slicesOf('SPY')
    const all = (await api.equityChain('SPY')).expirations
    const gone = all.find((e) => !slices.some((s) => s.key === expirationKey(e)))!
    const shown = resolveSelection(slices, { expiry: expirationKey(gone) })!.slice
    expect(missingSlice(gone, shown, '2026-12-22')).toMatch(/^No surface for \d\d\/\d\d.*\. Showing \d\d\/\d\d.*\.$/)
    const there = all.find((e) => expirationKey(e) === slices[0].key)!
    expect(missingSlice(there, slices[0], '2026-12-22')).toBeUndefined()
  })

  it('tells the roots and settlements of one date apart', () => {
    const am = { date: '2027-01-15', root: 'SPX', settlement: 'AM' }
    const pm = { date: '2027-01-15', root: 'SPXW', settlement: 'PM' }
    expect(missingSlice(am, pm, '2026-12-24')).toBe('No surface for 01/15 ’27 SPX AM. Showing 01/15 ’27 SPXW PM.')
  })
})

describe('heatmap', () => {
  it('a touched cell stays selected with its own IV, whatever strike is nearest', async () => {
    for (const symbol of ['NVDA', 'SPY'])
      for (const slice of await slicesOf(symbol))
        for (const d of heatDeltas(390)) {
          const cell = ivAtCallDelta(slice, d)
          const sel = cellSelection(slice, d)
          if (!cell) {
            expect(sel).toEqual({ expiry: slice.key, delta: undefined })
            continue
          }
          const point = resolveSelection([slice], sel)!.point
          expect(sel).toEqual({ expiry: slice.key, strike: point!.strike, delta: d })
          expect(heatReadout(slice, point, sel.delta, 390)).toEqual({ delta: d, iv: cell.iv, strike: point!.strike, cell: true })
        }
  })

  it('goes back to the quoted strike when a fold takes the column away', async () => {
    const [slice] = await slicesOf('NVDA')
    const point = slice.pts[0]
    expect(heatDeltas(390)).not.toContain(0.25)
    expect(heatDeltas(232)).toEqual([0.9, 0.7, 0.5, 0.3, 0.1])
    expect(heatReadout(slice, point, 0.25, 390)).toEqual({ delta: point.delta, iv: point.iv, strike: point.strike, cell: false })
  })

  it('names the strike nearest to the cell now, after the price has moved', async () => {
    const [before] = await slicesOf('NVDA')
    const sel = cellSelection(before, 0.4)
    sim.market.equity('NVDA').price -= 5
    const [now] = await slicesOf('NVDA')
    const saved = resolveSelection([now], sel)!.point!
    const read = heatReadout(now, saved, sel.delta, 390)
    expect(saved.strike).toBe(sel.strike)
    expect(read.strike).toBeLessThan(saved.strike)
    // and touching the cell again selects it
    expect(cellSelection(now, 0.4).strike).toBe(read.strike)
  })
})

describe('expiration strip', () => {
  it('shows IV and move for every futures expiration, from its at-the-money call', async () => {
    const chain = enrichChain(await api.futuresChain('ES'), {})
    const spot = (e: { underlyingStreamer?: string }) => sim.market.underlyingByStreamer(e.underlyingStreamer!)!.price
    // nothing quoted yet: it knows what to ask for
    const first = sampleStrip(chain, undefined, spot, () => undefined)
    expect(first.ivs).toEqual({})
    const loaded = new Map(first.symbols.map((s) => [s, s]))
    const s = sampleStrip(chain, undefined, spot, (x) => (loaded.has(x) ? quote(x) : undefined))
    const views = expirationViews(chain, { spot: (e) => s.spots[expirationKey(e)], iv: (e) => s.ivs[expirationKey(e)] })
    expect(views.length).toBeGreaterThan(3)
    for (const v of views) {
      expect(v.iv, v.key).toBeGreaterThan(0)
      expect(v.move, v.key).toBeGreaterThan(0)
    }
  })

  it('asks for no options where the metrics have the IV', async () => {
    const chain = await api.equityChain('SPY')
    const metrics = (await api.marketMetrics(['SPY']))[0]
    expect(sampleStrip(chain, metrics, () => 685, () => undefined).symbols).toEqual([])
  })
})

it("a same-day sigma line on the price's row gets its own place", async () => {
  const chain = await api.equityChain('SPY')
  const metrics = (await api.marketMetrics(['SPY']))[0]
  const view = expirationViews(chain, { metrics, spot: () => 685 })[0]
  const levels = chainLevels(chain.expirations[0].strikes, 685, view.move)!
  const shared = sigmaLabels(levels.sigmas).filter((s) => s.at === levels.spot)
  expect(shared.map((s) => s.name)).toEqual(['−1σ'])
  expect(tagsMeet(shared[0].at * 36 - 0.5, levels.spot * 36)).toBe(true)
  expect(tagsMeet((levels.spot + 1) * 36, levels.spot * 36)).toBe(false)
})

describe('the dates of the heatmap', () => {
  const named = (height: number, selected: number) => Array.from({ length: 12 }, (_, r) => r).filter(namedRows(12, height, selected))

  it('are all named where they fit, and never drawn over each other', () => {
    expect(named(18, 3)).toHaveLength(12)
    const low = named(6, 3)
    expect(low).toContain(3)
    for (let i = 1; i < low.length; i++) expect((low[i] - low[i - 1]) * 6).toBeGreaterThanOrEqual(11)
    // nothing selected in these rows
    expect(named(6, -1)).toContain(0)
  })
})

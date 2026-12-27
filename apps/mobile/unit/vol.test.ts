// The vol views and the strip against the simulator's own chains and quotes.
import { TastyApi } from '@tasty-desk/core'
import { buildSurface, chainLevels, enrichChain, expirationKey, expirationKind, expirationViews, ivAtCallDelta, metricsIvFor, resolveSelection, sigmaLabels, toSlices, yearsToExpiry, type Slice } from '@tasty-desk/core/options'
import type { OptionChain, Quote, VolSurface } from '@tasty-desk/core/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { pickExpirations, pickStrikes } from '../../server/src/analytics/surface'
import { MockTransport } from '../../server/src/sim/transport'
import { sampleStrip } from '../lib/chain'
import { placeNames, rowOf } from '../lib/strikeScale'
import { cellSelection, heatDeltas, heatReadout, missingSlice, namedRows, volDate, volExpiration, volReadout } from '../lib/vol'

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
    const said = missingSlice(gone, shown, '2026-12-22')!
    for (const name of [said.chosen, said.nearest]) expect(name).toMatch(/^[A-Z][a-z]{2} \d+( ’\d\d)?$/)
    expect(said.chosen).not.toBe(said.nearest)
    const there = all.find((e) => expirationKey(e) === slices[0].key)!
    expect(missingSlice(there, slices[0], '2026-12-22')).toBeUndefined()
  })

  it('tells the roots and settlements of one date apart', () => {
    const am = { date: '2027-01-15', root: 'SPX', settlement: 'AM' }
    const pm = { date: '2027-01-15', root: 'SPXW', settlement: 'PM' }
    expect(missingSlice(am, pm, '2026-12-24')).toEqual({ chosen: 'Jan 15 SPX AM', nearest: 'Jan 15 SPXW PM' })
  })
})

describe('where the views open while no expiration is picked', () => {
  const e = (date: string, root = 'SPY') => ({ date, root, strikes: [{}] })
  const chain = { expirations: [e('2026-12-31'), e('2027-01-04'), e('2027-01-05'), e('2027-01-11')] } as unknown as OptionChain
  const [dec31, jan4, jan5, jan11] = chain.expirations
  const surface = (...dates: string[]) => ({ expiries: dates.map((d) => e(d)) }) as unknown as VolSurface
  it('stays where the chain is when the surface has that one, or is not there yet', () => {
    expect(volExpiration(chain, surface('2026-12-31', '2027-01-04'), jan4)).toBe(jan4)
    expect(volExpiration(chain, undefined, jan4)).toBe(jan4)
    expect(volExpiration(chain, null, jan4)).toBe(jan4)
    expect(volExpiration(chain, surface(), jan4)).toBe(jan4)
  })
  it('takes the nearest the surface has', () => {
    expect(volExpiration(chain, surface('2026-12-31', '2027-01-05', '2027-01-11'), jan4)).toBe(jan5)
    expect(volExpiration(chain, surface('2026-12-31', '2027-01-11'), jan4)).toBe(dec31)
    expect(volExpiration(chain, surface('2027-01-11'), jan4)).toBe(jan11)
  })
  it('never takes one the chain does not have', () => {
    expect(volExpiration(chain, surface('2027-01-06'), jan4)).toBe(jan4)
  })
})

describe('what is picked, in words', () => {
  const today = '2026-12-22'
  it('names a strike and gives its figures as the strikes do', async () => {
    const slices = await slicesOf('SPY')
    const slice = slices[2]
    const [low, high] = [slice.pts[2], slice.pts[slice.pts.length - 3]]
    const none = { cell: false }
    const put = volReadout('smile', slices, slice, low, none, today)
    expect(put.name).toBe(`${low.strike} put`)
    expect(put.figures).toMatch(/^\d+\.\d%, delta −0\.\d\d, bid [\d.]+, ask [\d.]+$/)
    const call = volReadout('surface', slices, slice, high, none, today)
    expect(call.name).toBe(`${high.strike} call`)
    expect(call.figures).toBe(`${(high.iv * 100).toFixed(1)}%, delta ${high.delta!.toFixed(2)}, ${volDate(slice.date, today)}`)
    // over a date it is the date that is picked
    for (const view of ['term', 'skew'] as const) expect(volReadout(view, slices, slice, high, none, today).name).toBe(volDate(slice.date, today))
    expect(volReadout('heatmap', slices, slice, undefined, heatReadout(slice, undefined, 0.8, 390), today).name).toBe('20 delta put')
    // nothing quoted there: no figure is made up
    expect(volReadout('smile', slices, slice, undefined, none, today).figures).toBe('–')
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
  const strikes = chain.expirations[0].strikes.map((s) => s.strike).reverse()
  const row = (price: number) => rowOf(strikes, price)! * 36
  // closer than their names are high, and still named apart
  expect(row(685 - view.move!) - row(685 + view.move!)).toBeLessThan(200)
  const names = placeNames([{ y: row(685) - 1, text: '+1σ', up: true }, { y: row(685) + 1, text: '−1σ', up: false }], 15)
  const at = names.map((n) => n.y + (n.up ? -8 : 8))
  expect(names).toHaveLength(2)
  expect(Math.abs(at[0] - at[1])).toBeGreaterThanOrEqual(15)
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

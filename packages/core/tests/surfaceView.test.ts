import { describe, expect, it } from 'vitest'
import {
  axisDomain,
  axisPos,
  axisTicks,
  axisValue,
  bsDelta,
  bsPrice,
  buildSheet,
  buildSurface,
  earningsDays,
  CELL,
  fitSlice,
  fitSvi,
  impliedVol,
  IV_RAMP,
  ivAtCallDelta,
  ivAtStrike,
  ivColor,
  ivRange,
  luminance,
  niceScale,
  pointPos,
  quoteIvs,
  resolveSelection,
  skewByExpiry,
  stableScale,
  SURFACE_FLAG,
  sviVol,
  termStructure,
  timeAtPos,
  timeDomain,
  timePos,
  toSlices,
  unit,
  type Slice,
  type SurfaceInputExpiry
} from '../src/options'

const NOW = 1_800_000_000_000
const S = 100

/** A chain with quotes ±0.5 vol points around `ivOf`, out-of-the-money sides only. */
function chain(date: string, days: number, ivOf: (k: number, t: number) => number, o: { step?: number; half?: number; drop?: (k: number) => boolean; stale?: (k: number) => boolean } = {}): SurfaceInputExpiry {
  const t = days / 365
  const { step = 2.5, half = 8 } = o
  return {
    date,
    dte: Math.round(days),
    t,
    kind: 'W',
    spot: S,
    strikes: Array.from({ length: half * 2 + 1 }, (_, i) => {
      const K = S + (i - half) * step
      const iv = ivOf(K, t)
      const call = K >= S
      const ts = o.stale?.(K) ? NOW - 600_000 : NOW
      const side = (c: boolean) => ({ iv, delta: bsDelta(S, K, t, iv, c), bid: bsPrice(S, K, t, iv - 0.005, c), ask: bsPrice(S, K, t, iv + 0.005, c), ts })
      if (o.drop?.(K)) return { strike: K }
      return K === S ? { strike: K, call: side(true), put: side(false) } : call ? { strike: K, call: side(true) } : { strike: K, put: side(false) }
    })
  }
}
const smile = (k: number) => 0.2 - 0.15 * Math.log(k / S) + 0.4 * Math.log(k / S) ** 2
const build = (...x: SurfaceInputExpiry[]) => toSlices(buildSurface(x, { now: NOW }))

describe('bids and asks in volatility', () => {
  it('inverts Black-Scholes, and refuses prices at or below intrinsic value', () => {
    for (const [K, t, iv, call] of [[100, 0.1, 0.2, true], [80, 1, 0.45, false], [140, 0.5, 0.15, true], [100, 1 / 365, 1.2, false]] as const)
      expect(impliedVol(bsPrice(S, K, t, iv, call), S, K, t, call)).toBeCloseTo(iv, 5)
    expect(impliedVol(0, S, 100, 0.1, true)).toBeUndefined()
    expect(impliedVol(20, S, 80, 0.1, true)).toBeUndefined()
  })
  it('places a quote around the feed IV by its distance from the midpoint, whatever carry the feed used', () => {
    // priced with a forward 3% above spot: inverting the quote alone would be points off
    const q = { iv: 0.2, bid: bsPrice(S, 100, 1, 0.195, true, 0.03), ask: bsPrice(S, 100, 1, 0.205, true, 0.03) }
    const r = quoteIvs(q, S, 100, 1, true)
    expect(Math.abs(impliedVol((q.bid + q.ask) / 2, S, 100, 1, true)! - 0.2)).toBeGreaterThan(0.03)
    expect(r.bid).toBeCloseTo(0.195, 3)
    expect(r.ask).toBeCloseTo(0.205, 3)
  })
  it('gives no bid for a zero bid, none for a crossed or missing quote, none on stale points', () => {
    const at = (o: object) => quoteIvs({ iv: 0.2, ...o }, S, 120, 0.1, true)
    expect(at({ bid: 0, ask: 0.05 }).bid).toBeUndefined()
    expect(at({ bid: 0, ask: 0.05 }).ask).toBeGreaterThan(0.2)
    expect(at({ bid: 0.2, ask: 0.1 })).toEqual({})
    expect(at({})).toEqual({})
    const [s] = build(chain('2027-02-19', 30, smile, { stale: (k) => k === 90 }))
    const p = s.pts.find((x) => x.strike === 90)!
    expect(p.flag).toBe(3)
    expect(p.bid).toBeUndefined()
    const live = s.pts.find((x) => x.strike === 95)!
    expect(live.bid!).toBeCloseTo(live.iv - 0.005, 3)
    expect(live.ask!).toBeCloseTo(live.iv + 0.005, 3)
  })
})

describe('slices keep quoted and unquoted apart', () => {
  it('drops strikes beyond the last quote, keeps holes as interpolated, and leaves unquoted expirations empty', () => {
    const [a, b] = build(
      chain('2027-02-19', 30, smile, { drop: (k) => k < 85 || k === 105 }),
      chain('2027-03-19', 58, smile, { drop: () => true })
    )
    expect(a.pts[0].strike).toBe(85)
    expect(a.pts.find((p) => p.strike === 105)!.flag).toBe(1)
    expect(a.missing).toBe(3)
    expect(ivAtStrike(a, 82)).toBeUndefined()
    expect(ivAtStrike(a, 105)).toMatchObject({ quoted: false, flag: 1 })
    expect(ivAtStrike(a, 95)).toMatchObject({ quoted: true, flag: 0 })
    expect(ivAtStrike(a, 96)).toMatchObject({ quoted: false, flag: 0 })
    expect(b).toMatchObject({ state: 'empty', pts: [], atmIv: undefined })
    expect(termStructure([a, b])[1].iv).toBeUndefined()
    expect(skewByExpiry([a, b])[1].skew).toBeUndefined()
  })
  it('has no live quote left once the surface is stale, and keeps its fit', () => {
    const core = buildSurface([chain('2027-02-19', 30, smile, { drop: (k) => k === 105 })], { now: NOW })
    const [live] = toSlices({ ...core, state: 'live' })
    const [s] = toSlices({ ...core, state: 'stale' })
    expect(live.state).toBe('live')
    expect(s.state).toBe('stale')
    expect(s.pts.map((p) => p.flag)).toEqual(live.pts.map((p) => (p.flag === SURFACE_FLAG.live ? SURFACE_FLAG.stale : p.flag)))
    expect(s.pts.some((p) => p.flag === SURFACE_FLAG.interpolated)).toBe(true)
    expect(termStructure([s])[0].flag).toBe(SURFACE_FLAG.stale)
    expect(fitSlice(s)!.rmse).toBeCloseTo(fitSlice(live)!.rmse, 10)
  })
  it('gives no 25Δ skew when the quotes stop short of 25Δ', () => {
    const [s] = build(chain('2027-02-19', 30, () => 0.2, { step: 1, half: 2 }))
    expect(ivAtCallDelta(s, 0.75)).toBeUndefined()
    expect(skewByExpiry([s])[0].skew).toBeUndefined()
  })
  it('reads puts richer than calls as positive skew', () => {
    const p = skewByExpiry(build(chain('2027-02-19', 30, smile)))[0]
    expect(p.skew!).toBeGreaterThan(0.005)
    expect(p.skew!).toBeCloseTo(p.put! - p.call!, 10)
  })
})

describe('axis mapping', () => {
  const slices = build(chain('2027-01-29', 7, smile, { half: 3 }), chain('2027-03-19', 58, smile))
  it('puts the same option at the same place on every axis, puts left of calls', () => {
    const p = slices[1].pts.find((x) => x.strike === 105)!
    expect(axisValue('strike', p, S)).toBe(105)
    expect(axisValue('moneyness', p, S)).toBeCloseTo(0.05, 12)
    expect(axisValue('delta', p, S)).toBe(p.delta)
    for (const axis of ['strike', 'moneyness', 'delta'] as const) {
      const d = axisDomain(axis, slices)
      const xs = slices[1].pts.map((q) => unit(pointPos(axis, q, S)!, d))
      for (let i = 1; i < xs.length; i++) expect(xs[i]).toBeGreaterThan(xs[i - 1])
      expect(Math.min(...xs)).toBeGreaterThanOrEqual(0)
      expect(Math.max(...xs)).toBeLessThanOrEqual(1)
    }
    expect(axisDomain('strike', slices)).toEqual([80, 120])
  })
  it('spaces deltas by standard deviations and labels round values where they belong', () => {
    expect(axisPos('delta', 0.5)).toBeCloseTo(0, 6)
    expect(axisPos('delta', 0.75)).toBeCloseTo(-axisPos('delta', 0.25), 6)
    expect(axisTicks('delta', [-1, 1.4]).map((t) => t.label)).toEqual(['25Δp', 'ATM', '25Δc', '10Δc'])
    expect(axisTicks('strike', [80, 120], 4).map((t) => [t.pos, t.label])).toEqual([[80, '80'], [90, '90'], [100, '100'], [110, '110'], [120, '120']])
    expect(axisTicks('strike', [674.8, 676.1], 5).every((t) => Number(t.label) === t.pos)).toBe(true)
    expect(axisTicks('moneyness', [-0.1, 0.1], 4).map((t) => t.label)).toEqual(['\u221210%', '\u22125%', 'Spot', '+5%', '+10%'])
  })
  it('puts earnings after the close behind that day\'s expiration, and before the open ahead of it', () => {
    const now = Date.parse('2026-12-22T15:00:00Z')
    const close = (Date.parse('2027-01-29T21:00:00Z') - now) / 86_400_000
    expect(earningsDays('2027-01-29', 'AMC', now)).toBeCloseTo(close, 9)
    expect(earningsDays('2027-01-29', undefined, now)).toBeCloseTo(close, 9)
    expect(earningsDays('2027-01-29', 'BTO', now)).toBeCloseTo(close - 6.5 / 24, 9)
  })
  it('spaces expirations by log time, with an exact inverse', () => {
    expect(timePos(0)).toBe(0)
    for (const d of [0.3, 1, 7, 45, 400]) expect(timeAtPos(timePos(d))).toBeCloseTo(d, 9)
    const dom = timeDomain(slices)
    expect(unit(timePos(slices[0].days), dom)).toBe(0)
    expect(unit(timePos(slices[1].days), dom)).toBe(1)
  })
  it('makes round scales that cover the data, and keeps them while they fit', () => {
    const s = niceScale(0.143, 0.318)
    expect(s.lo).toBeLessThanOrEqual(0.143)
    expect(s.hi).toBeGreaterThanOrEqual(0.318)
    expect(s.ticks).toEqual([0.1, 0.15, 0.2, 0.25, 0.3, 0.35])
    expect(stableScale(s, 0.15, 0.31)).toBe(s)
    expect(stableScale(s, 0.15, 0.36).hi).toBeGreaterThanOrEqual(0.36)
    expect(stableScale(s, 0.2, 0.22)).not.toBe(s)
    expect(niceScale(0.2, 0.2).hi).toBeGreaterThan(0.2)
  })
})

describe('colour mapping', () => {
  it('gets steadily lighter with IV, in near-even steps', () => {
    const L = Array.from({ length: 41 }, (_, i) => Math.cbrt(luminance(ivColor(i / 40))))
    const steps = L.slice(1).map((v, i) => v - L[i])
    expect(Math.min(...steps)).toBeGreaterThan(0)
    expect(Math.max(...steps) / Math.min(...steps)).toBeLessThan(2.2)
  })
  it('stays neutral, clamps, and is visible on the panel at the low end', () => {
    for (const [r, g, b] of IV_RAMP) expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThanOrEqual(16)
    expect(ivColor(-3)).toEqual([...IV_RAMP[0]])
    expect(ivColor(NaN)).toEqual([...IV_RAMP[0]])
    expect(ivColor(9)).toEqual([...IV_RAMP[IV_RAMP.length - 1]])
    const contrast = (luminance(ivColor(0)) + 0.05) / (luminance([17, 17, 17]) + 0.05)
    expect(contrast).toBeGreaterThan(1.3)
  })
})

describe('sheet', () => {
  const flat = (days: number, iv: number, date: string, o = {}) => chain(date, days, () => iv, o)
  /** kinds of the cells that are drawn */
  const drawn = (cells: number[][]) => [...new Set(cells.flat())].filter((c) => c !== CELL.none)
  it('passes through the quoted smiles and is linear in total variance between them', () => {
    const slices = build(flat(20, 0.2, '2027-02-05'), flat(80, 0.3, '2027-04-09'))
    const { nodes, cells } = buildSheet(slices, 10, 4)
    expect(nodes).toHaveLength(5)
    expect(cells).toHaveLength(4)
    expect(drawn(cells)).toEqual([CELL.quoted])
    expect(nodes[0][5].iv).toBeCloseTo(0.2, 6)
    expect(nodes[4][5].iv).toBeCloseTo(0.3, 6)
    const mid = nodes[2][5]
    const d = timeAtPos(mid.pos)
    const w = 0.04 * 20 + ((d - 20) / 60) * (0.09 * 80 - 0.04 * 20)
    expect(mid.iv).toBeCloseTo(Math.sqrt(w / d), 6)
  })
  it('never reaches past the first or last quoted strike of a smile', () => {
    const slices = build(flat(7, 0.2, '2027-01-22', { half: 2 }), chain('2027-04-09', 80, smile))
    const { nodes } = buildSheet(slices)
    const row = nodes[0].map((n) => n.strike)
    expect(Math.min(...row)).toBeCloseTo(95, 6)
    expect(Math.max(...row)).toBeCloseTo(105, 6)
    const [lo, hi] = ivRange(slices)!
    for (const n of nodes[0]) expect(n.iv >= lo - 1e-9 && n.iv <= hi + 1e-9).toBe(true)
  })
  it('draws nothing where only one of two neighbours is quoted', () => {
    const slices = build(flat(20, 0.2, '2027-02-05', { half: 2 }), flat(24, 0.2, '2027-02-09'))
    const { nodes, cells } = buildSheet(slices, 40, 1)
    expect(cells[0][0]).toBe(CELL.none)
    expect(cells[0][39]).toBe(CELL.none)
    expect(cells[0][20]).toBe(CELL.quoted)
    cells[0].forEach((c, j) => {
      const width = (row: number) => nodes[row][j + 1].strike - nodes[row][j].strike
      expect(c === CELL.none).toBe(!(width(0) > 0 && width(1) > 0))
    })
  })
  it('marks the bridge over an unquoted expiration, holes in a smile and stale points', () => {
    const three = build(flat(20, 0.2, '2027-02-05'), flat(50, 0.2, '2027-03-07', { drop: () => true }), flat(80, 0.3, '2027-04-09'))
    expect(drawn(buildSheet(three).cells)).toEqual([CELL.hole])
    const hole = drawn(buildSheet(build(flat(20, 0.2, '2027-02-05', { drop: (k: number) => k === 95 }), flat(80, 0.3, '2027-04-09'))).cells)
    expect(hole).toContain(CELL.hole)
    expect(hole).toContain(CELL.quoted)
    const stale = buildSheet(build(flat(20, 0.2, '2027-02-05', { stale: () => true }), flat(80, 0.3, '2027-04-09'))).cells[0]
    expect(drawn([stale])).toEqual([CELL.stale])
  })
  it('needs two quoted expirations', () => {
    expect(buildSheet(build(flat(20, 0.2, '2027-02-05')))).toEqual({ nodes: [], cells: [] })
  })
})

describe('SVI fit', () => {
  it('recovers a smile made by SVI', () => {
    const p = { a: 0.004, b: 0.09, rho: -0.55, m: 0.02, sigma: 0.12, t: 0.25 }
    const f = fitSvi(Array.from({ length: 25 }, (_, i) => -0.3 + i * 0.025).map((k) => ({ k, iv: sviVol(p, k) })), p.t)!
    expect(f.rmse).toBeLessThan(2e-4)
    expect(sviVol(f, -0.17)).toBeCloseTo(sviVol(p, -0.17), 3)
    expect(Math.abs(f.rho)).toBeLessThanOrEqual(1)
  })
  it('smooths noise instead of chasing it, and stays positive and convex-winged on short smiles', () => {
    const noise = (i: number) => (((i * 7919) % 13) / 13 - 0.5) * 0.01
    const f = fitSvi(Array.from({ length: 21 }, (_, i) => ({ k: (i - 10) * 0.03, iv: 0.25 - 0.2 * (i - 10) * 0.03 + noise(i) })), 0.2)!
    expect(f.rmse).toBeLessThan(0.004)
    const five = fitSvi([-0.015, -0.007, 0, 0.007, 0.015].map((k) => ({ k, iv: 0.15 - 1.2 * k })), 1 / 365)!
    for (let k = -0.015; k <= 0.015; k += 0.001) expect(sviVol(five, k)).toBeGreaterThan(0.1)
  })
  it('uses live quotes only and refuses to fit four points', () => {
    const [s] = build(chain('2027-02-19', 30, (k) => (k === 90 ? 0.9 : smile(k)), { stale: (k) => k === 90 }))
    expect(sviVol(fitSlice(s)!, Math.log(0.9))).toBeCloseTo(smile(90), 2)
    expect(fitSvi([1, 2, 3, 4].map((k) => ({ k: k / 100, iv: 0.2 })), 0.1)).toBeUndefined()
  })
})

describe('selection', () => {
  const slices = build(chain('2027-01-29', 7, smile), chain('2027-02-19', 28, smile), chain('2027-04-16', 84, smile))
  const at = (sel: object, list: Slice[] = slices) => resolveSelection(list, sel)!
  it('defaults to the money about 30 days out, and snaps to quoted strikes', () => {
    expect(at({}).slice.date).toBe('2027-02-19')
    expect(at({}).point!.strike).toBe(100)
    expect(at({ expiry: '2027-04-16|', strike: 111 }).point!.strike).toBe(110)
  })
  it('moves to the nearest expiration when the selected one is gone, and starts over when it expired', () => {
    expect(at({ expiry: '2027-01-15|' }).slice.date).toBe('2027-02-19')
    expect(at({ expiry: '2027-04-09|' }).slice.date).toBe('2027-04-16')
    expect(resolveSelection([], {})).toBeUndefined()
  })
})

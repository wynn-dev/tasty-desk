// The names of the lines in the volatility views, as they are painted from the
// simulator's own surface: every one is there and lies on nothing.
import { TastyApi } from '@tasty-desk/core'
import { buildSurface, expirationKind, metricsIvFor, toSlices, yearsToExpiry, type Slice } from '@tasty-desk/core/options'
import type { Quote } from '@tasty-desk/core/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { pickExpirations, pickStrikes } from '../../server/src/analytics/surface'
import { MockTransport } from '../../server/src/sim/transport'
import { paintSmile, paintTime, plotOf, skewModel, smileModel, termModel, type NamePlaces } from '../app/vol/paint'
import type { SkContext } from '../app/grid/CanvasGrid'
import type { GridPalette } from '../app/grid/textCache'
import { distance, placeName, type Box, type Line } from '../lib/lineNames'

const drawn = vi.hoisted(() => ({ lines: [] as unknown[], names: [] as { t: string; x: number; y: number }[] }))
vi.mock('../app/grid/ink', () => ({
  box() {},
  dot() {},
  ring() {},
  dashed: (p: unknown) => p,
  line: (_c: unknown, x0: number, y0: number, x1: number, y1: number) => void drawn.lines.push([[x0, y0], [x1, y1]]),
  dash: (_c: unknown, x: number, y: number, n: number, up: boolean) => void drawn.lines.push([[x, y], up ? [x, y + n] : [x + n, y]]),
  polyline: (_c: unknown, p: unknown) => void drawn.lines.push(p),
  label: (_c: unknown, t: string, x: number, y: number) => void drawn.names.push({ t, x, y }),
  textWidth: (t: string, size: number) => t.length * size * 0.56
}))
vi.mock('../app/grid/textCache', () => ({}))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.parse('2026-12-22T14:00:00Z'))
})
afterEach(() => void vi.useRealTimers())

const known = new Map<string, Promise<Slice[]>>()
/** A symbol's surface, built once for all its sizes. */
function slicesOf(symbol: string): Promise<Slice[]> {
  if (!known.has(symbol)) known.set(symbol, build(symbol))
  return known.get(symbol)!
}

async function build(symbol: string): Promise<Slice[]> {
  const sim = new MockTransport()
  const api = new TastyApi(sim)
  const quote = (s: string): Quote => ({ ...sim.market.optionQuote(sim.market.parseOptionStreamer(s)!), ts: Date.now() }) as Quote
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

const SIZES = [[402, 470], [334, 420], [466, 300], [480, 420], [270, 380]] as const
const pal = {} as GridPalette
const canvas = {} as SkContext

/** Paints, and says which of these names are missing or lie on a line or on one another. */
function faults(names: string[], paint: (places: NamePlaces) => void, places: NamePlaces = new Map()): string[] {
  drawn.lines = []
  drawn.names = []
  paint(places)
  const boxes = names.map((t) => {
    const n = drawn.names.find((x) => x.t === t)
    return { t, b: n && ({ x: n.x, y: n.y - 5.5, w: t.length * 11 * 0.56, h: 11 } as Box) }
  })
  return boxes.flatMap(({ t, b }, i) => {
    if (!b) return [`${t} missing`]
    const near = Math.min(...(drawn.lines as Line[]).map((l) => distance(l, b)))
    const on = boxes.some((o, k) => k < i && o.b && o.b.x < b.x + b.w && b.x < o.b.x + o.b.w && o.b.y < b.y + b.h && b.y < o.b.y + o.b.h)
    return near < 1.5 || on ? [`${t} ${on ? 'on a name' : `${near} from a line`}`] : []
  })
}

describe('names in the volatility views', () => {
  // a case for each size: all of them in one took seconds on a busy machine
  describe.each(['SPY', 'NVDA', 'AMD', 'MSFT'])('%s', (symbol) => {
    it.each(SIZES)('all there and clear of every line at %i by %i, whatever is picked', async (w, h) => {
      const slices = await slicesOf(symbol)
      const term = termModel(slices, { hv30: 0.153, earnings: { date: '2027-01-28' }, now: Date.now() })!
      const skew = skewModel(slices)!
      expect(slices.length).toBeGreaterThan(1)
      // one map, as a finger drawn across the days has it
      const kept: NamePlaces = new Map()
      for (const s of slices) {
        expect(faults(['Forward', 'At the money', 'HV 30', 'Earnings'], (m) => paintTime(canvas, term, s.key, w, h, pal, m), kept), `term ${s.date}`).toEqual([])
        expect(faults(['Skew', 'Butterfly'], (m) => paintTime(canvas, skew, s.key, w, h, pal, m)), `skew ${s.date}`).toEqual([])
        const smile = smileModel(slices, s, (o) => o.date)!
        expect(smile.others.length).toBeGreaterThan(0)
        for (const pick of [undefined, s.pts[0], s.pts[s.pts.length >> 1], s.pts.at(-1)]) expect(faults([...smile.names, '1σ'], (m) => paintSmile(canvas, smile, pick, w, h, pal, m)), `smile ${s.date} at ${pick?.strike}`).toEqual([])
      }
      expect(plotOf(w, h).x1).toBeLessThan(w)
    })
  })
})

describe('the place of a name', () => {
  const within = { x: 0, y: 0, w: 300, h: 200 }
  const own: Line = [[0, 100], [300, 100]]
  const room = { within, lines: [] as Line[], rules: [] as Line[], names: [] as Box[] }
  it('is over the end of its line, or under it when asked', () => {
    expect(placeName(own, 40, 11, room, 'right')).toEqual({ x: 260, y: 83, w: 40, h: 11 })
    expect(placeName(own, 40, 11, room, 'left', true)).toEqual({ x: 0, y: 106, w: 40, h: 11 })
  })
  it('is nearer to its own line than to any other', () => {
    const other: Line = [[0, 78], [300, 78]]
    const b = placeName(own, 40, 11, { ...room, lines: [other] }, 'right')!
    expect(distance(own, b)).toBeLessThan(distance(other, b))
  })
  it('stays while it is free, and is left out where nothing is', () => {
    const was = { x: 100, y: 83, w: 40, h: 11 }
    expect(placeName(own, 40, 11, room, 'right', false, was)).toBe(was)
    expect(placeName(own, 40, 11, { ...room, rules: [[[120, 0], [120, 200]]] }, 'right', false, was)).not.toBe(was)
    expect(placeName(own, 40, 11, { ...room, within: { ...within, w: 30 } }, 'right')).toBeUndefined()
  })
})

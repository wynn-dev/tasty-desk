import { placeTags } from '../src/core/priceTags.ts'
import { describe, expect, it } from 'vitest'
import { PriceScale, decimalsFor, niceStep } from '../src/core/priceScale.ts'
import { BarSeries, heikinAshi } from '../src/core/series.ts'
import {
  barCloseTime,
  boundaryWeight,
  civilFromDays,
  daysFromCivil,
  FLAG_RTH,
  FLAG_SESSION_START,
  formatCountdown,
  formatTickLabel,
  intervalSeconds,
  parseInterval,
  TimeZone,
  US_EQUITY_SESSION,
  W_DAY,
  W_MONTH,
  W_YEAR
} from '../src/core/time.ts'
import { Kinetic, TimeScale } from '../src/core/timeScale.ts'
import { crispLine } from '../src/render/painter.ts'
import { randomBars } from './helpers.ts'

describe('time', () => {
  it('parses intervals 1s..1M', () => {
    expect(intervalSeconds('1s')).toBe(1)
    expect(intervalSeconds('5m')).toBe(300)
    expect(intervalSeconds('4h')).toBe(14400)
    expect(intervalSeconds('1d')).toBe(86400)
    expect(intervalSeconds('1w')).toBe(604800)
    expect(parseInterval('1M')).toEqual({ count: 1, unit: 'M' })
    expect(() => parseInterval('7x')).toThrow()
  })
  it('civil date round trip', () => {
    const out = new Int32Array(3)
    for (const [y, m, d] of [[1970, 1, 1], [2000, 2, 29], [2026, 12, 21], [1969, 12, 31]] as const) {
      expect(Array.from(civilFromDays(daysFromCivil(y, m, d), out))).toEqual([y, m, d])
    }
  })
  it('New York offsets across DST', () => {
    const tz = new TimeZone('America/New_York')
    expect(tz.offset(Date.UTC(2026, 0, 15, 15) / 1000)).toBe(-5 * 3600)
    expect(tz.offset(Date.UTC(2026, 6, 15, 15) / 1000)).toBe(-4 * 3600)
  })
  it('boundary weights', () => {
    const d = (y: number, m: number, day: number, h = 0, mi = 0) => daysFromCivil(y, m, day) * 86400 + h * 3600 + mi * 60
    expect(boundaryWeight(d(2025, 12, 31, 15), d(2026, 1, 2, 9, 30))).toBe(W_YEAR)
    expect(boundaryWeight(d(2026, 1, 30), d(2026, 2, 2))).toBe(W_MONTH)
    expect(boundaryWeight(d(2026, 2, 2, 15), d(2026, 2, 3, 9))).toBe(W_DAY)
    expect(boundaryWeight(d(2026, 2, 2, 9, 55), d(2026, 2, 2, 10, 0))).toBeGreaterThan(boundaryWeight(d(2026, 2, 2, 10, 0), d(2026, 2, 2, 10, 5)))
    expect(formatTickLabel(d(2026, 2, 2, 10, 5), 4)).toBe('10:05')
    expect(formatTickLabel(d(2026, 2, 2), W_MONTH)).toBe('Feb')
  })
  it('bar close times and countdown', () => {
    const tz = new TimeZone('UTC')
    expect(barCloseTime(1000, parseInterval('5m'), tz)).toBe(1300)
    expect(barCloseTime(daysFromCivil(2026, 1, 1) * 86400, parseInterval('1M'), tz)).toBe(daysFromCivil(2026, 2, 1) * 86400)
    expect(formatCountdown(65)).toBe('01:05')
    expect(formatCountdown(3725)).toBe('1:02:05')
  })
})

describe('BarSeries', () => {
  it('streams: update last, append, merge earlier, track dirtyFrom', () => {
    const s = new BarSeries()
    s.setBars(randomBars(10))
    s.markClean()
    const last = s.bar(9)
    expect(s.update({ ...last, close: 1 })).toBe('update')
    expect(s.dirtyFrom).toBe(9)
    expect(s.update({ ...last, time: last.time + 60 })).toBe('append')
    expect(s.length).toBe(11)
    s.markClean()
    expect(s.update({ ...last, time: s.time[3]! + 30 })).toBe('insert')
    expect(s.dirtyFrom).toBe(4)
    expect(s.length).toBe(12)
    for (let i = 1; i < s.length; i++) expect(s.time[i]!).toBeGreaterThan(s.time[i - 1]!)
  })
  it('grows capacity transparently', () => {
    const s = new BarSeries()
    const bars = randomBars(2000)
    for (const b of bars) s.update(b)
    expect(s.length).toBe(2000)
    expect(s.close[1999]).toBe(bars[1999]!.close)
  })
  it('maps time ↔ index through gaps and into the future', () => {
    const s = new BarSeries()
    s.setBars([0, 60, 120, 3600, 3660].map((t) => ({ time: t, open: 1, high: 1, low: 1, close: 1 })))
    expect(s.timeToIndex(90, 60)).toBe(1.5)
    expect(s.timeToIndex(3660 + 120, 60)).toBe(6)
    expect(s.indexToTime(6, 60)).toBe(3780)
    expect(s.indexToTime(2.5, 60)).toBe(120 + 0.5 * 3480)
  })
  it('session flags (RTH, session start) in New York', () => {
    const s = new BarSeries()
    const open = Date.UTC(2026, 2, 2, 14, 30) / 1000 // 09:30 EST
    s.setBars([open - 3600, open, open + 300, open + 86400].map((t) => ({ time: t, open: 1, high: 1, low: 1, close: 1 })))
    s.computeMeta(new TimeZone('America/New_York'), US_EQUITY_SESSION)
    expect(s.flags[0]! & FLAG_RTH).toBe(0)
    expect(s.flags[1]! & FLAG_RTH).toBe(FLAG_RTH)
    expect(s.flags[0]! & FLAG_SESSION_START).toBe(FLAG_SESSION_START)
    expect(s.flags[2]! & FLAG_SESSION_START).toBe(0)
    expect(s.flags[3]! & FLAG_SESSION_START).toBe(FLAG_SESSION_START)
  })
  it('heikin ashi', () => {
    const s = new BarSeries()
    s.setBars([
      { time: 1, open: 10, high: 12, low: 9, close: 11 },
      { time: 2, open: 11, high: 13, low: 10, close: 12 }
    ])
    const ha = new BarSeries()
    heikinAshi(s, ha, 0)
    expect(ha.close[0]).toBe(10.5)
    expect(ha.open[0]).toBe(10.5)
    expect(ha.open[1]).toBe(10.5)
    expect(ha.close[1]).toBe(11.5)
    expect(ha.high[1]).toBe(13)
  })
})

describe('scales', () => {
  it('price scale modes are invertible', () => {
    const sc = new PriceScale()
    sc.top = 0
    sc.height = 500
    for (const mode of ['normal', 'log', 'percent'] as const) {
      sc.mode = mode
      sc.base = 100
      sc.fit(90, 130)
      expect(sc.fromY(sc.toY(117.5))).toBeCloseTo(117.5, 9)
      expect(sc.toY(130)).toBeLessThan(sc.toY(90))
    }
  })
  it('nice ticks', () => {
    expect(niceStep(0.23)).toBe(0.25)
    expect(niceStep(7)).toBe(10)
    expect(decimalsFor(0.25)).toBe(2)
    expect(decimalsFor(0.01)).toBe(2)
    const sc = new PriceScale()
    sc.height = 400
    sc.min = 101.3
    sc.max = 108.9
    const out = new Float64Array(64)
    const n = sc.ticks(out, 40)
    expect(n).toBeGreaterThan(3)
    expect(out[0]).toBeGreaterThanOrEqual(101.3)
  })
  describe('log ticks', () => {
    const out = new Float64Array(64)
    const labels = (lo: number, hi: number, decimals = 2, height = 300) => {
      const sc = new PriceScale()
      sc.mode = 'log'
      sc.height = height
      sc.min = Math.log10(lo)
      sc.max = Math.log10(hi)
      return [...out.subarray(0, sc.ticks(out, 28))].map((v) => sc.untransform(v).toFixed(decimals))
    }
    it.each([
      ['SPY', 681, 689, 2],
      ['AAPL', 271, 279, 2],
      ['/ES', 6810, 6890, 2],
      ['QQQ', 615, 635, 2],
      ['SPY, a year', 480, 690, 2],
      ['below $1', 0.512, 0.526, 4],
      ['across $1', 0.96, 1.04, 2],
      ['just narrow', 100.5, 140.6, 2],
      ['just wide', 100.5, 140.8, 2]
    ])('%s: at least three different prices, in range and in order', (_, lo, hi, decimals) => {
      const l = labels(lo, hi, decimals)
      expect(l.length).toBeGreaterThanOrEqual(3)
      expect(new Set(l).size).toBe(l.length)
      const p = l.map(Number)
      expect(p).toEqual([...p].sort((a, b) => a - b))
      expect(p[0]).toBeGreaterThanOrEqual(lo)
      expect(p.at(-1)).toBeLessThanOrEqual(hi)
    })
    it('a narrow range has the round steps of a normal scale', () => {
      expect(labels(681, 689, 0)).toEqual(['681', '682', '683', '684', '685', '686', '687', '688', '689'])
    })
    it('an axis with few pixels has one or two, never none', () => {
      for (const [lo, hi] of [[681, 689], [271, 279], [615, 635], [0.512, 0.547], [100.5, 140.6]] as const) {
        const l = labels(lo, hi, 4, 40)
        expect(l.length, `${lo} to ${hi}`).toBeGreaterThanOrEqual(1)
        expect(l.length, `${lo} to ${hi}`).toBeLessThanOrEqual(2)
        expect(new Set(l).size).toBe(l.length)
      }
    })
    it('a wide range is as it was', () => {
      expect(labels(480, 690, 0)).toEqual(['480', '500', '530', '550', '570', '590', '620', '660', '690'])
      expect(labels(5, 500, 1)).toEqual(['6.3', '10.0', '16.0', '25.0', '40.0', '63.0', '100.0', '160.0', '250.0', '400.0'])
    })
  })
  it('time scale zoom keeps the anchor bar under the cursor', () => {
    const ts = new TimeScale()
    ts.width = 1000
    ts.setLastIndex(999)
    const before = ts.indexAt(400)
    ts.zoomAt(400, 1.7)
    expect(ts.indexAt(400)).toBeCloseTo(before, 9)
    expect(ts.barSpacing).toBeCloseTo(7 * 1.7, 9)
  })
  it('follow latest: appends scroll only when following', () => {
    const ts = new TimeScale()
    ts.width = 700
    ts.setLastIndex(99)
    const r = ts.rightIndex
    ts.setLastIndex(100)
    expect(ts.rightIndex).toBe(r + 1)
    ts.scrollBy(300)
    expect(ts.followLatest).toBe(false)
    const r2 = ts.rightIndex
    ts.setLastIndex(101)
    expect(ts.rightIndex).toBe(r2)
  })
  it('a plot too narrow for the right margin still shows the latest bars, and the margin comes back', () => {
    const ts = new TimeScale()
    ts.width = 700
    ts.setLastIndex(999)
    const wide = ts.x(999)
    const range = new Int32Array(2)
    for (const width of [102, 49]) {
      ts.width = width
      expect(ts.x(999)).toBeGreaterThan(width / 2)
      expect(ts.x(999)).toBeLessThan(width)
      expect(ts.visibleRange(range)).toBe(true)
      expect(range[1]! - range[0]!).toBeGreaterThanOrEqual(5)
    }
    // a drag moves at once, from what is shown, also after one that had nowhere to go
    const x = ts.x(999)
    ts.scrollBy(-50)
    ts.scrollBy(6)
    expect(ts.x(999)).toBeCloseTo(x + 6, 6)
    ts.scrollToLatest()
    ts.width = 700
    expect(ts.x(999)).toBeCloseTo(wide, 6)
  })
  it('kinetic scrolling decays', () => {
    const k = new Kinetic()
    for (let t = 0; t <= 50; t += 10) k.sample(t * 2, t)
    expect(k.release(55)).toBe(true)
    let total = 0
    for (let t = 71; t < 3000 && k.active; t += 16) total += k.step(t)
    expect(total).toBeGreaterThan(100)
    expect(k.active).toBe(false)
  })
  it('crisp lines land on device pixels', () => {
    expect(crispLine(10.3, 1, 1)).toBe(10.5) // centre of pixel 10
    expect(crispLine(10.3, 1, 2)).toBe(10.5) // 2 device px wide: edge at 20 device px... centred on boundary 21
    expect(crispLine(10, 1, 2) * 2 % 1).toBe(0)
    expect((crispLine(10.2, 1, 3) * 3) % 1).toBe(0.5)
  })
})

describe('price tags on the axis', () => {
  const tag = (y: number, h = 18) => ({ y, h })
  const clear = (tags: { y: number; h: number }[], tops: (number | null)[]) => {
    const rows = tags.flatMap((t, i) => (tops[i] === null ? [] : [{ top: tops[i]!, end: tops[i]! + t.h }])).sort((a, b) => a.top - b.top)
    for (let i = 1; i < rows.length; i++) expect(rows[i]!.top).toBeGreaterThanOrEqual(rows[i - 1]!.end)
  }
  it('leaves tags with room between them where their prices are', () => {
    expect(placeTags([tag(100), tag(200), tag(150, 30)], 2, 0, 400)).toEqual([91, 191, 141])
  })
  it('makes room around the last price, which keeps its place, in price order', () => {
    const tags = [tag(148), tag(155), tag(150, 30)]
    const tops = placeTags(tags, 2, 0, 400)
    expect(tops).toEqual([123, 171, 141])
    clear(tags, tops)
  })
  it('a tag at the very same price goes above the last price', () => {
    expect(placeTags([tag(150), tag(150, 30)], 1, 0, 400)).toEqual([123, 141])
  })
  it('keeps every tag inside the pane while they fit', () => {
    for (const y of [0, 1, 5, 200, 396, 400]) {
      const tags = [tag(y), tag(Math.min(400, y + 1)), tag(Math.max(0, y - 1)), tag(y, 30)]
      const tops = placeTags(tags, 3, 0, 400)
      clear(tags, tops)
      expect(tops).not.toContain(null)
      expect(Math.min(...tops.map(Number))).toBeGreaterThanOrEqual(0)
      expect(Math.max(...tops.map((t, i) => t! + tags[i]!.h))).toBeLessThanOrEqual(400)
    }
  })
  it('a pane too low for all keeps the last price inside, then the first ones given', () => {
    expect(placeTags([tag(18), tag(19), tag(20, 30)], 2, 0, 40)).toEqual([null, null, 10])
    expect(placeTags([tag(18), tag(19), tag(20, 30)], 2, 0, 50)).toEqual([0, null, 18])
    expect(placeTags([tag(5)], 0, 0, 10)).toEqual([null])
  })
  it('works without a last price, and without tags', () => {
    expect(placeTags([], -1, 0, 400)).toEqual([])
    const tags = [tag(100), tag(100), tag(104)]
    clear(tags, placeTags(tags, -1, 0, 400))
  })
})

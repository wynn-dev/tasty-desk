import { afterEach, describe, expect, it } from 'vitest'
import { ChartEngine } from '../src/chart/chart.ts'
import { CME_SESSION, type SessionSpec, US_EQUITY_SESSION } from '../src/core/time.ts'
import type { Drawing } from '../src/drawings/types.ts'
import { RecordingPainter } from '../src/render/recording.ts'

// The feed stamps the bar of a day, week or month 00:00 UTC of its date.
const at = (date: string) => Date.parse(date.length > 10 ? date : `${date}T00:00:00Z`) / 1000
const bar = (time: number) => ({ time, open: 100, high: 101, low: 99, close: 100, volume: 10 })
const weekdays = (from: string, to: string) => {
  const out: number[] = []
  for (let t = at(from); t <= at(to); t += 86400) if (new Date(t * 1000).getUTCDay() % 6) out.push(t)
  return out
}

function draw(interval: string, times: number[], session: SessionSpec | null = US_EQUITY_SESSION) {
  const chart = new ChartEngine({ interval, session, symbol: 'SPY', now: () => times.at(-1)! * 1000 })
  chart.setBars(times.map(bar))
  chart.resize(1000, 600)
  const p = { background: new RecordingPainter(2), main: new RecordingPainter(2), overlay: new RecordingPainter(2) }
  const render = () => (chart.invalidate(7), chart.render(p))
  render()
  const x = (i: number) => chart.timeScale.x(i)
  /** the date in the crosshair's box at bar `i` */
  const label = (i: number) => {
    chart.handleGesture({ type: 'pointer-move', x: x(i), y: 200, pointer: 'mouse', time: 0 })
    render()
    return p.overlay.texts().find((t) => /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d/.test(t))
  }
  /** the bar a drawing's point is drawn on */
  const drawnOn = (time: number) => chart.timeScale.indexAt(chart.coords.x(time))
  return { chart, p, render, x, label, drawnOn, axis: () => p.background.texts() }
}

const ZONES = [US_EQUITY_SESSION, CME_SESSION, { timeZone: 'Asia/Tokyo' }, { timeZone: 'America/Los_Angeles' }, { timeZone: 'local' }, null]
const TZ = process.env.TZ
afterEach(() => {
  if (TZ === undefined) delete process.env.TZ
  else process.env.TZ = TZ
})

describe('dates of daily, weekly and monthly bars', () => {
  const rows: [string, string, string, string][] = [
    ['1d', '2021-05-07', '2021-05-10', "Mon 10 May '21"],
    ['1d', '2026-12-23', '2026-12-24', "Thu 24 Dec '26"],
    ['1w', '2026-12-14', '2026-12-21', "Mon 21 Dec '26"],
    ['1w', '2026-06-29', '2026-07-06', "Mon 6 Jul '26"],
    ['1M', '2026-11-01', '2026-12-01', "Tue 1 Dec '26"],
    ['1M', '2026-06-01', '2026-07-01', "Wed 1 Jul '26"]
  ]
  for (const [interval, before, date, label] of rows)
    it(`${interval} ${date} is ${label}, for shares, futures and any time zone`, () => {
      for (const tz of ['UTC', 'Asia/Tokyo', 'America/Los_Angeles'])
        for (const session of ZONES) {
          process.env.TZ = tz
          expect(draw(interval, [at(before), at(date)], session).label(1)).toBe(label)
        }
    })

  it('every daily bar over both clock changes and the new year has its own date', () => {
    for (const [from, to] of [['2026-03-02', '2026-03-13'], ['2026-10-28', '2026-11-06'], ['2026-12-28', '2027-01-05']] as const) {
      const days = weekdays(from, to)
      for (const session of [US_EQUITY_SESSION, CME_SESSION]) {
        const c = draw('1d', days, session)
        days.forEach((t, i) => expect(Number(c.label(i)!.split(' ')[1])).toBe(new Date(t * 1000).getUTCDate()))
      }
    }
  })

  it('the axis names a day, month and year under their first bar', () => {
    const c = draw('1d', weekdays('2026-11-30', '2026-12-04'))
    c.chart.timeScale.barSpacing = 80
    c.render()
    expect(c.axis()).toEqual(expect.arrayContaining(['Dec', '2', '3', '4']))
    const w = Array.from(c.chart.series.weight.subarray(0, 5))
    expect(w[1]).toBeGreaterThan(w[2]!)
    const m = draw('1M', ['2026-10-01', '2026-11-02', '2026-12-01', '2027-01-04'].map(at))
    m.chart.timeScale.barSpacing = 80
    m.render()
    expect(m.axis()).toEqual(expect.arrayContaining(['Nov', 'Dec', '2027']))
  })

  it('bars under a day keep the time of their session, also after a change of interval', () => {
    const c = draw('1h', [at('2026-12-23T20:00:00Z'), at('2026-12-24T01:00:00Z')])
    expect(c.label(1)).toBe("Wed 23 Dec '26  20:00")
    c.chart.setInterval('1d')
    c.chart.setBars([at('2026-12-23'), at('2026-12-24')].map(bar))
    expect(c.label(1)).toBe("Thu 24 Dec '26")
    c.chart.setInterval('5m')
    c.chart.setBars([at('2026-07-01T13:25:00Z'), at('2026-07-01T13:30:00Z')].map(bar))
    expect(c.label(1)).toBe("Wed 1 Jul '26  09:30")
  })

  it('the months after the last bar are named too', () => {
    const c = draw('1M', ['2026-11-02', '2026-12-01'].map(at))
    expect([2, 3, 4].map(c.label)).toEqual(["Fri 1 Jan '27", "Mon 1 Feb '27", "Mon 1 Mar '27"])
  })
})

describe('saved drawings stay on their bar', () => {
  it('daily and weekly: on the very bar, over the clock changes', () => {
    const days = weekdays('2026-02-23', '2026-11-13')
    const weeks = days.filter((t) => new Date(t * 1000).getUTCDay() === 1)
    for (const [interval, times] of [['1d', days], ['1w', weeks]] as const)
      for (const session of [US_EQUITY_SESSION, CME_SESSION]) {
        const c = draw(interval, times, session)
        times.forEach((t, i) => expect(c.drawnOn(t)).toBeCloseTo(i, 6))
      }
  })

  // Until 0.2.2 the Mac counted the 1st in the month before, so a month's bar carried its first trading day after the 1st.
  const MONTHS = ['2022-05-02', '2022-06-01', '2022-07-01', '2022-08-01', '2022-09-01', '2022-10-03', '2022-11-01', '2022-12-01']
  const OLD = ['2022-05-02', '2022-06-02', '2022-07-05', '2022-08-02', '2022-09-02', '2022-10-03', '2022-11-02', '2022-12-02']
  it('monthly: a drawing made on an old Mac month bar is on that month', () => {
    const c = draw('1M', MONTHS.map(at))
    OLD.forEach((d, i) => expect(c.drawnOn(at(d))).toBeCloseTo(i, 6))
    MONTHS.forEach((d, i) => expect(c.drawnOn(at(d))).toBeCloseTo(i, 6))
  })
  it('monthly: a drawing made on the iPhone, whose months start on the 1st, is on that month', () => {
    const c = draw('1M', MONTHS.map(at))
    MONTHS.forEach((d, i) => expect(c.drawnOn(at(`${d.slice(0, 7)}-01`))).toBeCloseTo(i, 6))
  })
  it('monthly: a drawing from a shorter interval stays where it was in the month', () => {
    const c = draw('1M', MONTHS.map(at))
    expect(c.drawnOn(at('2022-06-16'))).toBeCloseTo(1.5, 6)
    expect(c.drawnOn(at('2022-08-29'))).toBeCloseTo(3 + 28 / 31, 6)
    let was = -Infinity
    for (let t = at('2022-04-20'); t < at('2023-06-01'); t += 43200) {
      const i = c.drawnOn(t)
      expect(i).toBeGreaterThan(was - 0.01)
      was = i
    }
  })

  it('monthly: a point past the last bar is on the month it was drawn on once that month opens', () => {
    const old = at('2022-12-02') + 2629746 // one bar ahead on an old Mac chart
    const c = draw('1M', MONTHS.map(at))
    const ahead = c.chart.pointAt(c.x(MONTHS.length), 200).time
    for (const t of [old, ahead]) expect(c.drawnOn(t)).toBeCloseTo(MONTHS.length, 6)
    c.chart.updateBar(bar(at('2023-01-03')))
    c.render()
    for (const t of [old, ahead]) expect(c.drawnOn(t)).toBeCloseTo(MONTHS.length, 6)
  })

  it('monthly: showing a drawing does not rewrite its saved times; moving it lands on bars', () => {
    const c = draw('1M', MONTHS.map(at))
    const line: Drawing = { id: 'old', type: 'trend', points: [{ time: at(OLD[1]!), price: 100 }, { time: at(OLD[5]!), price: 100 }] }
    c.chart.setDrawings([line])
    c.render()
    expect(c.chart.getDrawings()).toEqual([line])
    const y = c.chart.mainScale.toY(100)
    const pointer = { pointer: 'mouse' as const, time: 0 }
    c.chart.handleGesture({ type: 'pointer-down', x: c.x(3), y, ...pointer })
    c.chart.handleGesture({ type: 'pointer-move', x: c.x(4), y, ...pointer })
    c.chart.handleGesture({ type: 'pointer-up', x: c.x(4), y, ...pointer })
    expect(c.chart.getDrawings()[0]!.points.map((p) => p.time)).toEqual([at(MONTHS[2]!), at(MONTHS[6]!)])
  })
})

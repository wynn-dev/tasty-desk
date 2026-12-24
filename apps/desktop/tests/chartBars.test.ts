import { describe, expect, it } from 'vitest'
import type { Candle } from '@shared/types'
import { MonthBuilder } from '../src/renderer/src/panels/chart/data'

const at = (date: string) => Date.parse(`${date}T00:00:00Z`) / 1000
const date = (t: number) => new Date(t * 1000).toISOString().slice(0, 10)
const day = (time: number, o: Partial<Candle> = {}): Candle => ({ time, open: 50, high: 51, low: 49, close: 50, volume: 1, ...o })
const weekdays = (from: string, to: string) => {
  const out: Candle[] = []
  for (let t = at(from); t <= at(to); t += 86400) if (new Date(t * 1000).getUTCDay() % 6) out.push(day(t))
  return out
}

describe('monthly bars from daily bars', () => {
  it('the 1st counts in its own month', () => {
    const days = weekdays('2026-09-01', '2026-12-24').map((d) => (/-(10|12)-01$/.test(date(d.time)) ? { ...d, open: 90, high: 100, close: 95, volume: 1000 } : d))
    const months = new MonthBuilder().set(days)
    expect(months.map((m) => date(m.time))).toEqual(['2026-09-01', '2026-10-01', '2026-11-02', '2026-12-01'])
    expect(months.map((m) => m.high)).toEqual([51, 100, 51, 100])
    expect(months.map((m) => m.open)).toEqual([50, 90, 50, 90])
    expect(months.map((m) => m.close)).toEqual([50, 50, 50, 50])
    expect(months.map((m) => m.volume)).toEqual([22, 1021, 21, 1017])
  })

  it('a streamed 1st opens the new month and leaves the old one alone', () => {
    const b = new MonthBuilder()
    b.set(weekdays('2026-11-02', '2026-11-30'))
    expect(b.update([day(at('2026-12-01'), { high: 80 })])).toEqual([day(at('2026-12-01'), { high: 80 })])
  })

  it('futures: a Sunday bar on the 1st, over the clock change, is in the new month', () => {
    const months = new MonthBuilder().set([day(at('2026-10-30')), day(at('2026-11-01'), { low: 10 }), day(at('2026-11-02'))])
    expect(months.map((m) => [date(m.time), m.low])).toEqual([['2026-10-30', 49], ['2026-11-01', 10]])
  })

  it('a first day that arrives after the second changes the month, and does not start another', () => {
    const b = new MonthBuilder()
    b.set(weekdays('2026-11-02', '2026-11-30'))
    const [first] = b.update([day(at('2026-12-02'))])
    const [again, ...more] = b.update([day(at('2026-12-01'), { open: 40, low: 30 })])
    expect(more).toEqual([])
    expect(again).toEqual({ ...first, open: 40, low: 30, volume: 2 })
    // a reload gives the month its first day's time
    expect(b.set([day(at('2026-12-01')), day(at('2026-12-02'))]).map((m) => date(m.time))).toEqual(['2026-12-01'])
  })
})

import { expect, it, vi } from 'vitest'
import { BAR_TEXT, barFit, FLOOR } from '../lib/barFit'
import { connWords } from '../lib/connWords'

vi.mock('../lib/conn', () => ({ conn: { get: () => ({ state: 'ready' }), subscribe: () => () => {} } }))

/** What the interval and Trade, or "Read only", leave of the bar on the folded Duo. */
const FOLDED = 132
const TEXTS = [0.9, 1, 1.15, 1.3]
const price = (last: string) => [`${last} +00.00%`, last, '']
const SIM = ['SIM']
const SANDBOX = ['SANDBOX', 'TEST']
const PUT = 'NVDA 01/15/27 180P'
const LONG = 'GOOGL 12/18/26 1,180P'

const since = new Date(2026, 11, 28, 17, 9).getTime()
const said = (state: 'offline' | 'failed' | 'connecting', at?: number) => {
  const w = connWords({ state, status: undefined } as unknown as Parameters<typeof connWords>[0], at)
  return [w.trouble!, ...(w.short ?? [])]
}

it('writes a short symbol at full size, with the tag beside it', () => {
  const fit = barFit({ name: 'SPY', lines: price('679.01'), tags: SIM, room: FOLDED, text: 1 })
  expect(fit).toMatchObject({ title: 'SPY', line: 0, tag: 'SIM', up: true, size: { title: BAR_TEXT.name, line: BAR_TEXT.price, tag: BAR_TEXT.tag } })
})

it('keeps every name whole with the tag, inside its room and never below the floor', () => {
  const lines = [price('7.20'), price('679.01'), price('6,850.25'), said('offline', since), said('offline'), said('failed'), said('connecting'), ['No quotes', 'Stale']]
  for (const text of TEXTS)
    for (const room of [FOLDED, 160, 220, 500])
      for (const name of ['SPY', '/ESH7', PUT, LONG, 'SPXW 12/28/26 6850P', 'ESH7 03/19/27 6850P (E1AH7)'])
        for (const l of lines)
          for (const tags of [SIM, SANDBOX, undefined]) {
            const fit = barFit({ name, then: '679.01', lines: l, tags, room, text })
            const what = `${name}, ${l[0]}, ${tags?.[0]} at ${text} in ${room}: ${JSON.stringify(fit)}`
            expect(fit.width, what).toBeLessThanOrEqual(room)
            expect(Math.min(fit.size.title, fit.size.line, fit.size.tag), what).toBeGreaterThanOrEqual(FLOOR)
            expect(!!fit.tag, what).toBe(!!tags)
            for (const part of name.split(' ')) expect(`${fit.title} ${fit.date ?? ''}`, what).toContain(part)
          }
})

it('says it shorter only where the words would get too small', () => {
  const at = (name: string, l: string[], tags: string[], text = 1, room = FOLDED) => {
    const fit = barFit({ name, lines: l, tags, room, text })
    return [fit.title, fit.date, l[fit.line], fit.tag].filter((v) => v !== undefined)
  }
  const offline = said('offline', since)
  expect(offline).toEqual(['Offline since 17:09', 'Offline 17:09', '17:09', ''])
  expect(at('SPY', offline, SIM)).toEqual(['SPY', 'Offline since 17:09', 'SIM'])
  // the tag has its place on the second line there
  expect(at(PUT, offline, SIM)).toEqual([PUT, 'Offline 17:09', 'SIM'])
  expect(at(PUT, offline, SIM, 1.3)).toEqual([PUT, 'Offline 17:09', 'SIM'])
  expect(at('AMZN 238.27', offline, SIM)).toEqual(['AMZN 238.27', 'Offline since 17:09', 'SIM'])
  expect(at(PUT, offline, SANDBOX)).toEqual([PUT, 'Offline 17:09', 'TEST'])
  expect(at(PUT, offline, SANDBOX, 1, 500)).toEqual([PUT, 'Offline since 17:09', 'SANDBOX'])
  // the whole contract is always there: its day goes to the second line, the day's change gives way
  expect(at(LONG, price('4.35'), SIM)).toEqual(['GOOGL 1,180P', '12/18/26', '4.35', 'SIM'])
})

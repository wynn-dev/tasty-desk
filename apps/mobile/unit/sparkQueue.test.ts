import { describe, expect, it } from 'vitest'
import { AT_ONCE, nextSparks, REFRESH_MS, RETRY_MS, VISIBLE_MS, type SparkState } from '../lib/sparkQueue'

const LIST = Array.from({ length: 40 }, (_, i) => `S${i}`)
const none = () => ({ wanted: LIST, visible: new Set<string>(), inflight: new Set<string>(), loadedAt: new Map<string, number>(), triedAt: new Map<string, number>() })
const state = (over: Partial<SparkState>): SparkState => ({ ...none(), ...over })
const T = 1_000_000_000

describe('sparklines', () => {
  it('asks for a few at a time, from the top', () => {
    expect(nextSparks(none(), T)).toEqual(LIST.slice(0, AT_ONCE))
    expect(nextSparks(state({ inflight: new Set(LIST.slice(0, AT_ONCE)) }), T)).toEqual([])
  })

  it('asks for the next one as soon as one has come, until every row has its line', () => {
    const s = none()
    let most = 0
    let now = T
    for (let n = 0; n < LIST.length; n++) {
      for (const sym of nextSparks(s, now)) (s.inflight.add(sym), s.triedAt.set(sym, now))
      most = Math.max(most, s.inflight.size)
      const [came] = s.inflight
      s.inflight.delete(came)
      s.loadedAt.set(came, (now += 50))
    }
    expect([...s.loadedAt.keys()]).toEqual(LIST)
    expect(most).toBe(AT_ONCE)
  })

  it('rows on screen come before the rest of the list, scrolled or not', () => {
    const visible = new Set(LIST.slice(20, 28))
    expect(nextSparks(state({ visible }), T)).toEqual(LIST.slice(20, 26))
    const loadedAt = new Map(LIST.slice(20, 26).map((s) => [s, T] as const))
    expect(nextSparks(state({ visible, loadedAt }), T)).toEqual(['S26', 'S27', 'S0', 'S1', 'S2', 'S3'])
  })

  it('a symbol without bars waits its minute, and holds no other back', () => {
    const triedAt = new Map([['S0', T]])
    expect(nextSparks(state({ triedAt }), T + 8000)).not.toContain('S0')
    expect(nextSparks(state({ triedAt }), T + RETRY_MS)[0]).toBe('S0')
  })

  it('advances the settled rows every minute without reloading the other symbols', () => {
    const loadedAt = new Map(LIST.map((s) => [s, T] as const))
    const visible = new Set(['S25', 'S26'])
    expect(nextSparks(state({ loadedAt, visible }), T + VISIBLE_MS - 1)).toEqual([])
    expect(nextSparks(state({ loadedAt, visible }), T + VISIBLE_MS)).toEqual(['S25', 'S26'])
  })

  it('a line is loaded again after 15 minutes', () => {
    const loadedAt = new Map(LIST.map((s) => [s, T] as const))
    expect(nextSparks(state({ loadedAt }), T + REFRESH_MS - 1)).toEqual([])
    expect(nextSparks(state({ loadedAt }), T + REFRESH_MS)).toHaveLength(AT_ONCE)
  })
})

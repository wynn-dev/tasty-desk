import { describe, expect, it } from 'vitest'
import { TAP_SETTLE_MS, tapRule } from '../lib/tap'

const at = () => {
  let t = 1000
  return { rule: tapRule(() => t), later: (ms: number) => void (t += ms) }
}

describe('a tap on a table acts only when it is meant', () => {
  it('a finger that stays where it landed does, a little drift aside', () => {
    const { rule } = at()
    rule.down(100, 200)
    rule.moved(104, 206)
    rule.up()
    expect(rule.deliberate()).toBe(true)
  })

  it('a finger that moved does not, even when it comes back', () => {
    const { rule } = at()
    rule.down(100, 200)
    rule.moved(100, 211)
    rule.moved(100, 200)
    rule.up()
    expect(rule.deliberate()).toBe(false)
    // the next one is judged by itself
    rule.down(100, 200)
    expect(rule.deliberate()).toBe(true)
  })

  it('nor when the list, a swipe or a second finger took it over', () => {
    const { rule } = at()
    rule.down(100, 200)
    rule.scrolled('drag-start')
    expect(rule.deliberate()).toBe(false)
    rule.scrolled('drag-end')
    rule.down(100, 200)
    rule.cancelled()
    rule.up()
    expect(rule.deliberate()).toBe(false)
  })

  it('the tap that stops a coasting list does only that; the next one acts', () => {
    for (const saysSo of [true, false]) {
      const { rule, later } = at()
      rule.down(100, 400)
      rule.scrolled('drag-start')
      rule.scrolled('drag-end')
      rule.scrolled('momentum-start')
      rule.up()
      later(300)
      rule.down(100, 200)
      // iOS tells that the list stopped, or, stopped by a finger, may not
      if (saysSo) rule.scrolled('momentum-end')
      expect(rule.deliberate()).toBe(false)
      rule.up()
      expect(rule.deliberate()).toBe(false)
      later(TAP_SETTLE_MS + 50)
      rule.down(100, 200)
      rule.up()
      expect(rule.deliberate()).toBe(true)
    }
  })

  it('a list that has only just come to rest was still moving for the eye that aimed', () => {
    const { rule, later } = at()
    rule.scrolled('momentum-start')
    rule.scrolled('momentum-end')
    later(TAP_SETTLE_MS - 50)
    rule.down(100, 200)
    expect(rule.deliberate()).toBe(false)
    rule.up()
    later(100)
    rule.down(100, 200)
    expect(rule.deliberate()).toBe(true)
  })

  it("VoiceOver's activation of a button acts, whatever a finger did before", () => {
    const { rule, later } = at()
    rule.down(100, 200)
    rule.scrolled('drag-start')
    rule.cancelled()
    rule.up()
    expect(rule.clicks()).toBe(false)
    later(1000)
    expect(rule.clicks()).toBe(true)
    // a finger that is still down has no click yet
    rule.down(100, 200)
    rule.moved(100, 260)
    later(1000)
    expect(rule.clicks()).toBe(false)
  })
})

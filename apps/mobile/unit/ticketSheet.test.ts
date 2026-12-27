import { describe, expect, it } from 'vitest'
import { sheetRoom } from '../lib/layout'
import { figuresHeight, GAP, graphHeight, PLOT, riskIn } from '../lib/riskFit'
import { BAR_MAX, barText } from '../lib/textScale'
import { cutOff, EDGE, ticketHeights, ticketRoom } from '../lib/ticketSheet'
import { DUO_POSES } from '../lib/testing'

const { closed, iphone, iphoneSide } = DUO_POSES

describe('how tall the ticket is', () => {
  it('opens as tall as what matters most, and can be pulled up for the rest, never into a clock or housing', () => {
    for (const w of [closed, iphone]) {
      const { stops, height } = ticketHeights(w, 330, 0)
      expect(stops).toEqual([330, sheetRoom(w)])
      expect(height).toBe(sheetRoom(w))
    }
  })

  it('shows nothing but Review at its lower edge where it rests: no half of the row after it', () => {
    for (const w of [closed, iphone]) {
      const room = sheetRoom(w)
      expect(ticketHeights(w, 330, 0).spare).toBe(w.insets.bottom)
      // one height, a little taller than what matters most
      expect(ticketHeights(w, room - 10, 0).spare).toBe(w.insets.bottom + 10)
      // above the keyboard Review stands at the foot of the sheet
      expect(ticketHeights(w, 330, 291).spare).toBe(0)
    }
  })

  it('has no half row over a Review that is held at the foot either', () => {
    const rows = [{ top: 0, height: 44 }, { top: 54, height: 80, keep: true }, { top: 54, height: 90 }, { top: 154, height: 44 }]
    expect(cutOff(rows, 170)).toBe(16)
    expect(cutOff(rows, 198)).toBe(0) // whole
    expect(cutOff(rows, 150)).toBe(0) // between two
    expect(cutOff(rows, 100)).toBe(0) // the price stays, cut or not
    expect(cutOff(rows, 140)).toBe(0) // also when only the higher one beside it is cut
  })

  it('has one height where a second is as good as the same', () => {
    const room = sheetRoom(closed)
    for (const needs of [room - 10, room, room + 200]) expect(ticketHeights(closed, needs, 0)).toMatchObject({ stops: [room - 1], height: room, tight: needs > room })
  })

  it('goes back to its lowest height once smaller text gives it two: the only one is none of them', () => {
    for (const w of [closed, iphone]) expect(ticketHeights(w, 330, 0).stops).not.toContain(ticketHeights(w, 900, 0).stops[0])
  })

  it('ends above the keyboard, its last button with it, and leaves its top in the window', () => {
    for (const w of [closed, iphone]) {
      const free = w.height - 291 - (w.hinge ? EDGE : w.insets.top)
      expect(ticketHeights(w, 330, 291)).toMatchObject({ stops: [Math.min(330, free)], height: Math.min(330, free) })
      expect(ticketHeights(w, 900, 291).height).toBe(free)
    }
  })

  it('is the whole of a window too low for a sheet, less the keyboard', () => {
    expect(ticketHeights(iphoneSide, 330, 0)).toMatchObject({ stops: [402], height: 402 })
    expect(ticketHeights(iphoneSide, 330, 200)).toMatchObject({ stops: [402], height: 202 })
  })
})

describe("a spread's risk graph in the ticket", () => {
  it('has the room that is left, and is whole or not there: never cut, which would hide what the order loses', () => {
    for (const text of [0.85, 1, BAR_MAX, 2])
      for (let free = -200; free < 500; free++) {
        const k = barText(text)
        const { plot, figures } = riskIn(free, k, text)
        const takes = figures ? GAP + figuresHeight(text) + graphHeight(plot, k) : 0
        expect(takes, `${free} at ${text}`).toBeLessThanOrEqual(Math.max(0, free))
        expect(plot === 0 || (figures && plot >= 64 && plot <= PLOT)).toBe(true)
      }
    expect(riskIn(400, 1, 1)).toEqual({ plot: PLOT, figures: true })
    // the sentence of an offline phone takes some of it
    expect(riskIn(163, 1, 1)).toEqual({ plot: 88, figures: true })
    // and the figures stay longer than the graph
    expect(riskIn(130, 1, 1)).toEqual({ plot: 0, figures: true })
    expect(riskIn(52, 1, 1)).toEqual({ plot: 0, figures: false })
  })

  it('counts on no more room than the sheet has, with the keyboard up too', () => {
    for (const w of [closed, iphone]) for (const keys of [0, 291]) expect(ticketHeights(w, 2000, keys).height).toBe(ticketRoom(w, keys))
    // on its side the window is all the ticket has, less the home indicator or the keyboard
    expect(ticketRoom(iphoneSide, 0)).toBe(402 - iphoneSide.insets.bottom)
    expect(ticketRoom(iphoneSide, 200)).toBe(202)
  })
})

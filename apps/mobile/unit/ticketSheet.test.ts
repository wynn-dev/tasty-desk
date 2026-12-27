import { describe, expect, it } from 'vitest'
import { sheetRoom } from '../lib/layout'
import { graphHeight, PLOT, plotIn } from '../lib/riskFit'
import { BAR_MAX } from '../lib/textScale'
import { EDGE, ticketHeights, ticketRoom } from '../lib/ticketSheet'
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

  it('has one height where a second is as good as the same', () => {
    const room = sheetRoom(closed)
    for (const needs of [room - 10, room, room + 200]) expect(ticketHeights(closed, needs, 0)).toEqual({ stops: [room], height: room, tight: needs > room })
  })

  it('ends above the keyboard, its last button with it, and leaves its top in the window', () => {
    for (const w of [closed, iphone]) {
      const free = w.height - 291 - (w.hinge ? EDGE : w.insets.top)
      expect(ticketHeights(w, 330, 291)).toEqual({ stops: [Math.min(330, free)], height: Math.min(330, free) })
      expect(ticketHeights(w, 900, 291).height).toBe(free)
    }
  })

  it('is the whole of a window too low for a sheet, less the keyboard', () => {
    expect(ticketHeights(iphoneSide, 330, 0)).toEqual({ stops: [402], height: 402 })
    expect(ticketHeights(iphoneSide, 330, 200)).toEqual({ stops: [402], height: 202 })
  })
})

describe("a spread's risk graph in the ticket", () => {
  it('has the height that is left, and is whole or not there: never cut, which would hide what the order loses', () => {
    for (const k of [0.9, 1, BAR_MAX])
      for (let free = -200; free < 400; free++) {
        const plot = plotIn(free, k)
        expect(graphHeight(plot, k), `${free} at ${k}`).toBeLessThanOrEqual(Math.max(0, free))
        expect(plot === 0 || (plot >= 64 && plot <= PLOT)).toBe(true)
      }
    expect(plotIn(400, 1)).toBe(PLOT)
    // the sentence of an offline phone takes a third of it
    expect(plotIn(110, 1)).toBe(88)
    expect(plotIn(80, 1)).toBe(0)
  })

  it('counts on no more room than the sheet has, with the keyboard up too', () => {
    for (const w of [closed, iphone]) for (const keys of [0, 291]) expect(ticketHeights(w, 2000, keys).height).toBe(ticketRoom(w, keys))
    // on its side the window is all the ticket has, less the home indicator or the keyboard
    expect(ticketRoom(iphoneSide, 0)).toBe(402 - iphoneSide.insets.bottom)
    expect(ticketRoom(iphoneSide, 200)).toBe(202)
  })
})

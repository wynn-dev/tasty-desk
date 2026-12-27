import { describe, expect, it } from 'vitest'
import { sheetRoom } from '../lib/layout'
import { EDGE, ticketHeights } from '../lib/ticketSheet'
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

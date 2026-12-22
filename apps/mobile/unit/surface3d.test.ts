import { describe, expect, it } from 'vitest'
import { BOX, order, projector, START_VIEW, turn } from '../lib/surface3d'

/** Distance from the viewer of a point on the floor, in the projector's own terms. */
const depth = (yaw: number, u: number, v: number) => (u * 2 - 1) * BOX.x * Math.sin(yaw) + (v * 2 - 1) * BOX.y * Math.cos(yaw)

describe('the turning sheet', () => {
  it('draws the far strips first from every side', () => {
    for (let yaw = -3.1; yaw < 3.1; yaw += 0.17) {
      const p = projector({ yaw, pitch: 0.5 }, 400, 400)
      const rows = order(5, p.rowsDown).map((r) => depth(yaw, 0.5, (r + 0.5) / 5))
      const cols = order(5, p.colsDown).map((c) => depth(yaw, (c + 0.5) / 5, 0.5))
      for (const d of [rows, cols]) for (let i = 1; i < d.length; i++) expect(d[i]).toBeLessThanOrEqual(d[i - 1] + 1e-9)
    }
  })

  it('keeps the whole box on the canvas at any angle, on every pose', () => {
    for (const [w, h] of [[402, 560], [466, 420], [951, 480], [611, 520], [669, 260]])
      for (let yaw = -3.1; yaw < 3.2; yaw += 0.2)
        for (const pitch of [0.12, 0.5, 0.9, 1.35]) {
          const p = projector({ yaw, pitch }, w, h)
          for (const u of [0, 1])
            for (const v of [0, 1])
              for (const z of [0, 1]) {
                const [x, y] = p.at(u, v, z)
                expect(x).toBeGreaterThan(0)
                expect(x).toBeLessThan(w)
                expect(y).toBeGreaterThan(0)
                expect(y).toBeLessThan(h)
              }
        }
  })

  it('higher IV is higher on the screen', () => {
    const p = projector(START_VIEW, 400, 400)
    expect(p.at(0.5, 0.5, 1)[1]).toBeLessThan(p.at(0.5, 0.5, 0)[1])
  })

  it('turns with the finger, never under the floor', () => {
    expect(turn(START_VIEW, 40, 0).yaw).toBeGreaterThan(START_VIEW.yaw)
    expect(turn(START_VIEW, 0, 5000).pitch).toBeLessThan(Math.PI / 2)
    expect(turn(START_VIEW, 0, -5000).pitch).toBeGreaterThan(0)
    for (const dx of [-9000, 9000]) expect(Math.abs(turn(START_VIEW, dx, 0).yaw)).toBeLessThanOrEqual(Math.PI)
  })
})

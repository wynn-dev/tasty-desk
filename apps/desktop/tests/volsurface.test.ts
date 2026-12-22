import { describe, expect, it } from 'vitest'
import { DEFAULT_POSE, makeCamera, nearCorner, PITCH_MAX, PITCH_MIN, project, turn, ZOOM_MAX, ZOOM_MIN, zoomBy, type Vec3 } from '../src/renderer/src/panels/volsurface/camera'

const HALF: Vec3 = [1.4, 0.46, 1.05]
const PAD = { left: 52, right: 84, top: 24, bottom: 24 }
const signs = [-1, 1]
const corners: Vec3[] = signs.flatMap((x) => signs.flatMap((y) => signs.map((z): Vec3 => [x * HALF[0], y * HALF[1], z * HALF[2]])))

describe('surface camera', () => {
  it('keeps the whole box inside the view at every angle and shape of panel', () => {
    for (const [w, h] of [[940, 660], [520, 240], [380, 700]])
      for (let yaw = -3; yaw <= 3; yaw += 0.25)
        for (const pitch of [PITCH_MIN, 0.5, 1, PITCH_MAX]) {
          const cam = makeCamera({ yaw, pitch, zoom: 1 }, HALF, w, h, PAD)
          for (const c of corners) {
            const [x, y] = project(cam, c)
            expect(x).toBeGreaterThan(PAD.left - 6)
            expect(x).toBeLessThan(w - PAD.right + 6)
            expect(y).toBeGreaterThan(PAD.top - 6)
            expect(y).toBeLessThan(h - PAD.bottom + 6)
          }
        }
  })
  it('keeps its scale while turning', () => {
    const at = (yaw: number) => makeCamera({ ...DEFAULT_POSE, yaw }, HALF, 900, 600, PAD).scale
    expect(at(1.3)).toBe(at(-0.6))
  })
  it('puts higher vols higher, calls to the right of puts, and near expirations in front', () => {
    const cam = makeCamera(DEFAULT_POSE, HALF, 900, 600, PAD)
    const [x, y, depth] = project(cam, [0, 0, 0])
    expect(project(cam, [0, 0.4, 0])[1]).toBeLessThan(y)
    expect(project(cam, [1, 0, 0])[0]).toBeGreaterThan(x)
    expect(project(cam, [0, 0, 1])[2]).toBeGreaterThan(depth)
  })
  it('finds the floor corner nearest to the eye, so axes stay in front', () => {
    for (let yaw = -3.1; yaw < 3.1; yaw += 0.2) {
      const cam = makeCamera({ yaw, pitch: 0.5, zoom: 1 }, HALF, 900, 600, PAD)
      const near = corners.filter((c) => c[1] < 0).sort((a, b) => project(cam, b)[2] - project(cam, a)[2])[0]
      expect(nearCorner(cam)).toEqual([Math.sign(near[0]), Math.sign(near[2])])
    }
  })
  it('limits pitch and zoom', () => {
    expect(turn(DEFAULT_POSE, 0, 9999).pitch).toBe(PITCH_MAX)
    expect(turn(DEFAULT_POSE, 0, -9999).pitch).toBe(PITCH_MIN)
    expect(Math.abs(turn(DEFAULT_POSE, 5000, 0).yaw)).toBeLessThanOrEqual(Math.PI)
    expect(zoomBy(DEFAULT_POSE, 1e6).zoom).toBe(ZOOM_MAX)
    expect(zoomBy(DEFAULT_POSE, 1e-6).zoom).toBe(ZOOM_MIN)
  })
})

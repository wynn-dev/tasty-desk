// Orbit camera of the 3D view. World: x to the right (puts to calls), y up
// (IV), z towards the viewer. The shader in gl.ts projects the same way.

export type Vec3 = readonly [number, number, number]

export interface Pose {
  yaw: number
  pitch: number
  zoom: number
}

export const DEFAULT_POSE: Pose = { yaw: -0.62, pitch: 0.5, zoom: 1 }
export const PITCH_MIN = 0.06
export const PITCH_MAX = 1.53
export const ZOOM_MIN = 0.6
export const ZOOM_MAX = 6

/** Distance of the eye in world units; large enough for a mild perspective. */
const EYE = 6.5

export interface Camera {
  cosY: number
  sinY: number
  cosP: number
  sinP: number
  /** screen centre and pixels per world unit */
  cx: number
  cy: number
  scale: number
  eye: number
  /** half-diagonal of the scene, for the depth range */
  radius: number
}

/**
 * Camera for a pose in a viewport, with the box (half sizes `half`) inside
 * `pad`. The fit holds for every yaw, so turning never crops or pulses.
 */
export function makeCamera(pose: Pose, half: Vec3, w: number, h: number, pad: { left: number; right: number; top: number; bottom: number }): Camera {
  const cam = { cosY: 1, sinY: 0, cosP: Math.cos(pose.pitch), sinP: Math.sin(pose.pitch), cx: 0, cy: 0, scale: 1, eye: EYE, radius: Math.hypot(...half) }
  let wide = 0
  let up = 0
  let down = 0
  for (let i = 0; i < 24; i++) {
    cam.cosY = Math.cos((i * Math.PI) / 24)
    cam.sinY = Math.sin((i * Math.PI) / 24)
    for (const x of [-half[0], half[0]])
      for (const y of [-half[1], half[1]])
        for (const z of [-half[2], half[2]]) {
          const p = project(cam, [x, y, z])
          wide = Math.max(wide, Math.abs(p[0]))
          up = Math.max(up, -p[1])
          down = Math.max(down, p[1])
        }
  }
  const boxW = Math.max(40, w - pad.left - pad.right)
  // Where that leaves next to nothing, it takes the room of the labels below it.
  const boxH = Math.max(20, Math.min(40, h - pad.top - 8), h - pad.top - pad.bottom)
  const fit = Math.min(boxW / (2 * wide), boxH / (up + down))
  return {
    ...cam,
    cosY: Math.cos(pose.yaw),
    sinY: Math.sin(pose.yaw),
    scale: fit * pose.zoom,
    cx: pad.left + boxW / 2,
    // zoom about the middle of the box
    cy: pad.top + boxH / 2 + (fit * (up - down)) / 2
  }
}

/** Screen x, y in CSS pixels, and depth: larger is nearer to the eye. */
export function project(c: Camera, p: Vec3): [number, number, number] {
  const x = p[0] * c.cosY + p[2] * c.sinY
  const z = -p[0] * c.sinY + p[2] * c.cosY
  const y = p[1] * c.cosP - z * c.sinP
  const depth = p[1] * c.sinP + z * c.cosP
  const w = 1 - depth / c.eye
  return [c.cx + (c.scale * x) / w, c.cy - (c.scale * y) / w, depth]
}

/** The floor corner nearest to the eye, as signs of x and z. The back walls are opposite. */
export const nearCorner = (c: Camera): [number, number] => [c.sinY > 0 ? -1 : 1, c.cosY >= 0 ? 1 : -1]

/** A drag in pixels, applied to a pose. */
export function turn(p: Pose, dx: number, dy: number, perRadian = 160): Pose {
  return { ...p, yaw: wrap(p.yaw + dx / perRadian), pitch: Math.min(PITCH_MAX, Math.max(PITCH_MIN, p.pitch + dy / perRadian)) }
}

export const zoomBy = (p: Pose, factor: number): Pose => ({ ...p, zoom: Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, p.zoom * factor)) })

const wrap = (a: number) => a - 2 * Math.PI * Math.round(a / (2 * Math.PI))

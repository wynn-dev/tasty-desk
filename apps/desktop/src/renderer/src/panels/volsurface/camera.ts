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
 * Camera for a pose in a viewport, with the box (half sizes `half`) fitted
 * inside `pad`. The fit does not depend on the yaw, so turning never pulses.
 */
export function makeCamera(pose: Pose, half: Vec3, w: number, h: number, pad: { x: number; top: number; bottom: number }): Camera {
  const cosP = Math.cos(pose.pitch)
  const sinP = Math.sin(pose.pitch)
  const flat = Math.hypot(half[0], half[2])
  const halfW = flat * 0.98
  const halfH = half[1] * cosP + flat * 0.9 * sinP
  const scale = Math.min(Math.max(40, w - 2 * pad.x) / (2 * halfW), Math.max(40, h - pad.top - pad.bottom) / (2 * halfH)) * pose.zoom
  return {
    cosY: Math.cos(pose.yaw),
    sinY: Math.sin(pose.yaw),
    cosP,
    sinP,
    cx: w / 2,
    cy: pad.top + (h - pad.top - pad.bottom) / 2,
    scale,
    eye: EYE,
    radius: Math.hypot(...half)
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

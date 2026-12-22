// Geometry of the turning volatility sheet: a box seen from outside, turned
// by `yaw` and tilted by `pitch`, with a little perspective. Pure; unit tested.

export interface View {
  /** radians around the vertical axis */
  yaw: number
  /** radians above the horizon */
  pitch: number
}

export const START_VIEW: View = { yaw: -0.62, pitch: 0.42 }
const PITCH: [number, number] = [0.12, 1.35]

/** Half sizes of the floor and the height of the box, in units of the scale. */
export const BOX = { x: 1.3, y: 0.9, z: 0.95 }
const CAMERA = 6.5
/** Room for the scales around the box. */
const MARGIN = { x: 32, y: 16 }

/** Where a finger drag takes the view. */
export function turn(v: View, dx: number, dy: number): View {
  const TAU = Math.PI * 2
  const yaw = (((v.yaw + dx * 0.0075 + Math.PI) % TAU) + TAU) % TAU
  return { yaw: yaw - Math.PI, pitch: Math.min(PITCH[1], Math.max(PITCH[0], v.pitch + dy * 0.006)) }
}

export interface Projector {
  /** u (puts to calls), v (near to far expiration) and z (low to high IV), each 0..1, to the screen */
  at(u: number, v: number, z: number): [number, number]
  /** strips of expirations to draw from the last to the first (they get further away) */
  rowsDown: boolean
  /** columns likewise */
  colsDown: boolean
}

export function projector(view: View, w: number, h: number): Projector {
  const c = Math.cos(view.yaw)
  const s = Math.sin(view.yaw)
  const cp = Math.cos(view.pitch)
  // a tall canvas gets a taller box, so the sheet uses the room
  const tall = BOX.z * Math.min(1.7, Math.max(1, (h / w) * 1.35))
  const sp = Math.sin(view.pitch)
  const f = (ry: number, rz: number) => CAMERA / (CAMERA + ry * cp - rz * sp)
  // Fit the cylinder the box turns in, not the box: turning never changes the size.
  const reach = Math.hypot(BOX.x, BOX.y)
  let wide = 0
  let top = -Infinity
  let bottom = Infinity
  for (let i = 0; i < 24; i++) {
    const a = (i / 24) * Math.PI * 2
    const ry = reach * Math.sin(a)
    for (const rz of [0, tall]) {
      const k = f(ry, rz)
      wide = Math.max(wide, reach * Math.cos(a) * k)
      top = Math.max(top, (ry * sp + rz * cp) * k)
      bottom = Math.min(bottom, (ry * sp + rz * cp) * k)
    }
  }
  const scale = Math.min((w - MARGIN.x * 2) / (2 * wide), (h - MARGIN.y * 2) / (top - bottom))
  const mid = (top + bottom) / 2
  return {
    rowsDown: c >= 0,
    colsDown: s >= 0,
    at(u, v, z) {
      const x = (u * 2 - 1) * BOX.x
      const y = (v * 2 - 1) * BOX.y
      const rx = x * c - y * s
      const ry = x * s + y * c
      const rz = z * tall
      const k = f(ry, rz)
      return [w / 2 + rx * k * scale, h / 2 - ((ry * sp + rz * cp) * k - mid) * scale]
    }
  }
}

/** 0..n-1, or n-1..0 */
export const order = (n: number, down: boolean): number[] => Array.from({ length: n }, (_, i) => (down ? n - 1 - i : i))

// Where the name of a line stands in a drawing: beside its own line, and nearer
// to it than to any other where there is room for that, over no line and no other name. Pure; unit tested.

export type Point = readonly [number, number]
/** `null` breaks the line. */
export type Line = readonly (Point | null)[]
export interface Box {
  x: number
  y: number
  w: number
  h: number
}

/** The least between a name and a line, and what a name that already stands may come down to. */
const CLEAR = 6
const KEPT = 4
/** Tried from the near end of the line, and from its side outwards. */
const ALONG = 10
const GAPS = [6, 9, 13, 18, 24, 31]

/** How far a stretch of a line is from a box; 0 where it touches it. */
function apart([ax, ay]: Point, [bx, by]: Point, b: Box): number {
  // cut the stretch to the box: what is left of it lies inside
  let t0 = 0
  let t1 = 1
  let through = true
  for (const [from, d, lo, hi] of [
    [ax, bx - ax, b.x, b.x + b.w],
    [ay, by - ay, b.y, b.y + b.h]
  ]) {
    if (!d) through &&= from >= lo && from <= hi
    else {
      const [p, q] = [(lo - from) / d, (hi - from) / d]
      t0 = Math.max(t0, Math.min(p, q))
      t1 = Math.min(t1, Math.max(p, q))
    }
  }
  if (through && t0 <= t1) return 0
  const outside = (x: number, y: number) => Math.hypot(Math.max(b.x - x, 0, x - b.x - b.w), Math.max(b.y - y, 0, y - b.y - b.h))
  const long = (bx - ax) ** 2 + (by - ay) ** 2 || 1
  let least = Math.min(outside(ax, ay), outside(bx, by))
  for (const x of [b.x, b.x + b.w])
    for (const y of [b.y, b.y + b.h]) {
      const t = Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / long))
      least = Math.min(least, Math.hypot(ax + t * (bx - ax) - x, ay + t * (by - ay) - y))
    }
  return least
}

export function distance(line: Line, b: Box): number {
  let least = Infinity
  for (let i = 0; i < line.length; i++) {
    const [p, q] = [line[i], line[i + 1]]
    if (p) least = Math.min(least, apart(p, q ?? p, b))
  }
  return least
}

const meet = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

export interface Room {
  /** what the name must stay inside */
  within: Box
  /** the other lines that have a name or could be taken for its own */
  lines: readonly Line[]
  /** lines of the drawing itself: a scale's, what is picked */
  rules: readonly Line[]
  names: readonly Box[]
}

/** Points along a line, from one of its ends. */
function along(line: Line, from: 'left' | 'right'): Point[] {
  const all = line.filter((p) => p !== null)
  if (from === 'right') all.reverse()
  const out: Point[] = all.slice(0, 1)
  for (let i = 1; i < all.length; i++) {
    const [a, b] = [all[i - 1], all[i]]
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / ALONG))
    for (let k = 1; k <= n; k++) out.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n])
  }
  return out
}

/** The place of a name `w` by `h`: as near the end `from` as there is room, over its line first unless `under`. `was`: where it stands now, which it keeps while that is free. Undefined without room. */
export function placeName(line: Line, w: number, h: number, room: Room, from: 'left' | 'right', under = false, was?: Box): Box | undefined {
  const { within } = room
  const free = (b: Box, clear: number, nearest: boolean) => {
    if (b.x < within.x || b.y < within.y || b.x + b.w > within.x + within.w || b.y + b.h > within.y + within.h) return false
    if (room.names.some((n) => meet(n, b)) || room.rules.some((r) => distance(r, b) < 2)) return false
    const own = distance(line, b)
    return own >= clear && own <= GAPS[GAPS.length - 1] && room.lines.every((l) => distance(l, b) >= (nearest ? Math.max(clear, own + 1) : clear))
  }
  const ends = along(line, from)
  // where the lines run close together, clear of them all is all there is
  for (const nearest of [true, false]) {
    if (was && was.w === w && free(was, KEPT, nearest)) return was
    for (const gap of GAPS)
      for (const [px, py] of ends)
        for (const down of [under, !under])
          // the end of the name at the line's, its middle, and all of it past the point
          for (const x of from === 'right' ? [px - w, px - w / 2, px + gap] : [px, px - w / 2, px - gap - w]) {
            const at = { x: Math.max(within.x, Math.min(within.x + within.w - w, x)), y: down ? py + gap : py - gap - h, w, h }
            if (free(at, CLEAR, nearest)) return at
          }
  }
  return undefined
}

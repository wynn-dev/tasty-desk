// What a finger on the glass bar's symbol does: across it, the next in the list
// or the one before; up from it, the quote. A finger that does neither stays a
// tap. The interval needs nothing of ours: a menu of the system's opens under a
// finger that stays, and takes what it slides to. Pure; unit tested.

/** Points before a finger is dragging. */
const START = 12
/** A flick is one symbol, however hard. A finger still sliding after this long, and this far, runs through the list. */
const FLICK = { ms: 350, points: 100 }
/** Points for each symbol from there. */
const STEP = 40
/** Points up before it counts as a pull. */
const PULL = 28

export interface BarDragTo {
  /** the finger is a drag's: no button under it is tapped */
  claim(): void
  /** symbols from the one the drag began on; positive is further down the list */
  step(n: number): void
  pull(): void
  /** the finger left a drag across. `kept`: no when iOS took it away. */
  done(kept: boolean): void
}

/** `until`: where the symbol's part of the bar ends. */
export function barDrag(until: () => number, to: BarDragTo) {
  let doing: 'waiting' | 'step' | null = null
  let from = { x: 0, y: 0 }
  let last = 0
  let began = 0
  return {
    down(x: number, y: number) {
      from = { x, y }
      last = 0
      doing = x < until() ? 'waiting' : null
    },
    moved(x: number, y: number) {
      const [dx, dy] = [x - from.x, y - from.y]
      if (doing === 'waiting' && Math.hypot(dx, dy) >= START) {
        if (Math.abs(dx) > Math.abs(dy)) {
          doing = 'step'
          began = Date.now()
          to.claim()
        } else if (dy > 0) doing = null
        else if (-dy >= PULL) {
          doing = null
          to.claim()
          to.pull()
        }
      }
      if (doing !== 'step') return
      const run = Date.now() - began < FLICK.ms ? 0 : Math.max(0, Math.ceil((Math.abs(dx) - FLICK.points) / STEP))
      const n = Math.abs(dx) < START ? 0 : (dx < 0 ? 1 : -1) * (1 + run)
      if (n !== last) to.step((last = n))
    },
    up(kept: boolean) {
      if (doing === 'step') to.done(kept)
      doing = null
    }
  }
}

/** The symbol `n` places on in a list, no further than its ends. One that is not in it starts before the first. */
export function along<T extends { symbol: string }>(list: readonly T[], symbol: string, n: number): T | undefined {
  const at = list.findIndex((i) => i.symbol === symbol)
  if (at < 0) return n > 0 ? list[Math.min(list.length, n) - 1] : undefined
  return list[Math.max(0, Math.min(list.length - 1, at + n))]
}

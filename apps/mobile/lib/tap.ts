// When a finger on a table of prices means it. A tap there stages a leg or
// picks a symbol, so only a deliberate one acts: a finger that stayed where it
// landed, on a list that stood still. Pure; unit tested.

/** Points a finger may drift and still be tapping. */
export const TAP_DRIFT = 10
/** A click this long after the last touch is not that touch's. */
const CLICK_MS = 700
/** A list that stopped this recently was still moving for the eye that aimed at it. */
export const TAP_SETTLE_MS = 150

export interface TapRule {
  /** the list's own scroll events: 'momentum-start' is it coasting after a fling */
  scrolled(phase: string): void
  down(x: number, y: number): void
  moved(x: number, y: number): void
  up(): void
  /** the list, or a swipe on a row, took the finger over */
  cancelled(): void
  /** was the last touch, or is the one still down, a deliberate tap? */
  deliberate(): boolean
  /** the same for a button's click, which VoiceOver sends without any touch */
  clicks(): boolean
}

export function tapRule(now: () => number): TapRule {
  let coasting = false
  let stopping = false
  let stoppedAt = -Infinity
  let from = { x: 0, y: 0 }
  let ok = true
  let endedAt = -Infinity
  const stopped = () => {
    if (coasting) stoppedAt = now()
    coasting = false
  }
  return {
    scrolled(phase) {
      if (phase === 'momentum-start') coasting = true
      else if (phase === 'momentum-end' || phase === 'drag-start') stopped()
      // a list that starts moving under a finger has taken it over
      if (phase === 'drag-start') ok = false
    },
    down(x, y) {
      endedAt = Infinity
      from = { x, y }
      stopping = coasting
      // the touch that stops a coasting list does only that
      ok = !coasting && now() - stoppedAt >= TAP_SETTLE_MS
    },
    moved(x, y) {
      if (Math.hypot(x - from.x, y - from.y) > TAP_DRIFT) ok = false
    },
    up() {
      if (stopping) stopped()
      stopping = false
      endedAt = now()
    },
    cancelled() {
      ok = false
      endedAt = now()
    },
    deliberate: () => ok,
    clicks: () => ok || now() - endedAt > CLICK_MS
  }
}

// What a line under the finger feels like: a tick at each round price it
// passes, and a firmer one where it meets the last price.
import { niceStep } from '@tasty-desk/charts'
import { haptic } from './haptics'

/** Never more than one tick in this time, however fast the finger. */
const APART_MS = 40

/** Ticks no closer together than APART_MS. */
export function ticker(now: () => number = Date.now) {
  let at = -Infinity
  return () => {
    const t = now()
    if (t - at < APART_MS) return
    at = t
    haptic.select()
  }
}

/** One line at a time. `moved` on every price it is dragged to, `end` when it is let go. */
export function dragFeel(now: () => number = Date.now) {
  const tick = ticker(now)
  let was: number | undefined
  let step = 1
  return {
    moved(price: number, last: number | undefined) {
      const from = was
      was = price
      if (from === undefined) {
        step = niceStep(price * 0.005)
        return
      }
      if (from === price) return
      if (last !== undefined && (from - last) * (price - last) <= 0 && from !== last) haptic.tap('rigid')
      else if (Math.floor(from / step + 1e-9) !== Math.floor(price / step + 1e-9)) tick()
    },
    end() {
      was = undefined
    }
  }
}

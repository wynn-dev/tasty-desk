import type { Candle } from '@tasty-desk/core/types'

/** Puts streamed bars in their places: nearly always the last one, or the next. */
export function mergeBars(bars: Candle[], next: readonly Candle[]) {
  for (const b of next) {
    let at = bars.length
    while (at > 0 && bars[at - 1].time >= b.time) at--
    bars.splice(at, bars[at]?.time === b.time ? 1 : 0, b)
  }
}

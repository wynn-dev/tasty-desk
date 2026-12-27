import type { Candle } from '@tasty-desk/core/types'

/** One point per minute across a 92-point sparkline. Times are UTC minutes.
 * Keep gaps, including different session starts, rather than lining up the
 * last N trades and pretending they happened at the same time. */
export const MINUTES = 92
export interface MinuteLine {
  start: number
  line: number[]
  gaps: number[]
}

export function minuteLine(bars: Pick<Candle, 'time' | 'close'>[]): MinuteLine {
  const end = Math.floor((bars.at(-1)?.time ?? 0) / 60)
  const start = end - MINUTES + 1
  const line: number[] = []
  const gaps: number[] = []
  for (const bar of bars.slice(-MINUTES)) {
    const index = Math.floor(bar.time / 60) - start
    if (index < 0 || !Number.isFinite(bar.close)) continue
    while (line.length < index) {
      gaps.push(line.length)
      line.push(0)
    }
    line[index] = bar.close
  }
  return { start, line, gaps }
}

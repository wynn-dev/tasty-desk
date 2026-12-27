// Where a chart is scrolled to. New bars for it (coming back to the app, a
// reconnect) leave it there, and so does another chart taking its place (full
// screen, the Duo folded or opened). It is kept as a time: the bars' places in
// the list change with every snapshot.
import type { Bar, ChartEngine } from '@tasty-desk/charts'

interface Place {
  /** of the bar at the right edge, and how far past it the edge is, in bars */
  time: number
  past: number
  spacing: number
}

/** The last chart shown, if it was scrolled back when it went. */
let left: { key: string; place?: Place } | undefined
/** The charts on the screen: on the way from one tab to another the next one can open before the last one goes. */
const open = new Set<{ key: string; place(): Place | undefined }>()

/** Undefined at the latest bar: that chart follows it. */
function placeOf({ series, timeScale }: ChartEngine): Place | undefined {
  if (!series.length || timeScale.followLatest) return undefined
  const i = Math.max(0, Math.min(series.length - 1, Math.floor(timeScale.rightIndex)))
  return { time: series.time[i]!, past: timeScale.rightIndex - i, spacing: timeScale.barSpacing }
}

function goTo(engine: ChartEngine, place: Place) {
  const { series, timeScale } = engine
  // nothing waits to scroll it to the latest, and the time scale has counted the bars
  engine.showLast(0)
  engine.frame()
  timeScale.barSpacing = place.spacing
  timeScale.rightIndex = series.lowerBound(place.time) + place.past
  timeScale.followLatest = timeScale.rightIndex >= series.length - 1
}

/** `key`: the symbol and interval. `count`: how many of the latest bars a chart opens with. */
export function chartView(engine: ChartEngine, key: string, count: number) {
  /** where to go once the bars reach back that far: the phone keeps only the last ones */
  let back: Place | undefined
  /** opened with a place to take over, also that of the latest bar */
  let taken = false
  const me = { key, place: () => placeOf(engine) ?? back }
  return {
    open() {
      const other = [...open].findLast((v) => v.key === key)
      const from = other ? { place: other.place() } : left?.key === key ? left : undefined
      back = from?.place
      taken = !!from
      open.add(me)
    },
    setBars(bars: readonly Bar[]) {
      const place = taken ? back : (placeOf(engine) ?? back)
      taken = false
      engine.setBars(bars)
      const reached = !!place && !!bars.length && bars[0]!.time <= place.time
      back = reached ? undefined : place
      if (reached) goTo(engine, place)
      else {
        // a saved look may say it was scrolled: that was among other bars
        engine.scrollToLatest()
        engine.showLast(count)
      }
    },
    close() {
      open.delete(me)
      left = { key, place: me.place() }
    }
  }
}

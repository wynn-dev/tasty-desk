import type { ChartEngine, SharedCrosshair } from '@tasty-desk/charts'

// Charts in this window with the same link colour and symbol show one crosshair: the one under the pointer.
const groups = new Map<string, Set<ChartEngine>>()

/** Puts a chart in its group. `show` tells the others where its crosshair is (null: gone). */
export function shareCrosshair(group: string, chart: ChartEngine) {
  let charts = groups.get(group)
  if (!charts) groups.set(group, (charts = new Set()))
  charts.add(chart)
  const show = (at: SharedCrosshair | null) => {
    for (const c of charts) if (c !== chart) c.setSharedCrosshair(at)
  }
  const leave = () => {
    show(null)
    chart.setSharedCrosshair(null)
    charts.delete(chart)
    if (!charts.size) groups.delete(group)
  }
  return { show, leave }
}

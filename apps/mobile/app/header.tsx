// The navigation bar every tab has: the system's, with the content beneath it.
import { Stack } from 'one'
import { useEffect, useState, type ComponentProps, type ReactNode } from 'react'
import { chartHere } from '../lib/chartHere'
import { haptic } from '../lib/haptics'
import { ui } from '../lib/state'
import { useStore } from '../lib/store'
import { useRail } from './Page'
import { windowShape } from './reserve'

/** One tab's own stack of screens: its folder in routes/(tabs). */
export const TabStack = ({ children }: { children: ReactNode }) => (
  <Stack screenOptions={{ headerTransparent: true, headerBackButtonDisplayMode: 'minimal', headerTitleAlign: 'left' }}>{children}</Stack>
)

/**
 * A tab's title, where the tabs are at the bottom. Beside a rail (the Duo) and
 * under an iPad's tabs it would take a row of its own above the content, where
 * the selected tab says the same: none there. That orders are not real money is
 * said in the bar above the tabs. It is a tab's first screen, so there is never
 * a way back: a test build's link leaves a button.
 */
export function useTitle(title: string) {
  const rail = useRail()
  const above = useStore(windowShape, (w) => w?.horizontal === 'regular')
  return { title: rail || above ? '' : title, headerBackVisible: false }
}

type Options = NonNullable<ComponentProps<typeof Stack.Screen>['options']>

/** The chart's own buttons, where one is up. */
export function useChartItems() {
  const chart = useStore(chartHere)
  return chart
    ? [
        { type: 'button' as const, label: 'Indicators', identifier: 'chart-indicators', icon: { type: 'sfSymbol' as const, name: 'function' as const }, onClick: chart.openIndicators },
        { type: 'button' as const, label: chart.drawing ? 'Stop drawing' : 'Draw', identifier: 'chart-draw', selected: chart.drawing, icon: { type: 'sfSymbol' as const, name: 'pencil.and.scribble' as const }, onClick: chart.draw }
      ]
    : []
}

const none = () => []

/**
 * What a screen of a tab puts in its navigation bar. While a chart has the full
 * screen that is on every tab the chart's buttons, and with them the way out:
 * no one has to know that a double tap leaves it too. It stands where it moves
 * neither of the two: under them in a rail, else before them.
 */
export function BarItems({ options }: { options?: Options }) {
  // a title of ours that comes in the same moment as its bar is drawn but never put into it
  const [up, setUp] = useState(false)
  useEffect(() => {
    const t = setTimeout(() => setUp(true), 50)
    return () => clearTimeout(t)
  }, [])
  const early = !up && typeof (options as { headerTitle?: unknown } | undefined)?.headerTitle === 'function'
  const full = useStore(ui, (s) => s.chartFullscreen)
  const chart = useChartItems()
  const rail = useRail()
  const leave = {
    type: 'button' as const,
    label: 'Leave full screen',
    identifier: 'chart-full-leave',
    icon: { type: 'sfSymbol' as const, name: 'arrow.down.right.and.arrow.up.left' as const },
    onClick: () => {
      haptic.tap('light')
      ui.set((s) => ({ ...s, chartFullscreen: false }))
    }
  }
  return (
    <Stack.Screen
      options={{
        headerTitle: undefined,
        unstable_headerLeftItems: none,
        unstable_headerRightItems: none,
        ...options,
        ...(early ? { headerTitle: '' } : null),
        // each of them said every time: what is left out would stay as it was
        ...(full ? { headerTitle: '', unstable_headerLeftItems: none, unstable_headerRightItems: () => (rail ? [...chart, leave] : [leave, ...chart]) } : null)
      }}
    />
  )
}

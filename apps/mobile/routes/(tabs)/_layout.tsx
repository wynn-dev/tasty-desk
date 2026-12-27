// The system's tabs, from the one table in lib/nav.ts, and the bar above them.
import '../../app/boot'
import { Tabs, usePathname, useRouter } from 'one'
import { useEffect, useRef } from 'react'
import { useBarUp } from '../../app/barUp'
import { windowShape } from '../../app/reserve'
import { SymbolBar } from '../../app/SymbolBar'
import { useDark } from '../../app/theme'
import { barInColumn } from '../../lib/layout'
import { orderToShow, pathOf, stood, tabAt, TABS } from '../../lib/nav'
import { ui } from '../../lib/state'
import { useStore } from '../../lib/store'

/** `ui.tab` and the router say the same: whichever changes takes the other along. */
function useTabFollows() {
  const router = useRouter()
  const path = usePathname()
  const tab = useStore(ui, (s) => s.tab)
  const at = tabAt(path)
  const now = useRef(at)
  now.current = at
  useEffect(() => {
    if (at) ui.set((s) => (s.tab === at ? s : { ...s, tab: at, chartFullscreen: false }))
  }, [at])
  useEffect(() => {
    if (at) stood.set(path)
  }, [at, path])
  const first = useRef(true)
  useEffect(() => {
    // it opened on this one (routes/index.tsx)
    if (first.current) return void (first.current = false)
    if (now.current && now.current !== tab) router.navigate(pathOf(tab))
  }, [tab])
  // an order a notice named is on Portfolio itself, not on a screen pushed over it
  const order = useStore(orderToShow)
  useEffect(() => {
    if (order && now.current === 'portfolio' && path !== pathOf('portfolio')) router.navigate(pathOf('portfolio'))
  }, [order])
}

export default function TabsLayout() {
  useTabFollows()
  const full = useStore(ui, (s) => s.chartFullscreen)
  const dark = useDark()
  // beside a list it stands in the chart's column (Desk)
  const across = useStore(windowShape, (w) => !w || !barInColumn(w))
  const bar = useBarUp() && across
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarHidden: full,
        tabBarMinimizeBehavior: 'none',
        // the amber for words: the bright one is too weak on white
        tabBarActiveTintColor: dark ? '#e8a93a' : '#8f5e07',
        tabBarBottomAccessory: bar ? () => <SymbolBar /> : undefined
      }}
    >
      {TABS.map((t) => (
        <Tabs.Screen
          key={t.id}
          name={t.id}
          options={{
            title: t.title,
            tabBarIcon: { type: 'sfSymbol', name: t.symbol },
            tabBarButtonTestID: `tab-${t.id}`,
            ...(t.id === 'search' ? { tabBarRole: 'search', tabBarSearchAutoFocus: true } : null)
          }}
        />
      ))}
    </Tabs>
  )
}

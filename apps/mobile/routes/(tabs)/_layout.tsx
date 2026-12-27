// The system's tabs, from the one table in lib/nav.ts, and the bar above them.
import '../../app/boot'
import { Tabs, usePathname, useRouter } from 'one'
import { useEffect, useRef } from 'react'
import { SymbolBar } from '../../app/SymbolBar'
import { useTicketBeside } from '../../app/TicketPlace'
import { barSheet, pathOf, tabAt, TABS, ticketOpen } from '../../lib/nav'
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
  const first = useRef(true)
  useEffect(() => {
    // it opened on this one (routes/index.tsx)
    if (first.current) return void (first.current = false)
    if (now.current && now.current !== tab) router.navigate(pathOf(tab))
  }, [tab])
}

export default function TabsLayout() {
  useTabFollows()
  const full = useStore(ui, (s) => s.chartFullscreen)
  const beside = useTicketBeside()
  const writing = useStore(ticketOpen)
  const sheet = useStore(barSheet, (s) => !!s)
  // a sheet would let it show through, and a ticket beside the chart has the symbol and its own button
  const bar = !full && !writing && !(sheet && !beside)
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarHidden: full,
        tabBarMinimizeBehavior: 'none',
        tabBarActiveTintColor: '#e8a93a',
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

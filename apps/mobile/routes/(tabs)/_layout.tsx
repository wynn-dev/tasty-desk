import '../../app/boot'
import { Tabs, usePathname, useSizeClass } from 'one'
import { SymbolBar } from '../../app/SymbolBar'

const symbol = (name: string) => ({ type: 'sfSymbol', name }) as const

export default function TabsLayout() {
  // Said here and not with the chart's hidesBottomBarWhenPushed: that stays in
  // force when the Duo is opened over a chart, and the tabs never come back.
  const wide = useSizeClass().horizontal === 'regular'
  const chartOnly = usePathname() === '/chart' && !wide
  return (
    <Tabs screenOptions={{ tabBarHidden: chartOnly, tabBarActiveTintColor: '#e0a336', headerShown: false, tabBarBottomAccessory: (environment) => <SymbolBar inline={environment === 'inline'} /> }}>
      <Tabs.Screen name="(watch)" options={{ title: 'Watch', tabBarIcon: symbol('list.bullet') }} />
      <Tabs.Screen name="chain" options={{ title: 'Chain', tabBarIcon: symbol('tablecells') }} />
      <Tabs.Screen name="trade" options={{ title: 'Trade', tabBarIcon: symbol('arrow.up.arrow.down') }} />
      <Tabs.Screen name="account" options={{ title: 'Account', tabBarIcon: symbol('person.crop.circle') }} />
      <Tabs.Screen name="search" options={{ title: 'Search', tabBarRole: 'search', tabBarSearchAutoFocus: true, tabBarIcon: symbol('magnifyingglass') }} />
    </Tabs>
  )
}

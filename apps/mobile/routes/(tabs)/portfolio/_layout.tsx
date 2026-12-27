import { Stack } from 'one'
import { TabStack, useTitle } from '../../../app/header'

export default function PortfolioLayout() {
  return (
    <TabStack>
      <Stack.Screen name="index" options={useTitle('Portfolio')} />
      <Stack.Screen name="settings" options={{ title: 'Settings' }} />
      <Stack.Screen name="diagnostics" options={{ title: 'Diagnostics' }} />
    </TabStack>
  )
}

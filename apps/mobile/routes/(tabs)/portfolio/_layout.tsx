import { Stack } from 'one'
import { TabStack, titled } from '../../../app/header'

export default function PortfolioLayout() {
  return (
    <TabStack>
      <Stack.Screen name="index" options={titled('Portfolio')} />
      <Stack.Screen name="settings" options={titled('Settings')} />
    </TabStack>
  )
}

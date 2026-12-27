import { Stack } from 'one'
import { TabStack, titled } from '../../../app/header'

export default function OptionsLayout() {
  return (
    <TabStack>
      <Stack.Screen name="index" options={titled('Options')} />
    </TabStack>
  )
}

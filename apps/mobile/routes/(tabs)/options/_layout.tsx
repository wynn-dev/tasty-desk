import { Stack } from 'one'
import { TabStack, useTitle } from '../../../app/header'

export default function OptionsLayout() {
  return (
    <TabStack>
      <Stack.Screen name="index" options={useTitle('Options')} />
    </TabStack>
  )
}

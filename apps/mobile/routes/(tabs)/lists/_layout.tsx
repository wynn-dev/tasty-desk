import { Stack } from 'one'
import { TabStack, titled } from '../../../app/header'

export default function ListsLayout() {
  return (
    <TabStack>
      <Stack.Screen name="index" options={titled('Lists')} />
    </TabStack>
  )
}

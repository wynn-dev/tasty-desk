import { Stack } from 'one'
import { TabStack, useTitle } from '../../../app/header'

export default function ListsLayout() {
  return (
    <TabStack>
      <Stack.Screen name="index" options={useTitle('Lists')} />
    </TabStack>
  )
}

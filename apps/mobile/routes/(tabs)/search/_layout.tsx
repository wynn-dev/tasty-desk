import { Stack } from 'one'
import { TabStack, useTitle } from '../../../app/header'

export default function SearchLayout() {
  return (
    <TabStack>
      <Stack.Screen name="index" options={useTitle('Search')} />
    </TabStack>
  )
}

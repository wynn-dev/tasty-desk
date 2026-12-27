import { Stack } from 'one'
import { TabStack, titled } from '../../../app/header'

export default function SearchLayout() {
  return (
    <TabStack>
      <Stack.Screen name="index" options={titled('Search')} />
    </TabStack>
  )
}

import { Stack } from 'one'
import { TabStack, titled } from '../../../app/header'

export default function ChartLayout() {
  return (
    <TabStack>
      <Stack.Screen name="index" options={titled('Chart')} />
    </TabStack>
  )
}

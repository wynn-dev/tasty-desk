import { Stack } from 'one'
import { TabStack, useTitle } from '../../../app/header'

/** No title: the chart's legend and the bar say what it is. */
export default function ChartLayout() {
  return (
    <TabStack>
      <Stack.Screen name="index" options={useTitle('')} />
    </TabStack>
  )
}

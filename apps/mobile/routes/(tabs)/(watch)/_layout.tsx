// The watchlist and its charts. A narrow window pushes the chart over the list
// (One 3.18's Split has no back swipe when it collapses, so that is a Stack);
// a wide one, the Duo open or an iPad, shows both.
import { Split, Stack, useSizeClass } from 'one'

const watch = { title: 'Watchlist' } as const
const chart = { headerTransparent: true, headerBackButtonDisplayMode: 'minimal' } as const

export default function WatchLayout() {
  if (useSizeClass().horizontal === 'regular')
    return (
      <Split sidebar="index" sidebarWidth={{ min: 260, ideal: 300, max: 360 }}>
        <Split.Screen name="index" options={watch} />
        <Split.Screen name="chart" options={chart} />
      </Split>
    )
  return (
    <Stack>
      <Stack.Screen name="index" options={watch} />
      <Stack.Screen name="chart" options={chart} />
    </Stack>
  )
}

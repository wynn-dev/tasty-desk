import { Stack } from 'one'

export default function SearchLayout() {
  return (
    <Stack>
      <Stack.Screen name="index" options={{ title: 'Search', headerLargeTitleEnabled: true }} />
    </Stack>
  )
}

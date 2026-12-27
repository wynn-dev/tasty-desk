// The navigation bar every tab has: the system's, with the content beneath it.
import { Stack } from 'one'
import type { ReactNode } from 'react'
import { useRail } from './Page'

/** One tab's own stack of screens: its folder in routes/(tabs). */
export const TabStack = ({ children }: { children: ReactNode }) => (
  <Stack screenOptions={{ headerTransparent: true, headerBackButtonDisplayMode: 'minimal', headerTitleAlign: 'left' }}>{children}</Stack>
)

/**
 * A tab's title. Beside a rail (the Duo) it would take a row of its own above
 * the content, where the selected tab says the same: none there. That orders
 * are not real money is said in the bar above the tabs. It is a tab's first
 * screen, so there is never a way back: a test build's link leaves a button.
 */
export const useTitle = (title: string) => ({ title: useRail() ? '' : title, headerBackVisible: false })

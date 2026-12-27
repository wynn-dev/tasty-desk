// The navigation bar every tab has: the system's, with the content beneath it.
import { Stack } from 'one'
import type { ReactNode } from 'react'
import { conn } from '../lib/conn'
import { useStore } from '../lib/store'
import { envLabel } from '../lib/ticket'

/** One tab's own stack of screens: its folder in routes/(tabs). */
export const TabStack = ({ children }: { children: ReactNode }) => (
  <Stack screenOptions={{ headerTransparent: true, headerBackButtonDisplayMode: 'minimal', headerTitleAlign: 'left' }}>{children}</Stack>
)

/** A screen's title. While orders are not real money it says so beneath, on every screen but a chart's, whose legend does. */
export function useTitle(title: string) {
  const env = useStore(conn, (c) => c.status?.env)
  return { title, headerSubtitle: title && env && env !== 'production' ? envLabel(env) : undefined }
}

// The navigation bar every tab has: the system's, with the content beneath it.
import { Stack } from 'one'
import type { ReactNode } from 'react'
import { conn } from '../lib/conn'
import { useStore } from '../lib/store'
import { EnvTag } from './bits'
import { useDark } from './theme'

/** One tab's own stack of screens: its folder in routes/(tabs). */
export const TabStack = ({ children }: { children: ReactNode }) => (
  <Stack screenOptions={{ headerTransparent: true, headerBackButtonDisplayMode: 'minimal', headerTitleAlign: 'left' }}>{children}</Stack>
)

/** A tab's title. Orders that are not real money say so beside it. */
export function Title({ children }: { children: string }) {
  const env = useStore(conn, (c) => c.status?.env)
  return (
    <div className={useDark() ? 'td bare' : 'td td-light bare'} style={{ flexDirection: 'row', alignItems: 'center', gap: 8, width: 'auto' }}>
      <span className="title">{children}</span>
      {env && env !== 'production' ? <EnvTag env={env} testID="env-tag" /> : null}
    </div>
  )
}

export const titled = (title: string) => ({ title, headerTitle: () => <Title>{title}</Title> })

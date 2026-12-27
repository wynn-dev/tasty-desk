// A screen of the system's navigation: the app's colours and type, and room for
// the bars that float over it.
import './theme.css'
import { useSafeAreaInsets } from 'one'
import type { ReactNode } from 'react'
import { useDark } from './theme'

/** `under`: the content runs beneath the bars and keeps clear of them itself. */
export function Page({ children, under, testID }: { children: ReactNode; under?: boolean; testID?: string }) {
  const { top, bottom, left, right } = useSafeAreaInsets()
  return (
    <div className={useDark() ? 'td' : 'td td-light'} style={{ boxSizing: 'border-box', ...(under ? null : { paddingTop: top, paddingBottom: bottom, paddingLeft: left, paddingRight: right }) }} data-testid={testID}>
      {children}
    </div>
  )
}

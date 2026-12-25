import { One } from 'one'
import { useSyncExternalStore } from 'react'
import { covered } from '../lib/answers'
import { lock } from '../lib/lock'
import { useStore } from '../lib/store'

/** Nobody reads a screen under a sheet, or of an app that is locked or not in front. `sheets`: how many of the open ones belong to what is asked about. */
export function useVisible(sheets = 0): boolean {
  const locked = useStore(lock, (l) => l.locked)
  const under = useStore(covered) > sheets
  const active = useSyncExternalStore((l) => One.AppState.subscribe(l), () => One.AppState.current() === 'active')
  return active && !locked && !under
}

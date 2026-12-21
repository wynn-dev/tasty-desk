import { openWindow } from 'one/desktop'
import { useEffect } from 'react'
import { Desk, demoPopout } from '../components/Desk'
import { popOut } from '../components/Dock'
import { flags } from '../lib/flags'
import { seedCopyDesk } from '../lib/dock'

let opened = false

/** Window 1. On launch it opens window 2 so the app comes up with the two-window bench workload. */
export default function Main() {
  useEffect(() => {
    if (opened || flags.oneWindow) return
    opened = true
    if (demoPopout) return popOut(demoPopout)
    void openWindow('desk', { desk: 'w2' }, { presentation: 'window' })
    for (let n = 1; n <= flags.extraWindows; n++) {
      seedCopyDesk(`x${n}`, n)
      void openWindow('desk', { desk: `x${n}` }, { presentation: 'window' })
    }
  }, [])
  return <Desk deskId="w1" />
}

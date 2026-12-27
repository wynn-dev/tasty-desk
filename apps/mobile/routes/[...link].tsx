// Only a test build's router takes tastydesk:// links (one.config.ts). One that
// is no route of its own, a pairing link too (tastydesk://pair?…), leaves
// the screen that was up, or opens the tab when the app starts with it. In a release no link gets here: the app stays as it was.
import { Redirect, useRouter } from 'one'
import { useEffect, useState } from 'react'
import { TEST_HOOKS } from '../lib/hooks'
import { pathOf } from '../lib/nav'
import { ui } from '../lib/state'

function Leave() {
  const router = useRouter()
  const [behind] = useState(router.canGoBack)
  useEffect(() => {
    if (behind) router.back()
  }, [])
  return behind ? null : <Redirect href={pathOf(ui.get().tab)} />
}

export default function OpenedLink() {
  return TEST_HOOKS ? <Leave /> : null
}

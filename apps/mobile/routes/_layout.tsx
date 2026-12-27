// The app around every route: pairing, the lock, the order sheets, and the
// system's tabs once this iPhone is set up. No outside link moves the router
// (router.linking in one.config.ts); lib/openedLink.ts reads a pairing link.
// Only a test build (TD_TEST_HOOKS=1) has routes that draw in place of the app:
// /bench, and /fixture until it has run.
import '../app/boot'
import { Slot, usePathname } from 'one'
import { App } from '../app/App'
import { TEST_HOOKS } from '../lib/hooks'
import { useStore } from '../lib/store'
import { fixtureRan } from '../lib/testing'

export default function Root() {
  const path = usePathname()
  const ran = useStore(fixtureRan)
  const test = TEST_HOOKS && (path === '/bench' || (path === '/fixture' && !ran))
  return test ? (
    <Slot />
  ) : (
    <App>
      <Slot />
    </App>
  )
}

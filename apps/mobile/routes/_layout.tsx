// The app around every route: pairing, the lock, the order sheets, and the
// system's tabs once this iPhone is set up. No outside link moves the router
// (router.linking in one.config.ts); lib/openedLink.ts reads a pairing link.
// Only a test build (TD_TEST_HOOKS=1) has routes that draw in place of the app:
// /bench, and /fixture, which goes on to a tab once it has run.
import '../app/boot'
import { Slot, usePathname } from 'one'
import { App } from '../app/App'
import { TEST_HOOKS } from '../lib/hooks'

export default function Root() {
  const path = usePathname()
  const test = TEST_HOOKS && (path === '/bench' || path === '/fixture')
  return test ? (
    <Slot />
  ) : (
    <App>
      <Slot />
    </App>
  )
}

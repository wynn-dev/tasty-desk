// The app has one screen, and it lives here: whatever tastydesk:// link is
// opened, the router goes to a route that draws nothing and the app stays as it
// was, with its ticket, its sheets and what it is sending. A pairing link is
// read from the link itself (lib/openedLink.ts); any other link does nothing.
// Only a test build (TD_TEST_HOOKS=1) has routes that draw, in place of the
// app: /bench, and /fixture until it has run.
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

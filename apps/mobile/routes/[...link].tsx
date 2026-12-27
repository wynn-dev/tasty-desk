// Only a test build's router takes tastydesk:// links (one.config.ts). One that
// is no route of its own, a pairing link too (tastydesk://pair?…), goes on to
// the tab that was up, and to the screen pushed over it if there was one. In a
// release no link gets here: the app stays as it was.
import { Redirect } from 'one'
import { TEST_HOOKS } from '../lib/hooks'
import { pathOf, stood } from '../lib/nav'
import { ui } from '../lib/state'

export default function OpenedLink() {
  if (!TEST_HOOKS) return null
  const tab = pathOf(ui.get().tab)
  const was = stood.get()
  return <Redirect href={was?.startsWith(`${tab}/`) ? (was as '/portfolio/settings') : tab} />
}

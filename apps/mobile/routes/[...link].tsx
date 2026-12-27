// Only a test build's router takes tastydesk:// links (one.config.ts). One that
// is no route of its own, a pairing link too (tastydesk://pair?…), goes back to
// the tab that was up. In a release no link gets here: the app stays as it was.
import { Redirect } from 'one'
import { TEST_HOOKS } from '../lib/hooks'
import { pathOf } from '../lib/nav'
import { ui } from '../lib/state'

export default function OpenedLink() {
  return TEST_HOOKS ? <Redirect href={pathOf(ui.get().tab)} /> : null
}

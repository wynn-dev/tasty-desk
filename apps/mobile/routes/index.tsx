// The app opens on the tab it was left on.
import '../app/boot'
import { Redirect } from 'one'
import { pathOf } from '../lib/nav'
import { ui } from '../lib/state'

export default function Index() {
  return <Redirect href={pathOf(ui.get().tab)} />
}

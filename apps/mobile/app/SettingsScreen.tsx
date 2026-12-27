// The same navigation stack as Portfolio. Keep all controls on one side of the fold.
import { useHeaderHeight } from 'one'
import { chooseLayout } from '../lib/layout'
import { Page, Pane } from './Page'
import { useWindowShape } from './reserve'
import { Settings } from './Settings'

export function SettingsScreen() {
  const header = useHeaderHeight()
  const layout = chooseLayout(useWindowShape())
  const half = layout.mode === 'split' ? layout.first : undefined
  return (
    <Page testID="page-settings">
      {(insets) => (
        <Pane insets={{ ...insets, top: Math.max(insets.top, header) }}>
          <div className="col scroll grow" style={{ maxWidth: half?.width, maxHeight: half && half.height - header }}>
            <Settings />
          </div>
        </Pane>
      )}
    </Page>
  )
}

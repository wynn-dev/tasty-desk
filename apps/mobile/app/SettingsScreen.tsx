// Settings, pushed over the Portfolio tab.
import { Page, Pane } from './Page'
import { Settings } from './Settings'

export const SettingsScreen = () => (
  <Page testID="settings">
    {(insets) => (
      <Pane insets={insets}>
        <div className="col scroll grow">
          <Settings />
        </div>
      </Pane>
    )}
  </Page>
)

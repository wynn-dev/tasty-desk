// Both pages are pushed on Portfolio’s own stack. Keep the form clear of the hinge.
import { useHeaderHeight, useRouter } from 'one'
import type { ReactNode } from 'react'
import { chooseLayout } from '../lib/layout'
import { Diagnostics } from './Diagnostics'
import { Page, Pane } from './Page'
import { useWindowShape } from './reserve'
import { Settings } from './Settings'
import { useDark } from './theme'

function FormPage({ children, testID }: { children: ReactNode; testID: string }) {
  const header = useHeaderHeight()
  const layout = chooseLayout(useWindowShape())
  const half = layout.mode === 'split' ? layout.first : undefined
  const backgroundColor = useDark() ? '#000000' : '#f2f2f7'
  return (
    <Page testID={testID}>
      {(insets) => (
        <div className="col grow" style={{ backgroundColor }}>
          <Pane insets={{ ...insets, top: Math.max(insets.top, header) }}>
            <div className="col grow" style={{ width: '100%', maxWidth: half?.width ?? 610, maxHeight: half && half.height - header, alignSelf: half ? 'flex-start' : 'center' }}>
              {children}
            </div>
          </Pane>
        </div>
      )}
    </Page>
  )
}

export function SettingsScreen() {
  const router = useRouter()
  return <FormPage testID="page-settings"><Settings onDiagnostics={() => router.push('/portfolio/diagnostics')} /></FormPage>
}

export function DiagnosticsScreen() {
  return <FormPage testID="page-diagnostics"><Diagnostics /></FormPage>
}

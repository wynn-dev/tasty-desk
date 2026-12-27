// A symbol's chart, the whole screen: the plot runs under the system's bars.
// Title, back button and menus are the navigation bar's; the sheet lies over a
// chart that goes on and can still be moved.
import { Stack, useSafeAreaInsets } from 'one'
import * as UI from 'one/ui'
import { ChartPanel, type ChartControls } from './ChartPanel'
import { Page } from './Page'
import { QuoteStats } from './QuoteStats'
import { Ticket } from './Ticket'
import { useDark } from './theme'
import { ui } from '../lib/state'
import { createStore, useStore } from '../lib/store'

const LOW = 132

/** The sheet over the chart: any tab can open it. */
export const tradeSheet = createStore(false)

export function ChartScreen() {
  const { top, bottom } = useSafeAreaInsets()
  const sheet = useStore(tradeSheet)
  const setSheet = tradeSheet.set
  return (
    <Page under testID="chart-page">
      <ChartPanel compact bare={{ top, bottom, children: (c) => <Bars c={c} sheet={sheet} onSheet={() => setSheet((s) => !s)} /> }} />
      <DetailSheet open={sheet} onClose={() => setSheet(false)} />
    </Page>
  )
}

function Bars({ c, sheet, onSheet }: { c: ChartControls; sheet: boolean; onSheet: () => void }) {
  return (
    <>
      <Stack.Screen
        options={{
          title: c.title,
          unstable_headerRightItems: () => [
            {
              type: 'menu',
              label: c.interval,
              identifier: 'interval',
              menu: { title: 'Interval', items: c.intervals.map((id) => ({ type: 'action', label: id, state: id === c.interval ? 'on' : 'off', onClick: () => c.setInterval(id) })) }
            },
            {
              type: 'menu',
              label: 'Chart',
              identifier: 'series',
              icon: { type: 'sfSymbol', name: 'chart.xyaxis.line' },
              menu: {
                items: [
                  { type: 'submenu', label: 'Series type', items: c.seriesTypes.map((t) => ({ type: 'action', label: t.label, state: t.id === c.seriesType ? 'on' : 'off', onClick: () => c.setSeriesType(t.id) })) },
                  { type: 'action', label: 'Indicators', icon: { type: 'sfSymbol', name: 'function' }, onClick: c.openIndicators },
                  { type: 'action', label: c.drawing ? 'Stop drawing' : 'Draw', icon: { type: 'sfSymbol', name: 'pencil.tip' }, onClick: c.draw }
                ]
              }
            }
          ]
        }}
      />
      <UI.Glass interactive style={{ position: 'absolute', left: 16, bottom: 64, borderRadius: 22, height: 44, display: 'flex' }}>
        <button type="button" onClick={onSheet} data-testid="chart-details" style={{ display: 'flex', alignItems: 'center', height: 44, padding: '0 18px', border: 0, background: 'transparent', color: 'var(--text-strong)', fontSize: 15, fontWeight: 600 }}>
          {sheet ? 'Hide' : 'Trade'}
        </button>
      </UI.Glass>
    </>
  )
}

/** Not modal: the chart behind it takes every touch the sheet does not. */
function DetailSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const symbol = useStore(ui, (s) => s.symbol)
  const dark = useDark()
  return (
    <UI.Sheet.Root open={open} modal={false} snapPoints={[LOW, 0.5, 1]} defaultSnapPoint={LOW} onOpenChange={(o) => !o && onClose()}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <div className={dark ? 'td' : 'td td-light'} style={{ background: 'transparent', paddingTop: 16 }} data-testid="chart-sheet">
            <QuoteStats inst={symbol} />
            <Ticket />
          </div>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

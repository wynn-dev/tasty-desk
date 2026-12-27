// The bar above the tabs, on every one of them: the symbol all follow, its
// price, the chart's interval and Trade. What is going on takes the place of
// what cannot be used meanwhile (lib/barTakes.ts, lib/connWords.ts); the bar's
// own height and place never change. The capsule is the system's.
import { SERIES_TYPES } from '@tasty-desk/charts'
import { nameOf } from '@tasty-desk/core/symbols'
import { iOS } from 'one/ios'
import * as UI from 'one/ui'
import { barTakes, firstTake } from '../lib/barTakes'
import { chartHere } from '../lib/chartHere'
import { conn } from '../lib/conn'
import { connWords, lastReady } from '../lib/connWords'
import { dayChange, dir } from '../lib/format'
import { haptic } from '../lib/haptics'
import { INTERVALS, setInterval, useInterval } from '../lib/intervals'
import { barSheet, openTicket } from '../lib/nav'
import { useFresh, useQuote } from '../lib/quotes'
import { quoteSlots, slotWidth } from '../lib/slots'
import { ui } from '../lib/state'
import { useStore } from '../lib/store'
import { useQuoteSubs } from '../lib/subs'
import './styles'
import { useDark } from './theme'

export function SymbolBar() {
  const take = useStore(barTakes, firstTake)
  return (
    <div className={useDark() ? 'td bare symbolBar' : 'td td-light bare symbolBar'} data-testid="symbol-bar">
      {take ?? <Following />}
    </div>
  )
}

function Following() {
  const symbol = useStore(ui, (s) => s.symbol)
  const words = connWords(useStore(conn), useStore(lastReady))
  return (
    <>
      <Quote trouble={words.trouble} busy={words.busy} />
      <IntervalButton symbol={symbol.symbol} />
      {words.readOnly ? (
        <span className="barQuiet" data-testid="bar-read-only">
          <Sign name="lock.fill" />
          Read only
        </span>
      ) : (
        <button type="button" className="barTrade" disabled={!!words.trouble && words.trouble !== 'No quotes'} data-testid="bar-trade" onClick={openTicket}>
          Trade
        </button>
      )}
    </>
  )
}

const Sign = ({ name }: { name: 'lock.fill' | 'wifi.slash' }) => <iOS.Image systemName={name} swiftStyle={{ fontSize: 12, width: 18, height: 16, foregroundStyle: useDark() ? '#9a9a9e' : '#66666a' }} />

/** The places keep their width while the numbers tick. */
function Quote({ trouble, busy }: { trouble?: string; busy?: true }) {
  const inst = useStore(ui, (s) => s.symbol)
  const q = useQuote(inst.streamerSymbol)
  const fresh = useFresh(inst.streamerSymbol)
  useQuoteSubs([inst.streamerSymbol])
  const { last, percent } = quoteSlots(q)
  return (
    <button type="button" className="barSymbol" onClick={() => barSheet.set('find')} aria-label="Change symbol" data-testid="symbol-strip">
      <span className="sym">{nameOf(inst.symbol, inst.instrumentType)}</span>
      <span className={fresh ? '' : 'stale'} style={{ minWidth: slotWidth(last, 13) }}>
        {last.text}
      </span>
      {trouble ? (
        <span className="row" style={{ gap: 5 }} data-testid="conn-label">
          {busy ? <UI.Spinner size="regular" /> : <Sign name="wifi.slash" />}
          {trouble}
        </span>
      ) : (
        <span className={fresh ? dir(dayChange(q)) : 'stale'} style={{ minWidth: slotWidth(percent, 13) }}>
          {percent.text}
        </span>
      )}
    </button>
  )
}

function IntervalButton({ symbol }: { symbol: string }) {
  const interval = useInterval(symbol)
  const chart = useStore(chartHere)
  return (
    <UI.Menu.Root>
      <UI.Menu.Trigger className="barInterval" aria-label={`Interval ${interval}`} data-testid="bar-interval">
        {interval}
      </UI.Menu.Trigger>
      <UI.Menu.Popup>
        <UI.Menu.RadioGroup
          value={interval}
          onValueChange={(id: string) => {
            haptic.select()
            setInterval(symbol, id as (typeof INTERVALS)[number]['id'])
          }}
        >
          {INTERVALS.map((i) => (
            <UI.Menu.RadioItem key={i.id} value={i.id}>
              {i.id}
            </UI.Menu.RadioItem>
          ))}
        </UI.Menu.RadioGroup>
        {chart ? (
          <UI.Menu.SubmenuRoot>
            <UI.Menu.SubmenuTrigger>Chart style</UI.Menu.SubmenuTrigger>
            <UI.Menu.Popup>
              <UI.Menu.RadioGroup value={chart.seriesType} onValueChange={(t: string) => chart.setSeriesType(t as (typeof SERIES_TYPES)[number])}>
                {chart.seriesTypes.map((t) => (
                  <UI.Menu.RadioItem key={t.id} value={t.id}>
                    {t.label}
                  </UI.Menu.RadioItem>
                ))}
              </UI.Menu.RadioGroup>
            </UI.Menu.Popup>
          </UI.Menu.SubmenuRoot>
        ) : null}
        <UI.Menu.Item onClick={() => ui.set((s) => ({ ...s, tab: 'chart', chartFullscreen: true }))}>Full screen</UI.Menu.Item>
      </UI.Menu.Popup>
    </UI.Menu.Root>
  )
}

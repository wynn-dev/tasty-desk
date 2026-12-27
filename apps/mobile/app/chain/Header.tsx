// The navigation bar of Options: the followed symbol and its price, strikes or
// volatility, the strategies and the columns. The menus are the system's own.
import { CHAIN_COLUMNS, DEFAULT_CHAIN_COLUMNS, isFixedColumn, type ChainColumn, type ChainColumnId } from '@tasty-desk/core/options'
import { nameOf } from '@tasty-desk/core/symbols'
import type { ChainExpiration, Instrument, OptionChain } from '@tasty-desk/core/types'
import { useWindowSize } from 'one'
import { iOS } from 'one/ios'
import { memo } from 'react'
import { chosenColumns, toggleColumn } from '../../lib/chain'
import { dayChange, dir } from '../../lib/format'
import { ems } from '../../lib/gridFit'
import { haptic } from '../../lib/haptics'
import { useFresh, useQuote } from '../../lib/quotes'
import { quoteSlots, slotWidth } from '../../lib/slots'
import { settings, ui, type ChainMode } from '../../lib/state'
import { createStore, useStore } from '../../lib/store'
import { useQuoteSubs } from '../../lib/subs'
import { BAR_MAX, barText, useTextScale } from '../../lib/textScale'
import { BarItems } from '../header'
import { usePaneInsets, useRail } from '../Page'
import { useDark } from '../theme'
import { StrategyMenu, strategiesItem, useStrategies, type StrategiesOf } from './Strategies'

/** The columns the strikes have room for now; the menu tells them from those that wait. */
export const shownColumns = createStore<readonly ChainColumnId[]>([])

/** Points across: the switch, and what "Strategy" and the button for the columns take at the end of the bar where they stand in it. */
const SWITCH = 108
const BUTTONS = 172
/** "Strategy" where it stands beside the switch, at the standard text size. */
const WORD = 88
/** What the word takes more of at the bar's largest text. */
const LARGER = 18
const EDGE = 24
/** What the system draws of the switch's glass past the bar's row, each way. */
const RIM = 4

export const OptionsHeader = memo(function OptionsHeader({ und, chain, exp }: { und: Instrument; chain?: OptionChain; exp?: ChainExpiration }) {
  const chosen = chosenColumns(useStore(settings, (s) => s.chainColumns))
  const shown = useStore(shownColumns)
  const rail = useRail()
  const strategies = useStrategies({ und, chain, exp: rail ? undefined : exp })
  const { width } = useWindowSize()
  const { right } = usePaneInsets()
  const larger = Math.max(0, barText(useTextScale()) - 1) / (BAR_MAX - 1)
  const room = Math.min(390, width - EDGE - Math.max(right, BUTTONS + Math.round(LARGER * larger)))

  const setColumns = (ids: readonly ChainColumnId[]) => {
    haptic.select()
    settings.set((s) => ({ ...s, chainColumns: ids }))
  }
  const column = (c: ChainColumn) => {
    const on = chosen.includes(c.id)
    const waits = on && !shown.includes(c.id)
    return {
      type: 'action' as const,
      label: c.name,
      state: on ? 'on' : 'off',
      ...(waits ? { description: 'Shows when there is room' } : {}),
      keepsMenuPresented: true,
      onClick: () => setColumns(toggleColumn(chosen, c.id))
    }
  }
  const group = (id: ChainColumn['group'], label: string) => ({
    type: 'submenu' as const,
    label,
    inline: true,
    items: CHAIN_COLUMNS.filter((c) => c.group === id && !isFixedColumn(c.id)).map(column)
  })

  return (
    <BarItems
      options={{
        // beside a rail it stands over the expirations: Chain has it there
        title: rail ? '' : 'Options',
        headerSubtitle: undefined,
        // a tab's first screen: a link that opened it leaves nothing to go back to
        headerBackVisible: false,
        headerTitle: rail ? undefined : () => <OptionsTitle inst={und} room={room} glass />,
        unstable_headerRightItems: () => [
          ...(rail ? [] : [strategiesItem(strategies)]),
          {
            type: 'menu',
            label: 'Columns',
            identifier: 'chain-columns',
            icon: { type: 'sfSymbol', name: 'tablecells' },
            menu: {
              title: 'Columns',
              items: [
                group('market', 'Prices and volatility'),
                group('greeks', 'Greeks'),
                group('activity', 'Activity'),
                { type: 'action', label: 'Reset', icon: { type: 'sfSymbol', name: 'arrow.counterclockwise' }, onClick: () => setColumns(DEFAULT_CHAIN_COLUMNS) }
              ]
            }
          }
        ]
      }}
    />
  )
})

/** As high as a bar's row. */
export const TITLE = 44

/** The symbol and its price, in one line where that fits beside the switch, and strikes or volatility. */
export function OptionsTitle({ inst, room, glass = false, strategies }: { inst: Instrument; room: number; glass?: boolean; strategies?: StrategiesOf }) {
  const mode = useStore(ui, (s) => s.chainMode)
  const q = useQuote(inst.streamerSymbol)
  const fresh = useFresh(inst.streamerSymbol)
  useQuoteSubs([inst.streamerSymbol])
  const text = barText(useTextScale())
  const rim = glass ? RIM : 0
  const word = strategies ? Math.round(WORD * text) : 0
  const dark = useDark()
  const { last, percent } = quoteSlots(q)
  const name = nameOf(inst.symbol, inst.instrumentType)
  const under = room - SWITCH - 8 - rim - (word && word + 8)
  const oneLine = (ems(name) * 21 + slotWidth(last, 17) + slotWidth(percent, 14) + 24) * text <= under
  // under the name both have what the switch leaves: a hair smaller where that does it, else the change goes, which the bar has too
  const fits = under / ((slotWidth(last, 13) + 5 + slotWidth(percent, 13)) * text)
  const change = oneLine || fits >= 0.9
  const sized = (need: number) => (oneLine || need * text <= under ? undefined : { '--fs': String(under / need) })
  return (
    <div className={dark ? 'td bare bar optHead' : 'td td-light bare bar optHead'} style={{ width: room, height: TITLE + 2 * rim, paddingRight: rim, boxSizing: 'border-box' }} data-testid="options-title">
      <div className={oneLine ? 'optQuote' : 'optQuote optTwo'} style={{ flex: 1 }}>
        <span className="optName" style={sized(ems(name) * 17)}>
          {name}
        </span>
        <span className="optPrice" style={sized(slotWidth(last, 13) + (change ? 5 + slotWidth(percent, 13) : 0))}>
          <span className={fresh ? '' : 'stale'} aria-label={last.text} data-testid="options-price">
            {last.text}
          </span>
          {change ? <span className={fresh ? `optMove ${dir(dayChange(q))}` : 'optMove stale'}>{percent.text}</span> : null}
        </span>
      </div>
      <iOS.Picker
        label="Strikes or volatility"
        selection={mode}
        testID="chain-mode"
        style={{ width: SWITCH, height: 36 }}
        swiftStyle={{ pickerStyle: 'segmented' }}
        onSelectionChange={(next) => {
          haptic.select()
          ui.set((s) => ({ ...s, chainMode: next as ChainMode }))
        }}
      >
        <iOS.Text text="Chain" swiftStyle={{ tag: 'chain' }} />
        <iOS.Text text="Vol" swiftStyle={{ tag: 'vol' }} />
      </iOS.Picker>
      {strategies ? <StrategyMenu {...strategies} width={word} size={15 * text} /> : null}
    </div>
  )
}

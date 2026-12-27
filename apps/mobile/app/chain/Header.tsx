// The navigation bar of Options: the followed symbol and its price, strikes or
// volatility, and the two menus. The menus are the system's own.
import { CHAIN_COLUMNS, DEFAULT_CHAIN_COLUMNS, isFixedColumn, type ChainColumn, type ChainColumnId } from '@tasty-desk/core/options'
import { isOption, nameOf } from '@tasty-desk/core/symbols'
import type { ChainExpiration, Instrument, OptionChain } from '@tasty-desk/core/types'
import { useWindowSize } from 'one'
import { iOS } from 'one/ios'
import { memo, useMemo } from 'react'
import { useSpot } from '../../lib/analytics'
import { chosenColumns, toggleColumn } from '../../lib/chain'
import { dayChange, dir } from '../../lib/format'
import { ems } from '../../lib/gridFit'
import { haptic } from '../../lib/haptics'
import { STRATEGIES, atmIndex, buildStrategy } from '../../lib/options'
import { useFresh, useQuote } from '../../lib/quotes'
import { quoteSlots, slotWidth } from '../../lib/slots'
import { aside, clearForNew, stageStrategy, undoNewOrder, waiting } from '../../lib/staging'
import { multiLeg, settings, ticket, ui, type ChainMode } from '../../lib/state'
import { createStore, useStore } from '../../lib/store'
import { useQuoteSubs } from '../../lib/subs'
import { barText, useTextScale } from '../../lib/textScale'
import { BarItems } from '../header'
import { usePaneInsets, useRail } from '../Page'
import { useDark } from '../theme'

/** The columns the strikes have room for now; the menu tells them from those that wait. */
export const shownColumns = createStore<readonly ChainColumnId[]>([])

/** The risk graph is up. */
export const riskShown = createStore(false)

/** Points across: the switch, and what "Strategy" and the button for the columns take at the end of the bar where they stand in it. */
const SWITCH = 108
const BUTTONS = 172
const EDGE = 24
/** What the system draws of the switch's glass past the bar's row, each way. */
const RIM = 4

export const OptionsHeader = memo(function OptionsHeader({ und, chain, exp }: { und: Instrument; chain?: OptionChain; exp?: ChainExpiration }) {
  const chosen = chosenColumns(useStore(settings, (s) => s.chainColumns))
  const shown = useStore(shownColumns)
  const several = useStore(multiLeg)
  const draft = useStore(ticket)
  const undo = waiting(useStore(aside), draft) !== undefined
  const picked = draft.legs.some((l) => isOption(l.instrument.instrumentType))
  const { width } = useWindowSize()
  const { right } = usePaneInsets()
  const rail = useRail()
  const room = Math.min(390, width - EDGE - Math.max(right, BUTTONS))

  // near an end of the list some strategies have no strikes to be built from
  const spotSym = exp?.underlyingStreamer ?? und.streamerSymbol
  const spot = useSpot(spotSym)
  const atm = exp ? exp.strikes[atmIndex(exp.strikes, spot)]?.strike : undefined
  const built = useMemo(() => STRATEGIES.map((s) => ({ ...s, legs: chain && exp ? buildStrategy(s.id, chain, exp, atm) : [] })), [chain, exp, atm])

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
          {
            type: 'menu',
            // no picture says it: the word stands there itself
            label: 'Strategy',
            identifier: 'chain-strategies',
            disabled: !exp,
            menu: {
              title: 'Strategies',
              items: [
                // what the picked legs offer comes first: the strategies alone fill the menu's height
                ...(picked ? [{ type: 'action' as const, label: 'Show risk', icon: { type: 'sfSymbol' as const, name: 'chart.xyaxis.line' as const }, onClick: () => riskShown.set(true) }] : []),
                { type: 'action', label: 'Pick several legs', state: several ? 'on' : 'off', onClick: () => (haptic.select(), multiLeg.set((m) => !m)) },
                ...(undo ? [{ type: 'action' as const, label: 'Undo new order', icon: { type: 'sfSymbol' as const, name: 'arrow.uturn.backward' as const }, onClick: () => (haptic.warn(), undoNewOrder()) }] : []),
                ...(picked ? [{ type: 'action' as const, label: 'Clear legs', destructive: true, icon: { type: 'sfSymbol' as const, name: 'xmark' as const }, onClick: () => (haptic.select(), clearForNew()) }] : []),
                {
                  type: 'submenu',
                  label: 'At the money',
                  inline: true,
                  items: built.map((s) => ({
                    type: 'action' as const,
                    label: s.label,
                    disabled: !s.legs.length,
                    onClick: () => (haptic.select(), stageStrategy(s.legs))
                  }))
                }
              ]
            }
          },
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
export function OptionsTitle({ inst, room, glass = false }: { inst: Instrument; room: number; glass?: boolean }) {
  const mode = useStore(ui, (s) => s.chainMode)
  const q = useQuote(inst.streamerSymbol)
  const fresh = useFresh(inst.streamerSymbol)
  useQuoteSubs([inst.streamerSymbol])
  const text = barText(useTextScale())
  const rim = glass ? RIM : 0
  const dark = useDark()
  const { last, percent } = quoteSlots(q)
  const name = nameOf(inst.symbol, inst.instrumentType)
  const oneLine = (ems(name) * 21 + slotWidth(last, 17) + slotWidth(percent, 14) + 24) * text <= room - SWITCH - 8 - rim
  // under the name both have what the switch leaves: a hair smaller where that does it, else the change goes, which the bar has too
  const under = room - SWITCH - 8 - rim
  const fits = under / ((slotWidth(last, 13) + 5 + slotWidth(percent, 13)) * text)
  const change = oneLine || fits >= 0.9
  return (
    <div className={dark ? 'td bare bar optHead' : 'td td-light bare bar optHead'} style={{ width: room, height: TITLE + 2 * rim, paddingRight: rim, boxSizing: 'border-box' }} data-testid="options-title">
      <div className={oneLine ? 'optQuote' : 'optQuote optTwo'}>
        <span className="optName">{name}</span>
        <span className="optPrice" style={!oneLine && change && fits < 1 ? { '--fs': String(text * fits) } : undefined}>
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
    </div>
  )
}

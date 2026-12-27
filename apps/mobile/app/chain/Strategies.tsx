// What a strategy at the money and the picked legs offer, in one menu of the
// system's. No picture says what it is, so the word stands on it: in the
// navigation bar, or beside the switch where the bar's buttons are in a rail,
// which has no room for a word.
import type { ChainExpiration, Instrument, OptionChain } from '@tasty-desk/core/types'
import { isOption } from '@tasty-desk/core/symbols'
import * as UI from 'one/ui'
import { useMemo } from 'react'
import { useSpot } from '../../lib/analytics'
import { haptic } from '../../lib/haptics'
import { STRATEGIES, atmIndex, buildStrategy } from '../../lib/options'
import { aside, clearForNew, stageStrategy, undoNewOrder, waiting } from '../../lib/staging'
import { multiLeg, ticket } from '../../lib/state'
import { createStore, useStore } from '../../lib/store'
import { useStaged } from '../../lib/ticketView'

/** The risk graph is up. */
export const riskShown = createStore(false)

interface Choice {
  label: string
  icon?: 'chart.xyaxis.line' | 'arrow.uturn.backward' | 'xmark'
  /** ticked, for one that is switched */
  on?: boolean
  disabled?: boolean
  destructive?: boolean
  run(): void
}

const WORD = 'Strategy'
const ID = 'chain-strategies'
const TITLE = 'Strategies'
const BUILT = 'At the money'

export interface StrategiesOf {
  und: Instrument
  chain?: OptionChain
  exp?: ChainExpiration
}

export function useStrategies({ und, chain, exp }: StrategiesOf): { disabled: boolean; legs: Choice[]; built: Choice[] } {
  const several = useStore(multiLeg)
  const draft = useStore(ticket)
  const undo = waiting(useStore(aside), draft) !== undefined
  const picked = useStaged().legs.some((l) => isOption(l.instrument.instrumentType))
  // near an end of the list some strategies have no strikes to be built from
  const spot = useSpot(exp?.underlyingStreamer ?? und.streamerSymbol)
  const atm = exp ? exp.strikes[atmIndex(exp.strikes, spot)]?.strike : undefined
  const built = useMemo(() => STRATEGIES.map((s) => ({ ...s, legs: chain && exp ? buildStrategy(s.id, chain, exp, atm) : [] })), [chain, exp, atm])
  return {
    disabled: !exp,
    // what the picked legs offer comes first: the strategies alone fill the menu's height
    legs: [
      ...(picked ? [{ label: 'Show risk', icon: 'chart.xyaxis.line' as const, run: () => riskShown.set(true) }] : []),
      { label: 'Pick several legs', on: several, run: () => (haptic.select(), multiLeg.set((m) => !m)) },
      ...(undo ? [{ label: 'Undo new order', icon: 'arrow.uturn.backward' as const, run: () => (haptic.warn(), undoNewOrder()) }] : []),
      ...(picked ? [{ label: 'Clear legs', destructive: true, icon: 'xmark' as const, run: () => (haptic.select(), clearForNew()) }] : [])
    ],
    built: built.map((s) => ({ label: s.label, disabled: !s.legs.length, run: () => (haptic.select(), stageStrategy(s.legs)) }))
  }
}

const inBar = ({ icon, on, run, ...c }: Choice) => ({
  type: 'action' as const,
  ...c,
  ...(on === undefined ? {} : { state: on ? ('on' as const) : ('off' as const) }),
  ...(icon ? { icon: { type: 'sfSymbol' as const, name: icon } } : {}),
  onClick: run
})

/** For the navigation bar. */
export const strategiesItem = ({ disabled, legs, built }: ReturnType<typeof useStrategies>) => ({
  type: 'menu' as const,
  label: WORD,
  identifier: ID,
  disabled,
  menu: { title: TITLE, items: [...legs.map(inBar), { type: 'submenu' as const, label: BUILT, inline: true, items: built.map(inBar) }] }
})

const drawn = ({ label, icon, on, disabled, destructive, run }: Choice) =>
  on === undefined ? (
    <UI.Menu.Item key={label} disabled={disabled} destructive={destructive} onClick={run}>
      {icon ? <UI.Menu.ItemIcon ios={{ name: icon }} /> : null}
      {label}
    </UI.Menu.Item>
  ) : (
    <UI.Menu.CheckboxItem key={label} checked={on} disabled={disabled} onCheckedChange={run}>
      {label}
    </UI.Menu.CheckboxItem>
  )

/** The same beside the switch. */
export function StrategyMenu({ width, size, ...of }: StrategiesOf & { width: number; size: number }) {
  const { disabled, legs, built } = useStrategies(of)
  return (
    <UI.Menu.Root>
      <UI.Menu.Trigger className="optStrategy" style={{ width, fontSize: size }} disabled={disabled} data-testid={ID}>
        {WORD}
      </UI.Menu.Trigger>
      <UI.Menu.Popup>
        <UI.Menu.Group>
          <UI.Menu.GroupLabel>{TITLE}</UI.Menu.GroupLabel>
          {legs.map(drawn)}
        </UI.Menu.Group>
        <UI.Menu.Group>
          <UI.Menu.GroupLabel>{BUILT}</UI.Menu.GroupLabel>
          {built.map(drawn)}
        </UI.Menu.Group>
      </UI.Menu.Popup>
    </UI.Menu.Root>
  )
}

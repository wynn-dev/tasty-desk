// How dear volatility is, what is coming up, how liquid the options are and
// which way they trade. As many figures as fit whole; a tap shows all.
import { easternDateOf, putCallRatio } from '@tasty-desk/core/options'
import type { ChainExpiration, Instrument } from '@tasty-desk/core/types'
import * as UI from 'one/ui'
import { memo, useRef, useState } from 'react'
import { useActivity, useMetrics } from '../../lib/analytics'
import { headerStats } from '../../lib/chain'
import { ems } from '../../lib/gridFit'
import { haptic } from '../../lib/haptics'
import { barText, useTextScale } from '../../lib/textScale'
import { useDark } from '../theme'

/** What each is called here, and all of it where there is room. In the order they are left out from the end. */
const NAMES: [id: string, short: string, whole: string][] = [
  ['ivr', 'IV rank', 'IV rank'],
  ['ivp', 'Percentile', 'IV percentile'],
  ['hv30', 'HV 30', 'Historical volatility, 30 days'],
  ['ivhv', 'IV less HV', 'Implied less historical'],
  ['pcv', 'Put/call', 'Put/call volume'],
  ['pco', 'Open put/call', 'Put/call open interest'],
  ['earn', 'Earnings', 'Earnings'],
  ['exdiv', 'Ex-dividend', 'Ex-dividend'],
  ['liq', 'Liquidity', 'Liquidity']
]
const GAP = 18
const EDGE = 16

export const OptionStats = memo(function OptionStats({ underlying, exp, width }: { underlying: Instrument; exp?: ChainExpiration; width: number }) {
  const k = barText(useTextScale())
  const metrics = useMetrics(underlying.symbol)
  const activity = useActivity(exp)
  const dark = useDark()
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLButtonElement | null>(null)

  const values = new Map(headerStats(metrics ?? undefined, easternDateOf(Date.now())).map((s) => [s.id, [/^(n\/a|…)$/.test(s.value) ? '–' : s.value, s.note].filter(Boolean).join(' ')]))
  const ratio = (puts?: number, calls?: number) => (puts === undefined || calls === undefined ? undefined : putCallRatio(puts, calls))?.toFixed(2) ?? '–'
  values.set('pcv', ratio(activity?.putVolume, activity?.callVolume))
  values.set('pco', ratio(activity?.putOi, activity?.callOi))
  // futures have none of the market's figures, and an older server sends none
  const none = underlying.instrumentType === 'Future' || metrics === null
  const all = NAMES.filter(([id]) => !none || id === 'pcv' || id === 'pco')
  // room for each by its name and the longest it says, so that a tick moves nothing
  const wide = ([id, short]: (typeof NAMES)[number]) => Math.max(ems(short) * 12.5, ems(values.get(id)!.replace(/\d/g, '0')) * 15.5) * k + GAP
  let room = width - EDGE * 2 + GAP
  const shown = all.filter((n) => (room -= wide(n)) >= 0)

  return (
    <>
      <button
        ref={box}
        type="button"
        className="stats bar"
        style={{ width, height: 44 * k, padding: `0 ${EDGE}px`, justifyContent: shown.length > 2 ? 'space-between' : 'flex-start', gap: GAP }}
        aria-label={all.map(([id, , whole]) => `${whole} ${values.get(id)}`).join(', ')}
        onClick={() => {
          haptic.tap()
          setOpen(true)
        }}
        data-testid="option-stats"
      >
        {shown.map(([id, short]) => (
          <span key={id} className="stat" data-testid={`stat-${id}`}>
            <span className="statK">{short}</span>
            <span className={values.get(id) === '–' ? 'statV statDim' : 'statV'}>{values.get(id)}</span>
          </span>
        ))}
      </button>
      <UI.Popover.Root open={open} anchor={box.current ?? undefined} onOpenChange={setOpen}>
        <UI.Popover.Popup side="top">
          <div className={dark ? 'td bare expAbout' : 'td td-light bare expAbout'} data-testid="stats-about">
            {all.map(([id, , whole]) => (
              <div key={id} className="row" style={{ justifyContent: 'space-between', gap: 24 }}>
                <span className="muted">{whole}</span>
                <span>{values.get(id)}</span>
              </div>
            ))}
          </div>
        </UI.Popover.Popup>
      </UI.Popover.Root>
    </>
  )
})

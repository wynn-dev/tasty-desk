// The ground the picked legs gain and lose on, where they break even, and how
// far the price is expected to move: behind the candles beside the strikes,
// painted (sideChart.ts) or on the chart that follows them (lib/followed.ts).
import type { PriceLevel, PriceZone } from '@tasty-desk/charts'
import type { OptionChain } from '@tasty-desk/core/types'
import { useEffect, useMemo, useRef, type RefObject } from 'react'
import { spotOf } from '../../lib/analytics'
import { px } from '../../lib/format'
import { ground } from '../../lib/followed'
import { breakevensOf, riskMarketOf } from '../../lib/options'
import { quoteTick } from '../../lib/quotes'
import { riskInputOf, zonesOf } from '../../lib/risk'
import { underlyingsOf } from '../../lib/staging'
import type { TicketDraft } from '../../lib/ticket'
import type { GridPalette } from '../grid/textCache'

export interface Ground {
  zones: PriceZone[]
  levels: PriceLevel[]
}
const NONE: Ground = { zones: [], levels: [] }

/** The expected move's lines: one and two of it each way. */
export const SIGMAS = [
  { text: '+1σ', n: 1 },
  { text: '−1σ', n: -1 },
  { text: '+2σ', n: 2 },
  { text: '−2σ', n: -2 }
]
/** Quotes move it a hair at a time: this often is live enough, and leaves the scroll its time. */
const EVERY_MS = 500

export function useGround(p: { chain: OptionChain; draft: TicketDraft; spotSym: string; move?: number; pal: GridPalette; beside: boolean }): RefObject<Ground> {
  const { chain, draft, spotSym, move, pal, beside } = p
  const at = useRef<Ground>(NONE)
  // legs on something else mean nothing at these prices
  const market = useMemo(() => {
    const m = draft.legs.length && underlyingsOf(draft.legs).every((u) => u === chain.underlying) ? riskMarketOf(draft.legs, [chain]) : undefined
    return typeof m === 'object' && m.streamer === spotSym ? m : undefined
  }, [draft.legs, chain, spotSym])
  useEffect(() => {
    let last = 0
    let said = ''
    const look = () => {
      const now = Date.now()
      if (now - last < EVERY_MS) return
      last = now
      const spot = spotOf(spotSym)
      const input = market && riskInputOf(draft, spot, market)
      const breaks = input ? breakevensOf(input) : []
      const next: Ground = {
        zones: input ? zonesOf(input, breaks).map((z) => ({ from: z.from, to: z.to, color: z.gain ? pal.upFlash : pal.downFlash })) : [],
        levels: [
          ...breaks.map((b) => ({ price: b, text: `Breakeven ${px(b)}`, color: pal.strong, dash: [1.5, 3] })),
          ...(beside && spot !== undefined && move ? SIGMAS.map((s) => ({ price: spot + s.n * move, text: s.text, color: pal.accent, dash: [3, 4] })) : [])
        ]
      }
      const says = JSON.stringify(next)
      if (says === said) return
      said = says
      at.current = next
      if (beside) ground.set(next)
    }
    look()
    const stop = quoteTick.subscribe(look)
    return () => {
      stop()
      at.current = NONE
      if (beside) ground.set(NONE)
    }
  }, [draft, market, spotSym, move, pal, beside])
  return at
}

import { useMemo } from 'react'
import { nameOf } from '@shared/symbols'
import type { Position } from '@shared/types'
import { positionPnl } from '@tasty-desk/core/pnl'
import { getQuote, isLiveQuote, useQuoteSubscriptions, useThrottledQuotes } from './quotes'

/** `waiting` says which prices are not live: until they are, the sum has older ones in it and must not look current. */
export function positionTotals(positions: Position[]): { day: number; open: number; waiting?: string } {
  let day = 0
  let open = 0
  const old: string[] = []
  for (const p of positions) {
    const r = positionPnl(p, getQuote(p.streamerSymbol))
    day += r.day ?? 0
    open += r.open ?? 0
    if (!isLiveQuote(p.streamerSymbol)) old.push(nameOf(p.symbol, p.instrumentType))
  }
  const waiting = old.length ? `Not current: waiting for the price of ${old.slice(0, 3).join(', ')}${old.length > 3 ? ` and ${old.length - 3} more` : ''}` : undefined
  return { day, open, waiting }
}

/**
 * The day's and the open P&L of all `positions`, redrawn at most every `ms`.
 * It asks for all their prices for as long as it is shown: a window streams
 * only what is asked for in that window.
 */
export function usePositionTotals(positions: Position[], ms: number) {
  const syms = useMemo(() => positions.map((p) => p.streamerSymbol ?? ''), [positions])
  useQuoteSubscriptions(syms)
  useThrottledQuotes(syms, ms)
  return positionTotals(positions)
}

import { useMemo } from 'react'
import { nameOf } from '@shared/symbols'
import type { AccountSnapshot, Position } from '@shared/types'
import { closedToday, positionPnl } from '@tasty-desk/core/pnl'
import { getQuote, isLiveQuote, useQuoteSubscriptions, useThrottledQuotes } from './quotes'

/** `waiting` says which prices are not live: until they are, the sum has older ones in it and must not look current. */
export function positionTotals(positions: Position[], closed?: AccountSnapshot['closedToday']) {
  const { gain, known } = closedToday(closed)
  let day: number | undefined = positions.length ? gain || undefined : gain
  let open: number | undefined = positions.length ? undefined : 0
  const old: string[] = []
  for (const p of positions) {
    const r = positionPnl(p, getQuote(p.streamerSymbol))
    if (r.day !== undefined) day = (day ?? 0) + r.day
    if (r.open !== undefined) open = (open ?? 0) + r.open
    if (p.stale) old.push(`${nameOf(p.symbol, p.instrumentType)} (position)`)
    else if (p.multiplier === undefined) old.push(`${nameOf(p.symbol, p.instrumentType)} (contract size)`)
    else if (p.averageOpenPrice === undefined) old.push(`${nameOf(p.symbol, p.instrumentType)} (average cost)`)
    else if (!isLiveQuote(p.streamerSymbol)) old.push(nameOf(p.symbol, p.instrumentType))
    else if (r.day === undefined) old.push(`${nameOf(p.symbol, p.instrumentType)} (day P/L)`)
  }
  if (!known) old.push('positions closed today (day P/L)')
  const waiting = old.length ? `Not current: waiting for the price of ${old.slice(0, 3).join(', ')}${old.length > 3 ? ` and ${old.length - 3} more` : ''}` : undefined
  return { day, open, waiting }
}

/**
 * The day's and the open P&L of all `positions`, with what those `closed` today realized, redrawn at most every `ms`.
 * It asks for all their prices for as long as it is shown: a window streams
 * only what is asked for in that window.
 */
export function usePositionTotals(positions: Position[], closed: AccountSnapshot['closedToday'], ms: number) {
  const syms = useMemo(() => positions.map((p) => p.streamerSymbol ?? ''), [positions])
  useQuoteSubscriptions(syms)
  useThrottledQuotes(syms, ms)
  return positionTotals(positions, closed)
}

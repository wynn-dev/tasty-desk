// Quote and candle subscriptions tied to component lifetimes. The client
// replays them after every reconnect, so components subscribe once.
import { candleKey } from '@tasty-desk/core/quoteCodec'
import type { Candle } from '@tasty-desk/core/types'
import { useEffect, useState } from 'react'
import { mergeBars } from './bars'
import { call, clientRef, conn, onServer } from './conn'
import { netPrices, type NetPrices } from './pricing'
import { freshTick, quoteTick } from './quotes'
import { useStore } from './store'
import type { TicketDraft } from './ticket'
import { keepLearning, ticks, type Ticked, type TickTable } from './ticks'

/** Hold quote subscriptions for these streamer symbols while mounted. */
export function useQuoteSubs(symbols: readonly (string | undefined)[]) {
  const c = useStore(clientRef)
  const key = symbols.filter(Boolean).join('|')
  useEffect(() => {
    if (!c || !key) return
    const list = key.split('|')
    c.subscribeQuotes(list)
    return () => c.unsubscribeQuotes(list)
  }, [c, key])
}

/** What came for the candles that are held now, by key: the server sends a snapshot once, to whoever asked first. */
const held = new Map<string, { bars: Candle[] | null; count: number }>()
onServer('candles', (u) => {
  const h = held.get(u.key)
  if (!h) return
  if (u.snapshot) h.bars = [...u.candles]
  else if (h.bars) mergeBars(h.bars, u.candles)
})

/** A sparkline can use the chart's snapshot. A second subscriber might never get one. */
export function heldBars(key: string) {
  const bars = held.get(key)?.bars
  return bars && [...bars]
}

/** Candles for a symbol and period: snapshot first, then streaming updates. */
export function useCandles(
  streamerSymbol: string | undefined,
  period: string,
  fromTime: number,
  onUpdate: (bars: Candle[], snapshot: boolean) => void
) {
  const c = useStore(clientRef)
  useEffect(() => {
    if (!c || !streamerSymbol) return
    const key = candleKey(streamerSymbol, period, false)
    const off = onServer('candles', (u) => {
      if (u.key === key) onUpdate(u.candles, u.snapshot)
    })
    const h = held.get(key) ?? { bars: null, count: 0 }
    held.set(key, h)
    h.count++
    if (h.bars) onUpdate([...h.bars], true)
    c.subscribeCandles(streamerSymbol, period, fromTime, false)
    return () => {
      off()
      if (--h.count === 0) held.delete(key)
      c.unsubscribeCandles(streamerSymbol, period, false)
    }
    // fromTime is chosen once per symbol/period
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [c, streamerSymbol, period])
}

/** Learn the ticks of these instruments while shown, and what is known so far (for `stepPrice`). */
export function useTicks(insts: readonly (Ticked | undefined)[]): TickTable {
  // the server asks the brokerage, so not before that is connected
  const online = useStore(conn, (c) => c.state === 'ready' && c.status?.api === 'connected')
  const key = insts.map((i) => i?.symbol).join('|')
  useEffect(() => {
    if (!online) return
    const stops = insts.map((i) => i && keepLearning(i, (input) => call('symbols.resolve', { input })))
    return () => stops.forEach((stop) => stop?.())
    // the symbols say which
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [online, key])
  return useStore(ticks)
}

/**
 * The staged order's net prices, live. Kept in state: One reuses what a render
 * read from a store it does not subscribe to (spikes/one-desktop/REPORT.md, issue 3).
 */
export function useNetPrices(d: TicketDraft): NetPrices | null {
  useTicks(d.legs.map((l) => l.instrument))
  const [prices, setPrices] = useState(() => netPrices(d))
  useEffect(() => {
    const update = () => setPrices(netPrices(d))
    update()
    const offs = [quoteTick, freshTick, ticks].map((s) => s.subscribe(update))
    return () => offs.forEach((off) => off())
  }, [d])
  return prices
}

// Quote and candle subscriptions tied to component lifetimes. The client
// replays them after every reconnect, so components subscribe once.
import { candleKey } from '@tasty-desk/core/quoteCodec'
import type { Candle } from '@tasty-desk/core/types'
import { useEffect } from 'react'
import { clientRef, onServer } from './conn'
import { useStore } from './store'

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
    c.subscribeCandles(streamerSymbol, period, fromTime, false)
    return () => {
      off()
      c.unsubscribeCandles(streamerSymbol, period, false)
    }
    // fromTime is chosen once per symbol/period
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [c, streamerSymbol, period])
}

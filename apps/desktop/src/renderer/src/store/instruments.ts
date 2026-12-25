import { useEffect } from 'react'
import type { Instrument } from '@shared/types'
import { tasty } from '../api'
import { useStatus } from './app'
import { Box } from './box'

// What an order's legs lack to be priced: the name each has in the quote
// stream, and its ticks. Looked up once per symbol.

const found = new Box<ReadonlyMap<string, Instrument>>(new Map())
const asked = new Set<string>()
let arrived: [string, Instrument][] = []

function ask(symbol: string) {
  if (asked.has(symbol) || found.get().has(symbol)) return
  asked.add(symbol)
  tasty
    .resolve(symbol)
    .then((inst) => {
      if (!arrived.length)
        // many at once redraw once
        setTimeout(() => {
          const all = arrived
          arrived = []
          found.set(new Map([...found.get(), ...all]))
        }, 20)
      arrived.push([symbol, inst])
    })
    .catch(() => {})
    .finally(() => asked.delete(symbol))
}

/** The instruments known so far; the rest of `symbols` is looked up, again after a new connection where that failed. */
export function useInstruments(symbols: readonly string[]): ReadonlyMap<string, Instrument> {
  const session = useStatus()?.sessionId
  const key = symbols.join('\u0001')
  useEffect(() => {
    if (key) key.split('\u0001').forEach(ask)
  }, [key, session])
  return found.use()
}

/** Are quotes arriving: is there anything a price can be current by? */
export function useQuotesUp(): boolean {
  const s = useStatus()
  return s?.marketData === 'connected' && s.server?.state === 'connected'
}

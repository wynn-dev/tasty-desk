// The price step of an instrument, from one place. Watchlist items and orders
// don't carry it, so the server is asked once per symbol. While it is unknown
// no price is rounded to it or stepped by it: a cent is never assumed.
import { tickFor } from '@tasty-desk/core/orders'
import type { Instrument } from '@tasty-desk/core/types'
import { createStore } from './store'

export type Ticked = Pick<Instrument, 'symbol' | 'tickSize' | 'tickSizes'>
export type TickTable = ReadonlyMap<string, Ticked>

const has = (t: Ticked) => !!t.tickSizes?.length || !!t.tickSize

/** What the server said, by symbol. */
export const ticks = createStore<TickTable>(new Map())

/** The smallest step at this price; undefined when it is not known. In a render, pass the table `useTicks` returned. */
export function tickAt(inst: Ticked, price: number, table: TickTable = ticks.get()): number | undefined {
  const t = has(inst) ? inst : table.get(inst.symbol)
  return t && tickFor(t, price)
}

/** Ask the server for the tick of an instrument that came without one. */
export async function learnTick(inst: Ticked, resolve: (symbol: string) => Promise<Instrument>) {
  if (has(inst) || ticks.get().has(inst.symbol)) return
  const { symbol, tickSize, tickSizes } = await resolve(inst.symbol)
  const learnt = { symbol, tickSize, tickSizes }
  // under the symbol the answer is about
  if (has(learnt)) ticks.set((t) => new Map(t).set(symbol, learnt))
}

/** They came from a server this phone has left. */
export const clearTicks = () => ticks.set(new Map())

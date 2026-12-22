// The price step of an instrument, and the prices steps and drags land on, from
// one place. Watchlist items and orders don't carry their tick, so the server is
// asked once per symbol. While it is unknown no price is rounded to it or
// stepped by it: a cent is never assumed.
import type { ChartEngine } from '@tasty-desk/charts'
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

/**
 * The one price a step or a drag lands on: the next valid price above (1) or
 * below (-1) `raw`, or the nearest one (0). Undefined while the tick is not
 * known. What is shown, spoken, drawn, reviewed and sent for it is this price,
 * never rounded again. Tick tables are tiered (say 0.01 below $3, 0.05 from
 * there), so the tick is the one where the price lands: a threshold is a valid
 * price of both tiers, and going down from it uses the lower one.
 */
export function stepPrice(inst: Ticked, raw: number, dir: -1 | 0 | 1, table?: TickTable): number | undefined {
  const tick = tickAt(inst, raw + dir * 1e-9, table)
  if (!tick) return undefined
  let n = Math.round(raw / tick)
  // the nearest may be `raw` itself, or lie the other way
  if (dir > 0 && n * tick < raw + 1e-9) n++
  if (dir < 0 && n * tick > raw - 1e-9) n--
  return Math.max(0, Number((n * tick).toFixed(8)))
}

/** A step button: the price its tap sets, and how far that is from `from`. Undefined when there is none to go to. */
export function stepOf(inst: Ticked, from: number, dir: -1 | 1, table?: TickTable): { to: number; by: number } | undefined {
  const to = stepPrice(inst, from, dir, table)
  return to === undefined || to === from ? undefined : { to, by: Number(Math.abs(to - from).toFixed(8)) }
}

/** Lines dragged on this chart go to valid prices, drawn and reported as `stepPrice` gives them. False while those are not known. */
export function snapLines(engine: Pick<ChartEngine, 'setTickSize' | 'setPriceSnap'>, inst: Ticked, table?: TickTable): boolean {
  // the tick only sets the decimals of the axis: a stock's cents, an option's finest step
  const tick = tickAt(inst, 1, table)
  if (tick) engine.setTickSize(tick)
  engine.setPriceSnap(tick ? (raw) => stepPrice(inst, raw, 0, table) ?? raw : null)
  return !!tick
}

/** Ask the server for the tick of an instrument that came without one. */
export async function learnTick(inst: Ticked, resolve: (symbol: string) => Promise<Instrument>) {
  if (has(inst) || ticks.get().has(inst.symbol)) return
  const { symbol, tickSize, tickSizes } = await resolve(inst.symbol)
  const learnt = { symbol, tickSize, tickSizes }
  // under the symbol the answer is about
  if (has(learnt)) ticks.set((t) => new Map(t).set(symbol, learnt))
}

/**
 * Learn it, and after a failure or an answer without it ask again (2 s, 4 s …
 * a minute), so that one bad moment at the brokerage does not leave the steps
 * off. Returns how to stop.
 */
export function keepLearning(inst: Ticked, resolve: (symbol: string) => Promise<Instrument>): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  const ask = async (wait: number) => {
    await learnTick(inst, resolve).catch((e) => console.warn('tick', inst.symbol, e))
    if (!stopped && tickAt(inst, 0) === undefined) timer = setTimeout(() => void ask(Math.min(wait * 2, 60_000)), wait)
  }
  void ask(2_000)
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}

/** They came from a server this phone has left. */
export const clearTicks = () => ticks.set(new Map())

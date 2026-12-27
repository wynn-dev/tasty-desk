import type { Instrument, Position } from '@tasty-desk/core/types'
import { chooseLayout, type LayoutInput } from './layout'
import { readJson, writeJson } from './persist'
import type { PortfolioPart } from './state'
import { createStore } from './store'

/** A request to open a list, even before Portfolio mounts or the account arrives.
 * A plain tab change makes no request and restores the account's own choice. */
export const portfolioToShow = createStore<PortfolioPart | null>(null)

/** Use the contract itself for both the side chart and the explicit Chart button. */
export function positionSymbol(p: Position): Instrument | undefined {
  const { symbol, instrumentType, streamerSymbol, underlying, multiplier } = p
  if (streamerSymbol) return { symbol, instrumentType, streamerSymbol, underlying, multiplier }
}

/** On a compact screen, expanding a row leaves the symbol in the bar alone. */
export function besidePosition(p: Position, shape: LayoutInput | null) {
  if (shape && chooseLayout(shape).mode !== 'compact') return positionSymbol(p)
}

// Keep each list's own scroll offset, even after a restart. No figures, symbols or orders.
export function portfolioKey(server?: string, env?: string, account?: string) {
  return server && env && account ? 'td.portfolio.' + JSON.stringify([server, env, account]) : undefined
}

export function portfolioPlace(key?: string) {
  const saved = key && readJson<{ part: PortfolioPart; positions: number; orders: number }>(key)
  const place = {
    part: saved && saved.part === 'orders' ? 'orders' as const : 'positions' as const,
    positions: saved && saved.positions > 0 ? saved.positions : 0,
    orders: saved && saved.orders > 0 ? saved.orders : 0
  }
  return {
    place,
    select(part: PortfolioPart) {
      place.part = part
      if (key) writeJson(key, place)
    },
    scroll(part: PortfolioPart, y: number) {
      place[part] = Math.max(0, y)
      if (key) writeJson(key, place)
    }
  }
}

// The last list and each list's own scroll offset, even after a restart.
// No figures, symbols or orders are saved here.
import { readJson, writeJson } from './persist'
import type { PortfolioPart } from './state'
import { createStore } from './store'

/** A request to open a list, even before Portfolio mounts or the account arrives.
 * A plain tab change makes no request and restores the account's own choice. */
export const portfolioToShow = createStore<PortfolioPart | null>(null)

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

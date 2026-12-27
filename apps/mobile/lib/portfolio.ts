import type { Instrument, Position } from '@tasty-desk/core/types'
import { money } from './format'
import { ems, nameSize } from './gridFit'
import { chooseLayout, railed, type LayoutInput } from './layout'
import { readJson, writeJson } from './persist'
import { daySlot, slotWidth } from './slots'
import type { PortfolioPart } from './state'
import { createStore } from './store'

/** A request to open a list, even before Portfolio mounts or the account arrives.
 * A plain tab change makes no request and restores the account's own choice. */
export const portfolioToShow = createStore<PortfolioPart | null>(null)

/** Leave the native bar its margins and a 44 pt item for each button. The
 * regular-width tab strip and the Duo's rail keep the totals in the pane. */
export function titleRoom(shape: LayoutInput, several: boolean, scale: number) {
  if (shape.horizontal !== 'compact' || shape.hinge || railed(shape.insets)) return undefined
  if (scale > 1.3) return 0
  const room = shape.width - shape.insets.left - shape.insets.right - 48 - (several ? 88 : 44)
  return room >= 180 ? room : 0
}

/** A title view is 44 points high. Leave a stable slot for a moving profit
 * and put the whole day's line below a long total. */
export function titleFigures(room: number, several: boolean, scale: number, net?: number, day?: number) {
  const total = money(net, 0)
  const change = daySlot(day, net)
  const caption = Math.min(14, 12 * scale)
  const label = (several ? 6.25 : 3) * caption
  const stacked = ems(total) * 24 * scale + slotWidth(change, 15 * scale) + label + 12 > room
  const daily = stacked ? nameSize(change.widest, Math.floor(room - label - 4), Math.min(16, 15 * scale)) : 15 * scale
  return {
    stacked,
    total: stacked ? nameSize(total, room, Math.min(23, 22 * scale)) : 24 * scale,
    daily,
    caption,
    slot: slotWidth(change, daily)
  }
}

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

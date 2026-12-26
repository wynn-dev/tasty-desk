import { instrumentTypeOfSymbol, isOption, nameOfSymbol, underlyingSymbol } from '@shared/symbols'
import type { Instrument, LinkColor, PanelKind, Position, StagedOrder } from '@shared/types'
import { tasty } from './api'
import { openAlerts } from './components/Alerts'
import { cleanError } from './components/common'
import { menuAt, notice, openNext, type MenuItem, type MenuView } from './components/ContextMenu'
import { fmtQty } from './format'
import { accountBox, alertsBox, freshnessBox, linkTo, stageOrder, watchlistsBox } from './store/app'

// What the right-click menus share. Nothing here sends, changes or cancels an
// order: the ticket is filled, and what goes out is reviewed there as always.

/** This window's panels, as App lays them out. */
export interface Desk {
  /** Brings forward the panel of that kind in that link group, or, unlinked, the one on that symbol. False when there is none. */
  show: (kind: PanelKind, link: LinkColor, symbol?: string) => boolean
  add: (kind: PanelKind, params: Record<string, unknown>) => void
}
let desk: Desk = { show: () => false, add: () => {} }
export const setDesk = (d: Desk) => void (desk = d)

/** The bare instrument is enough for a ticket: it looks up ticks and multiplier itself, and the quote symbol where that is not known yet. */
export const bare = (symbol: string, instrumentType = instrumentTypeOfSymbol(symbol), streamerSymbol = ''): Instrument => ({ symbol, instrumentType, streamerSymbol })

/** Fills the ticket of this link group, and brings it forward. Says so when there is none. */
export function fillTicket(order: Omit<StagedOrder, 'id'>) {
  stageOrder(order, (taken) => {
    if (!taken) return notice('Nothing was put in a ticket: no open ticket has the same link color as this panel.')
    notice(null)
    if (!desk.show('ticket', order.color)) void showTicket(order.color)
  })
}

/** The ticket that took it is in another window: there it comes forward, or this one says where the order went. */
async function showTicket(link: LinkColor) {
  if (!(await tasty.showPanel('ticket', link))) notice('The order is in the ticket in another window.')
}

/** Fills the ticket with the order that ends this position. The ticket drops it as soon as the position is another one. */
export const closeOrder = (p: Position, color: LinkColor): Omit<StagedOrder, 'id'> => ({
  color,
  replace: true,
  legs: [{ instrument: bare(p.symbol, p.instrumentType, p.streamerSymbol), side: p.quantity > 0 ? 'sell' : 'buy', ratio: Math.abs(p.quantity) }],
  source: { kind: 'close', positionKey: p.key, quantity: p.quantity }
})

/** Closing what the account holds of a symbol; nothing when it holds none. */
export function closeItem(link: LinkColor, symbol: string): MenuItem | false {
  const p = accountBox.get().positions.find((x) => x.symbol === symbol)
  return !!p?.quantity && closeThis(p, link)
}
/** Not confirmed since the connection came back: how much is held, and which way, may be otherwise by now. */
export const cached = (p: Position) => !freshnessBox.get().live || !!p.stale
export const closeThis = (p: Position, link: LinkColor): MenuItem => ({
  label: 'Close position in ticket',
  hint: `${p.quantity > 0 ? 'sell' : 'buy'} ${fmtQty(Math.abs(p.quantity))}`,
  on: p.key,
  disabled: cached(p) ? 'Waiting for live account data: a cached position cannot be closed from here' : undefined,
  act: () => fillTicket(closeOrder(p, link))
})

/** Fills the ticket with a new order for one symbol, at its usual size. */
export const fillNew = (color: LinkColor, instrument: Instrument, side: 'buy' | 'sell', at: Pick<StagedOrder, 'price' | 'stop'> = {}) =>
  fillTicket({ color, replace: true, usualSize: true, legs: [{ instrument, side, ratio: 1 }], ...at })

/** Opens the list of columns the panel around `at` has a button for. */
export const columnsItem = (at: Element): MenuItem => {
  const button = at.closest('.panel')?.querySelector<HTMLElement>('.col-picker > button[aria-expanded]')
  return { label: 'Choose columns…', act: () => button?.getAttribute('aria-expanded') !== 'true' && button?.click() }
}

/** The menu of a column's heading. `hide`: absent for one that always stays. */
export const columnMenu = (at: Element, name = 'Columns', hide?: () => void): MenuView => ({
  title: name,
  items: [!!hide && { label: 'Hide this column', act: hide }, columnsItem(at)]
})

/** Shows a symbol in the chart or chain linked to this panel: the one there is, in whichever window, or a new one. */
export async function showIn(kind: PanelKind, link: LinkColor, symbol: string) {
  if (link !== 'none') {
    linkTo(link, symbol)
    if (desk.show(kind, link) || (await tasty.showPanel(kind, link))) return
    return desk.add(kind, { link })
  }
  if (desk.show(kind, link, symbol)) return
  try {
    const i = await tasty.resolve(symbol)
    desk.add(kind, { link, symbol: i.symbol, streamer: i.streamerSymbol, tick: i.tickSize })
  } catch (e) {
    notice(cleanError(e))
  }
}

/** What to show for a contract: its underlying, but a future itself, as its product (/ES) is the front month. */
export const shownFor = (c: { symbol?: string; instrumentType: string } | undefined, underlying: string) =>
  c?.symbol && (c.instrumentType.startsWith('Future') || !underlying) ? c.symbol : underlying

/** Chart, and option chain where there is one, of what `symbol` is about: an option's underlying. */
export function showItems(link: LinkColor, symbol: string): MenuItem[] {
  const about = underlyingSymbol(symbol)
  const chart: MenuItem = { label: `Chart ${about}`, act: () => void showIn('chart', link, about) }
  if (instrumentTypeOfSymbol(about) === 'Cryptocurrency') return [chart]
  return [chart, { label: `Option chain of ${about}`, act: () => void showIn('chain', link, about) }]
}

export const copyItem = (symbol: string): MenuItem => ({ label: isOption(instrumentTypeOfSymbol(symbol)) ? 'Copy option symbol' : 'Copy symbol', act: () => tasty.copyText(symbol) })

/** Opens the list of price alerts for exactly this contract. Nothing without one: an alert can't be on a spread. */
export const alertItem = (symbol: string | false | undefined): MenuItem | false => !!symbol && { label: 'Price alert…', disabled: alertsBox.get().locked, act: () => void alertOn(symbol) }
async function alertOn(symbol: string) {
  const at = menuAt()
  try {
    openAlerts(at, await tasty.resolve(symbol))
  } catch (e) {
    notice(cleanError(e), at)
  }
}

/** Looked up first, as the symbol picker does: what is saved keeps its quote symbol for good, and a panel may not know the right one yet. */
async function addTo(list: string, { symbol }: Instrument) {
  try {
    const i = await tasty.resolve(symbol)
    await tasty.editWatchlists({ op: 'add', list, item: { symbol: i.symbol, instrumentType: i.instrumentType, streamerSymbol: i.streamerSymbol } })
    notice(`${nameOfSymbol(i.symbol)} is in ${list} now.`, undefined, true)
  } catch (e) {
    notice(cleanError(e))
  }
}

/** Adds to the one watchlist there is, or asks which; nothing when it is in every one. `from`: the list the symbol is shown in. */
export function watchItem(i: Instrument, from?: string): MenuItem | false {
  const { lists, locked } = watchlistsBox.get()
  const others = lists.filter((l) => l.name !== from)
  const has = (l: (typeof lists)[number]) => l.items.some((x) => x.symbol === i.symbol)
  if (from === undefined ? lists.length > 0 && lists.every(has) : others.every(has)) return false
  if (others.length < 2) {
    const list = others[0]?.name ?? 'Main'
    return { label: `Add to watchlist ${list}`, disabled: locked, act: () => void addTo(list, i) }
  }
  const pick = (): MenuView => ({
    title: nameOfSymbol(i.symbol),
    detail: 'Add to a watchlist',
    items: watchlistsBox
      .get()
      .lists.filter((l) => l.name !== from)
      .map((l) => ({ label: l.name, checked: has(l), disabled: watchlistsBox.get().locked ?? has(l), act: () => void addTo(l.name, i) }))
  })
  return { label: from === undefined ? 'Add to watchlist…' : 'Add to another list…', disabled: locked, act: () => openNext(pick) }
}

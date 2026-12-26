import { listIndicators, newId, type ChartEngine } from '@tasty-desk/charts'
import { describeOpenOrder } from '@tasty-desk/core/orders'
import { instrumentTypeOfSymbol, nameOfSymbol } from '@shared/symbols'
import type { Instrument, LinkColor, Order } from '@shared/types'
import { bare, closeItem, copyItem, fillNew, showItems, watchItem } from '../../actions'
import { tasty } from '../../api'
import { atMenuPlace, openMenu, takeMenu } from '../../components/ContextMenu'
import { ALL_TOOLS } from './ChartTools'

/** The chart as it is now. */
export interface ChartNow {
  engine: ChartEngine | undefined
  symbol: string | undefined
  streamer: string | undefined
  link: LinkColor
  linked: Instrument | undefined
  orders: Order[]
  /** its bars are from the startup cache: its last price is not the market's */
  stale: boolean
  comparing: boolean
  /** why this device can neither change nor cancel orders */
  noChanges: string | undefined
  /** ask to cancel the order drawn there, or which of them */
  onCancel: (ids: string[]) => void
  /** why no alert can be set now */
  noAlerts: string | undefined
  /** set an alert at that price, or open the list for one */
  onAlert: (price?: number) => void
  onSettings: (indicator: string) => void
  onEditText: (drawing: string) => void
  onToolOff: () => void
}

/** Where the menu key opens the chart's menu when the pointer is on nothing that has one: at the last price. */
export function chartMenuPlace(engine: ChartEngine, host: HTMLElement, pointer: { x: number; y: number } | undefined) {
  const box = host.getBoundingClientRect()
  const hit = engine.hitTest((pointer?.x ?? 0) - box.left, (pointer?.y ?? 0) - box.top) // also brings the layout up to date
  const nothing = hit.kind === 'none' || hit.kind === 'time-axis' || hit.kind === 'separator' || (hit.kind === 'price-axis' && hit.pane !== 0)
  if (pointer && !nothing) return
  const { top, bottom } = engine.mainPane
  const y = engine.series.length ? engine.mainScale.toY(engine.series.close[engine.series.length - 1]!) : (top + bottom) / 2
  return { x: box.left + engine.plotWidth / 2, y: box.top + Math.max(top + 2, Math.min(bottom - 2, y)) }
}

/** What a right-click on the chart is about: the order, drawing or indicator there, the price axis, or else the price itself. */
export function openChartMenu(e: MouseEvent, host: HTMLElement, now: () => ChartNow) {
  const { engine, symbol, streamer, link, linked, stale } = now()
  if (!engine || !symbol || !streamer) return
  // as Escape does
  if (engine.drawingTool) return takeMenu(e), now().onToolOff()
  const box = host.getBoundingClientRect()
  const x = e.clientX - box.left
  const y = e.clientY - box.top
  const hit = engine.hitTest(x, y)
  /** why the chart is no longer the one the menu was opened on */
  const other = () => (!now().engine ? 'This chart was closed.' : now().symbol !== symbol ? `The chart now shows ${now().symbol ? nameOfSymbol(now().symbol!) : 'nothing'}.` : undefined)

  // By keyboard it is about the last price, whatever else is drawn there.
  const placed = atMenuPlace()
  const ids = placed ? [] : engine.ordersAt(x, y)
  if (ids.length)
    return openMenu(e, () => {
      const at = ids.flatMap((id) => now().orders.find((o) => o.id === id) ?? [])
      const gone = other() ?? (at.length < ids.length ? (ids.length > 1 ? 'One of these orders is no longer working.' : `Order #${ids[0]} is no longer working.`) : undefined)
      if (gone) return gone
      const one = at.length === 1 ? at[0] : undefined
      const can = at.filter((o) => o.cancellable)
      return {
        title: one ? describeOpenOrder(one) : `${at.length} orders at this price`,
        items: [
          {
            label: one ? 'Cancel order…' : 'Cancel one of them…',
            danger: true,
            disabled: now().noChanges ?? (can.length ? undefined : 'tastytrade does not let this order be cancelled now.'),
            act: () => now().onCancel(can.map((o) => o.id))
          },
          'line',
          one && { label: 'Copy order number', act: () => tasty.copyText(one.id) },
          !one && copyItem(symbol)
        ]
      }
    })

  if (!placed && hit.kind === 'drawing') {
    engine.select(hit.id)
    return openMenu(e, () => {
      const d = other() ? undefined : engine.getDrawings().find((d) => d.id === hit.id)
      if (!d) return other() ?? 'This drawing was removed.'
      return {
        title: ALL_TOOLS.find((t) => t.type === d.type)?.label ?? 'Drawing',
        items: [
          d.type === 'text' && { label: 'Edit text…', act: () => now().onEditText(d.id) },
          { label: d.locked ? 'Unlock' : 'Lock in place', act: () => engine.updateDrawing(d.id, { locked: !d.locked }) },
          { label: 'Remove', hint: '⌫', act: () => engine.removeDrawing(d.id) }
        ]
      }
    })
  }

  const indicator = placed ? undefined : engine.indicatorAt(x, y)
  if (indicator)
    return openMenu(e, () => {
      const c = other() ? undefined : engine.getIndicators().find((i) => i.id === indicator)
      const def = c && listIndicators().find((d) => d.type === c.type)
      if (!c || !def) return other() ?? 'This indicator was removed.'
      return {
        title: def.label({ ...def.defaults, ...c.params }),
        items: [
          def.params.length > 0 && { label: 'Settings…', act: () => now().onSettings(c.id) },
          { label: c.hidden ? 'Show' : 'Hide', act: () => engine.setIndicatorHidden(c.id, !c.hidden) },
          { label: 'Remove', act: () => engine.removeIndicator(c.id) }
        ]
      }
    })

  const reset = {
    label: 'Reset the view',
    act: () => {
      engine.setAutoScale(true)
      engine.scrollToLatest()
    }
  }
  if (hit.kind === 'price-axis' && hit.pane === 0)
    return openMenu(e, () => {
      const { mode, autoScale } = engine.mainScale
      const fixed = now().comparing ? 'A comparison is always in percent.' : undefined
      return (
        other() ?? {
          title: 'Price scale',
          items: [
            { label: 'Fit to the bars', checked: autoScale, act: () => engine.setAutoScale(!autoScale) },
            { label: 'Logarithmic', checked: mode === 'log', disabled: fixed, act: () => engine.setPriceScaleMode(mode === 'log' ? 'normal' : 'log') },
            { label: 'Percent', checked: mode === 'percent', disabled: fixed, act: () => engine.setPriceScaleMode(mode === 'percent' ? 'normal' : 'percent') },
            'line',
            reset
          ]
        }
      )
    })

  // an alert's line is at a price like any other
  if (!placed && hit.kind !== 'alert' && (hit.kind !== 'pane' || hit.pane !== 0)) return
  /** Until its bars are here, the chart has no prices: what its scale says is nothing, or another symbol's. */
  const priced = engine.series.length > 0 && engine.symbol === symbol
  const point = engine.pointAt(x, y, 'off')
  const pointed = placed && priced ? engine.series.close[engine.series.length - 1]! : point.price
  const level = priced ? Number((Math.round(pointed / engine.tickSize) * engine.tickSize).toFixed(8)) : 0
  const price = engine.formatPrice(level)
  // This price was read before a future's tick was known, and stays the menu's: it may be one that never trades.
  const early = now().noAlerts && 'Open this menu again to set an alert here.'
  const last = stale ? undefined : engine.series.close[engine.series.length - 1]
  const instrument = linked ?? bare(symbol, instrumentTypeOfSymbol(symbol), streamer)
  const fill = (side: 'buy' | 'sell', stop: boolean) => () => fillNew(link, instrument, side, stop ? { stop: level } : { price: level })
  // Which side of the market the price was on when the menu opened: what the items say does not swap under the pointer.
  const below = last !== undefined && level < last
  const above = last !== undefined && level > last
  openMenu(
    e,
    () =>
      other() ?? {
        title: priced ? `${nameOfSymbol(symbol)} at ${price}` : nameOfSymbol(symbol),
        items: [
          level > 0 && !above && { label: `Buy limit ${price} in ticket`, act: fill('buy', false) },
          level > 0 && !below && { label: `Sell limit ${price} in ticket`, act: fill('sell', false) },
          level > 0 && below && { label: `Sell stop ${price} in ticket`, act: fill('sell', true) },
          level > 0 && above && { label: `Buy stop ${price} in ticket`, act: fill('buy', true) },
          closeItem(link, symbol),
          'line',
          // by keyboard the menu is at the last price, where an alert has nothing to wait for: the list takes any other
          priced && (placed ? { label: 'Price alert…', act: () => now().onAlert() } : { label: `Alert at ${price}`, hint: '⌥A', disabled: now().noAlerts ?? early, act: () => now().onAlert(level) }),
          priced && { label: 'Horizontal line here', hint: '⌥H', act: () => engine.addDrawing({ id: newId('d'), type: 'hline', points: [{ time: point.time, price: level }] }) },
          priced && { label: `Copy price ${price}`, act: () => tasty.copyText(price) },
          'line',
          ...showItems(link, symbol).slice(1),
          watchItem(instrument),
          reset
        ]
      }
  )
}

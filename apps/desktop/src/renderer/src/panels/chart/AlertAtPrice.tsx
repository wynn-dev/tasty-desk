import { useEffect, useRef, type RefObject } from 'react'
import type { ChartEngine, CrosshairInfo } from '@tasty-desk/charts'
import { priceText } from '@tasty-desk/core/orderWords'
import { Icon } from '../../components/common'

/** `price` on the chart's tick, without the noise of floating point. */
export const onTick = (engine: ChartEngine, price: number) => Number((Math.round(price / engine.tickSize) * engine.tickSize).toFixed(8))

/**
 * A bell beside the price axis, at the height of the pointer: a click sets an
 * alert at that price. It gives way to an order's or an alert's line, so it is
 * never over a cancel button. Moved by hand, as it follows every pointer move.
 */
export function AlertAtPrice({ engine, moves, busy, onSet }: {
  engine: ChartEngine
  /** the chart calls it for every move of the crosshair */
  moves: RefObject<(info: CrosshairInfo | null) => void>
  /** a drawing tool is in hand */
  busy: boolean
  onSet: (price: number) => void
}) {
  const button = useRef<HTMLButtonElement>(null)
  const words = useRef<HTMLSpanElement>(null)
  const price = useRef(NaN)
  const hide = () => button.current && (button.current.hidden = true)

  useEffect(() => {
    moves.current = (info) => {
      const b = button.current
      if (!b) return
      // the pointer went from the chart onto the bell
      if (!info) return void requestAnimationFrame(() => b.matches(':hover') || hide())
      const at = engine.hitTest(engine.plotWidth - 14, info.y).kind
      price.current = onTick(engine, info.price)
      b.hidden = busy || info.pane !== 0 || (at !== 'pane' && at !== 'drawing') || !engine.series.length
      if (b.hidden) return
      b.style.transform = `translateY(${Math.round(info.y) - 10}px)`
      b.style.right = `calc(100% - ${engine.plotWidth - 1}px)`
      words.current!.textContent = `Alert at ${priceText(price.current)}`
    }
    return () => void (moves.current = () => {})
  }, [engine, busy])

  return (
    // not in the tab order: Alt+A does the same, and the list takes any price
    <button ref={button} hidden tabIndex={-1} className="alert-at" data-alerts onPointerLeave={hide} onClick={() => (hide(), onSet(price.current))}>
      <span ref={words} />
      <Icon name="bell" size={13} />
    </button>
  )
}

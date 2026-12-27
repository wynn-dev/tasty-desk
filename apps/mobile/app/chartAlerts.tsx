// Price alerts on one chart: their lines, setting one where a finger held, and
// for a few seconds the word that it is set, with Undo, in the bar. An alert is
// no order and can send none (lib/alerts.ts).
import type { ChartEngine } from '@tasty-desk/charts'
import type { Instrument } from '@tasty-desk/core/types'
import { useEffect, useMemo, useState } from 'react'
import { alertsLocked, alertsOn, moveAlert, removeAlerts, setAlert, useAlerts } from '../lib/alerts'
import { useBarTake } from '../lib/barTakes'
import { conn } from '../lib/conn'
import { haptic } from '../lib/haptics'
import { useStore } from '../lib/store'
import { Sign } from './Sign'

const SAID_MS = 5000

/** The last price of the bars on it. */
export const lastClose = ({ series }: ChartEngine): number | undefined => (series.length ? series.close[series.length - 1] : undefined)

interface Said {
  title: string
  more?: string
  undo?: () => void
}

/** `refuse`: says why something did not happen, in the server's words. */
export function useChartAlerts(engine: ChartEngine, symbol: Instrument, shown: boolean, refuse: (why: string) => void) {
  const list = useAlerts()
  const locked = !!useStore(conn, alertsLocked)
  const here = useMemo(() => alertsOn(list, symbol), [list, symbol])
  const [redraw, setRedraw] = useState(0)
  useEffect(
    () => engine.setAlerts(here.map((a) => ({ id: a.id, price: a.price, label: 'Alert', reached: !!a.reached, draggable: !locked && !a.reached }))),
    [engine, here, locked, redraw]
  )
  const [said, say] = useState<Said | null>(null)
  useEffect(() => {
    if (!said) return
    const t = setTimeout(() => say(null), SAID_MS)
    return () => clearTimeout(t)
  }, [said])
  useBarTake('alert', useMemo(() => (shown && said ? <SaidInBar {...said} /> : null), [shown, said]))

  const failed = (e: unknown) => {
    haptic.error()
    refuse((e as Error).message)
  }
  const remove = (ids: string[]) => void removeAlerts(ids).catch(failed)
  return {
    alerts: here,
    locked,
    say,
    remove,
    async set(price: number) {
      const last = lastClose(engine)
      try {
        const a = await setAlert(symbol, price)
        haptic.tap('light')
        const away = last === undefined ? undefined : engine.formatPrice(Math.abs(a.price - last))
        say({
          title: `Alert set at ${engine.formatPrice(a.price)}`,
          more: away && `${away} ${a.price < last! ? 'below' : 'above'} the price`,
          undo() {
            haptic.warn()
            say(null)
            remove([a.id])
          }
        })
      } catch (e) {
        failed(e)
      }
    },
    move: (id: string, price: number) =>
      void moveAlert(id, price).catch((e) => {
        failed(e)
        // back where the server has it
        setRedraw((n) => n + 1)
      })
  }
}

function SaidInBar({ title, more, undo }: Said) {
  return (
    <div className="barRow" style={{ padding: '0 6px 0 14px', gap: 10 }} role="status" data-testid="alert-set">
      <Sign name="checkmark" size={16} tone="accent" />
      <span className="barLines">
        <span className="saidTitle">{title}</span>
        {more ? <span className="barPrice muted">{more}</span> : null}
      </span>
      <span className="grow" />
      {undo ? (
        <button type="button" className="barInterval" style={{ padding: '0 14px' }} data-testid="alert-undo" onClick={undo}>
          Undo
        </button>
      ) : null}
    </div>
  )
}

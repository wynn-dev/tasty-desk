// What belongs on every screen: a refused connection, a pairing link that was
// not used, an exit a bracket lost, what became of an order whose ticket is
// gone from the screen, a price alert that was reached. They float above the
// bar, over a full screen chart too, and never push anything. One about an
// order leaves by itself only when it went as asked.
import type { PriceAlert } from '@tasty-desk/core/types'
import { useEffect, useRef, useState } from 'react'
import { reachedAlerts, reachedWords, seenAlert } from '../lib/alerts'
import { barTakes, onChart } from '../lib/barTakes'
import { noticesAt } from '../lib/chartFit'
import { conn } from '../lib/conn'
import { barInColumn, noticesMost, panesIn, underBars } from '../lib/layout'
import { asking, barSheet, orderToShow, ticketOpen } from '../lib/nav'
import { opened } from '../lib/openedLink'
import { selectSymbol, ui } from '../lib/state'
import { useStore } from '../lib/store'
import { useLostExits, useResults, type Notice } from './Answers'
import { NoticeStrip } from './NoticeStrip'
import { barInsets } from './Page'
import { windowShape } from './reserve'
import { useSize } from './size'
import { useTicketBeside } from './TicketPlace'
import { useDark } from './theme'

/** How many stand in view before the rest is asked for. */
const FEW = 2
const ALERT_MS = 6000
/** The chart's strip of tools (ChartPanel, .plotBar) with the times below it: notices stand above. */
const STRIP = 28 + 8 + 52

/** The most important first, so that those in view are never the lesser ones. */
function useNotices(): Notice[] {
  const failed = useStore(conn, (c) => c.state === 'failed')
  const link = useStore(opened, (o) => !!o && 'unused' in o)
  const [newest, ...older] = useResults()
  const lost = useLostExits()
  const alerts = useStore(reachedAlerts)
  return [
    ...(failed ? [{ key: 'refused', node: <Refused /> }] : []),
    // these two answer what was just done
    ...(newest ? [newest] : []),
    ...(link ? [{ key: 'link', node: <UnusedLink /> }] : []),
    ...lost,
    ...older,
    ...alerts.map((a) => ({ key: `alert-${a.id}`, node: <Reached alert={a} /> }))
  ]
}

/** Over the screens: above the bar, or at the top while a sheet or a screen's question has the bottom. */
export function FloatingNotices() {
  const list = useNotices()
  const bars = useStore(barInsets)
  const shape = useStore(windowShape)
  const beside = useTicketBeside()
  const ticket = useStore(ticketOpen)
  const writing = ticket && !beside
  const asked = useStore(asking)
  const sheet = useStore(barSheet, (s) => !!s) || writing || asked
  const { tab, panes: sizes, chartFullscreen: full } = useStore(ui)
  const strip = useStore(barTakes, (t) => !!onChart(t, { ticket, full }))
  const dark = useDark()
  const [all, setAll] = useState(false)
  const many = list.length > FEW
  // what one of them opened is not covered by all of them
  const shown = useStore(orderToShow)
  useEffect(() => setAll(false), [shown])
  useEffect(() => {
    if (!many) setAll(false)
  }, [many])
  const box = useRef<HTMLDivElement | null>(null)
  const { h } = useSize(box)
  // beside a list they stand over the chart, as the bar does
  const column = !!shape && barInColumn(shape) && !full
  const { chart } = shape && column ? panesIn(shape, tab, { ticket, full, sizes, insets: bars }) : {}
  const left = Math.max(bars.left, chart?.x ?? 0)
  const end = Math.min((shape?.width ?? 0) - bars.right, chart ? chart.x + chart.width : Infinity)
  // on the chart's floor, which is lower while the ticket is beside it and no bar is up
  const bottom = (column ? underBars(bars, ticket, false, tab === 'search') : bars).bottom + (strip ? STRIP : 0)
  const x = left + 8
  const width = Math.min(end - left - 16, 440)
  const there = !!shape && list.length > 0 && h > 0
  const y = sheet ? bars.top + 8 : (shape?.height ?? 0) - bottom - 8 - h
  useEffect(() => {
    if (!there) return
    noticesAt.set({ x, y, width, height: h })
    return () => noticesAt.set(null)
  }, [there, x, y, width, h])
  if (!list.length || !shape) return null
  return (
    <div
      ref={box}
      className={dark ? 'td bare notices' : 'td td-light bare notices'}
      style={{ left: x, ...(sheet ? { top: bars.top + 8 } : { bottom: bottom + 8 }), width }}
      data-testid="notices"
    >
      {many ? (
        <button type="button" className="noticesMore" onClick={() => setAll(!all)} data-testid="notices-count">
          {all ? 'Show fewer' : `${list.length - FEW} more`}
        </button>
      ) : null}
      <div className="noticesList" style={{ maxHeight: noticesMost(shape.height) }} data-testid="notices-list">
        {(all ? list : list.slice(0, FEW)).map((n) => (
          <div key={n.key}>{n.node}</div>
        ))}
      </div>
    </div>
  )
}

function Refused() {
  const c = useStore(conn)
  return (
    <NoticeStrip sign="bad" title={c.closeCode === 4403 ? 'This iPhone was removed from the server' : 'The server refused this iPhone'} testID="refused-banner">
      <span className="noticeMore">{c.closeCode === 4403 ? 'Unpair in Settings and pair again.' : c.error}</span>
    </NoticeStrip>
  )
}

/** A pairing link was opened while this iPhone is paired (lib/openedLink.ts): it changed nothing, and nothing of it is kept. */
function UnusedLink() {
  const server = useStore(conn, (c) => c.pairing?.serverName ?? c.pairing?.url)
  return (
    <NoticeStrip sign="wait" title="The pairing link was not used" onClose={() => opened.set(null)} testID="link-unused">
      <span className="noticeMore">{`This iPhone is already paired with ${server ?? 'a server'}. Nothing was changed, and the link was not kept. To pair with another server, unpair in Settings first.`}</span>
    </NoticeStrip>
  )
}

/** It leaves by itself: the chart and the list keep saying it. */
function Reached({ alert: a }: { alert: PriceAlert }) {
  useEffect(() => {
    const t = setTimeout(() => seenAlert(a.id), ALERT_MS)
    return () => clearTimeout(t)
  }, [a.id])
  const open = () => {
    selectSymbol({ symbol: a.symbol, instrumentType: a.instrumentType, streamerSymbol: a.streamerSymbol }, 'chart')
    seenAlert(a.id)
  }
  return <NoticeStrip sign="alert" title={reachedWords(a)} onOpen={open} onClose={() => seenAlert(a.id)} testID="alert-reached" />
}

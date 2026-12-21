import './desk.css'
import { useCommand } from 'one'
import { openWindow, useWindow, useWindows } from 'one/desktop'
import { useEffect, useRef, useState } from 'react'
import { activePanel, addPanel, deskIds, returnDesk, seedBenchDesks, seedDemoDesk, serialize, setDesk, type PanelKind } from '../lib/dock'
import { flags } from '../lib/flags'
import { setChainHalf, setFlushMode, stats, startMarket } from '../lib/market'
import { markDeskMounted, startPerfProbe } from '../lib/perf'
import { arrangementKey, listScreens, placeWindow, windowFrames } from '../lib/placement'
import { Dock, popOut } from './Dock'

// One JS context serves every window: start the market and the probe once.
setChainHalf(flags.chainHalf)
setFlushMode(flags.flush, flags.perFrame)
export const demoPopout = flags.demo === 'dock' ? seedDemoDesk() : (seedBenchDesks(), null)
startMarket(flags.rate)
startPerfProbe()

const ADD: [string, PanelKind, object][] = [
  ['panel.watchlist', 'watchlist', {}],
  ['panel.chart', 'chart', { symbol: 'SPY', period: 300 }],
  ['panel.chain', 'chain', { symbol: 'SPY' }],
  ['panel.ticket', 'ticket', { symbol: 'SPY' }],
  ['panel.positions', 'positions', {}],
  ['panel.orders', 'orders', {}],
  ['panel.timesales', 'timesales', { symbol: 'SPY' }]
]

let deskSeq = 3

export function Desk({ deskId, home = 'w1' }: { deskId: string; home?: string }) {
  const win = useWindow()
  const frame = useRef<HTMLElement | null>(null)

  useEffect(() => {
    win.setAppearance('dark')
    // unique titles: the placement code finds NSWindows by title
    win.setTitle(`Tasty Desk — ${deskId}`)
    markDeskMounted(deskId)
    if (flags.place && deskId === 'w2')
      void (async () => {
        console.log(`PLACE screens ${JSON.stringify(await listScreens())}`)
        console.log(`PLACE arrangement ${await arrangementKey()}`)
        const ok = await placeWindow('Tasty Desk — w2', { x: 120, y: 90, width: 900, height: 560 })
        console.log(`PLACE moved=${ok} frames ${JSON.stringify(await windowFrames())}`)
      })()
    // a pop-out or extra desk hands its panels back to its home desk when it closes
    if (deskId !== 'w1' && deskId !== 'w2') return win.onCloseRequest(() => returnDesk(deskId, home))
    return undefined
  }, [deskId])

  for (const [id, kind, extra] of ADD) useCommand(id, () => addPanel(deskId, kind, extra))
  useCommand('panel.popout', () => {
    const pid = activePanel(deskId)
    if (pid) popOut(pid)
  })
  useCommand('desk.new', () => {
    const id = `w${deskSeq++}`
    setDesk(id, null)
    void openWindow('desk', { desk: id }, { presentation: 'window' })
  })
  // Save the dock layout and window frames under the current monitor arrangement.
  useCommand('layout.save', () => {
    void (async () => console.log(`LAYOUT ${JSON.stringify({ arrangement: await arrangementKey(), frames: await windowFrames(), layout: JSON.parse(serialize()) })}`))()
  })
  useCommand('ticket.focus', () => {
    const el = frame.current?.querySelector('.sym-input')
    el?.focus()
  })

  return (
    <main ref={frame} className="desk">
      <TopStrip deskId={deskId} />
      {flags.noDock ? <div style={{ flex: 1 }} /> : <Dock deskId={deskId} frame={frame} />}
      {flags.noStatus ? null : <StatusBar />}
    </main>
  )
}

function TopStrip({ deskId }: { deskId: string }) {
  return (
    <div className="strip">
      <span className="brand">Tasty Desk</span>
      <span className="env-tag">SIMULATOR</span>
      <span className="muted">5WT00001</span>
      <span className="muted">· {deskId}</span>
      <span className="spacer" />
      {(
        [
          ['Net Liq', '$92,479.71', ''],
          ['Day P&L', '$911.00', 'up'],
          ['Cash', '$100,000.00', ''],
          ['Option BP', '$73,543.62', ''],
          ['Stock BP', '$147,087.24', '']
        ] as const
      ).map(([k, v, c]) => (
        <span key={k} className="kv">
          <span className="kv-k">{k}</span>
          <span className={`kv-v ${c}`}>{v}</span>
        </span>
      ))}
    </div>
  )
}

function StatusBar() {
  const windows = useWindows()
  const [rate, setRate] = useState({ events: 0, subs: 0 })
  useEffect(() => {
    let prev = stats.events
    const id = setInterval(() => {
      setRate({ events: stats.events - prev, subs: stats.subscriptions })
      prev = stats.events
    }, 1000)
    return () => clearInterval(id)
  }, [])
  return (
    <div className="statusbar">
      <span className="env-tag">SIMULATOR</span>
      <span className="dot" />
      <span>Quotes (synthetic)</span>
      <span>
        {rate.events.toLocaleString('en-US')} ev/s · {rate.subs} subs
      </span>
      <span className="spacer" />
      <span>
        {windows.length} windows · desks {deskIds().length}
      </span>
      <span>One 3.18 · native</span>
    </div>
  )
}

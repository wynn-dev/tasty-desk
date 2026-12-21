import { useEffect, useRef, useState } from 'react'
import type { TimeSale } from '@shared/types'
import { tasty } from '../api'
import { Empty, LinkPicker, SymbolInput, Toolbar } from '../components/common'
import { fmtPrice, fmtTime } from '../format'
import { setLinked, useLinked, useStatus } from '../store/app'
import type { BaseParams, PanelProps } from './types'

const MAX = 300

export function TimeSales({ params, update, setTitle }: PanelProps<BaseParams & { symbol?: string; streamer?: string }>) {
  const linked = useLinked(params.link)
  const status = useStatus()
  const symbol = linked?.symbol ?? params.symbol
  const streamer = linked?.streamerSymbol ?? params.streamer
  const [rows, setRows] = useState<TimeSale[]>([])
  const buf = useRef<TimeSale[]>([])
  const raf = useRef<number | null>(null)

  useEffect(() => setTitle(symbol ? `T&S · ${symbol}` : 'Time & Sales'), [symbol, setTitle])

  useEffect(() => {
    if (!streamer) return
    buf.current = []
    setRows([])
    tasty.subscribeTimeSales(streamer)
    const off = tasty.on('timesales', (u) => {
      if (u.symbol !== streamer) return
      // newest first, capped
      const next = [...u.items].reverse().concat(buf.current)
      buf.current = next.length > MAX ? next.slice(0, MAX) : next
      if (raf.current === null)
        raf.current = requestAnimationFrame(() => {
          raf.current = null
          setRows(buf.current)
        })
    })
    return () => {
      off()
      tasty.unsubscribeTimeSales(streamer)
      if (raf.current !== null) cancelAnimationFrame(raf.current)
      raf.current = null
    }
  }, [streamer, status?.sessionId])

  return (
    <div className="panel">
      <Toolbar>
        <LinkPicker value={params.link} onChange={(link) => update({ link })} />
        <SymbolInput
          initial={symbol ?? ''}
          onResolve={(inst) => (params.link !== 'none' ? setLinked(params.link, inst) : update({ symbol: inst.symbol, streamer: inst.streamerSymbol }))}
        />
      </Toolbar>
      {!streamer ? (
        <Empty>Enter a symbol</Empty>
      ) : !rows.length ? (
        <Empty>Waiting for prints…</Empty>
      ) : (
        <div className="scroll">
          <table className="grid tight">
            <thead>
              <tr>
                <th>Time</th>
                <th className="num">Price</th>
                <th className="num">Size</th>
                <th>Ex</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                // Colour by aggressor when known (at ask = buy, at bid = sell), else by tick direction.
                const prev = rows[i + 1]
                const dir = r.side === 'BUY' ? 'up' : r.side === 'SELL' ? 'down' : prev ? (r.price > prev.price ? 'up' : r.price < prev.price ? 'down' : '') : ''
                return (
                  <tr key={`${r.time}-${i}`} className={`ts-${dir || 'flat'}`}>
                    <td className="muted mono">{fmtTime(r.time)}</td>
                    <td className={`num ${dir}`}>{fmtPrice(r.price)}</td>
                    <td className="num">{r.size}</td>
                    <td className="muted">{r.exchange}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

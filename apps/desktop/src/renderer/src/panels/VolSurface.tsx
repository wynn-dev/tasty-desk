import { useEffect, useState } from 'react'
import { underlyingSymbol } from '@shared/symbols'
import type { VolSurface as Surface } from '@shared/types'
import { Empty, LinkPicker, Toolbar } from '../components/common'
import { watchSurface } from '../store/analytics'
import { useLinked } from '../store/app'
import type { PanelProps } from './types'

const pct = (v: number | undefined) => (v === undefined ? '—' : (v * 100).toFixed(1))

/** Live term structure of the linked underlying (the charted surface builds on this feed). */
export function VolSurface({ params, update, setTitle }: PanelProps) {
  const linked = useLinked(params.link)?.symbol
  const symbol = linked && underlyingSymbol(linked)
  const [surface, setSurface] = useState<Surface>()
  useEffect(() => setTitle(symbol ? `Vol Surface · ${symbol}` : 'Vol Surface'), [symbol, setTitle])
  useEffect(() => {
    setSurface(undefined)
    return symbol ? watchSurface(symbol, setSurface) : undefined
  }, [symbol])
  return (
    <div className="panel">
      <Toolbar>
        <LinkPicker value={params.link} onChange={(link) => update({ link })} />
      </Toolbar>
      {!symbol ? (
        <Empty>Pick an underlying (AAPL, SPY, /ES…)</Empty>
      ) : surface?.state === 'error' ? (
        <Empty>{surface.error ?? 'No surface for this symbol'}</Empty>
      ) : !surface?.expiries.length ? (
        <Empty>Sampling {symbol} volatility…</Empty>
      ) : (
        <div className="scroll">
          <table className="grid">
            <thead>
              <tr>
                <th>Expiration</th>
                <th>DTE</th>
                <th>ATM IV</th>
                <th>25Δ RR</th>
                <th>25Δ Fly</th>
              </tr>
            </thead>
            <tbody>
              {surface.expiries.map((e) => (
                <tr key={`${e.root ?? ''}${e.date}`}>
                  <td>{e.date}</td>
                  <td>{e.dte}</td>
                  <td>{pct(e.atmIv)}</td>
                  <td>{pct(e.rr25)}</td>
                  <td>{pct(e.bf25)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

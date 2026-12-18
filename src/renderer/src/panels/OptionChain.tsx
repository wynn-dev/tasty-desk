import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import { quoteMid } from '@shared/orders'
import type { ChainExpiration, ChainStrike, Instrument, InstrumentType, OptionChain as Chain } from '@shared/types'
import { tasty } from '../api'
import { cleanError, Empty, LinkPicker, PriceCell, Seg, SymbolInput, Toolbar } from '../components/common'
import { fmtInt, fmtPrice } from '../format'
import { setLinked, useLinked } from '../store/app'
import { useQuote } from '../store/quotes'
import type { BaseParams, PanelProps } from './types'

export interface ChainParams extends BaseParams {
  expiration?: string
  window?: number
  symbol?: string
}

type Pick = (inst: Instrument, side: 'buy' | 'sell', append: boolean, price?: number) => void

const pct = (v?: number) => (v === undefined ? '—' : (v * 100).toFixed(1))
const dlt = (v?: number) => (v === undefined ? '—' : v.toFixed(2))

const StrikeRow = memo(function StrikeRow({
  s,
  optType,
  itmCall,
  atm,
  onPick
}: {
  s: ChainStrike
  optType: InstrumentType
  itmCall: boolean
  atm: boolean
  onPick: Pick
}) {
  const c = useQuote(s.callStreamer)
  const p = useQuote(s.putStreamer)
  const call: Instrument = { symbol: s.call, instrumentType: optType, streamerSymbol: s.callStreamer }
  const put: Instrument = { symbol: s.put, instrumentType: optType, streamerSymbol: s.putStreamer }
  const click = (inst: Instrument, side: 'buy' | 'sell', price?: number) => (e: React.MouseEvent) => onPick(inst, side, e.shiftKey || e.metaKey, price)
  return (
    <tr className={atm ? 'atm' : ''}>
      <td className={`num muted ${itmCall ? 'itm' : ''}`}>{fmtInt(c?.openInterest)}</td>
      <td className={`num ${itmCall ? 'itm' : ''}`}>{dlt(c?.delta)}</td>
      <td className={`num muted ${itmCall ? 'itm' : ''}`}>{pct(c?.iv)}</td>
      <PriceCell value={c?.bid} className={`bid ${itmCall ? 'itm' : ''}`} onClick={click(call, 'sell', c?.bid)} title="Sell call (shift: add leg)" />
      <PriceCell value={c?.ask} className={`ask ${itmCall ? 'itm' : ''}`} onClick={click(call, 'buy', c?.ask)} title="Buy call (shift: add leg)" />
      <td className="strike">{fmtPrice(s.strike, s.strike % 1 ? 2 : 0)}</td>
      <PriceCell value={p?.bid} className={`bid ${!itmCall ? 'itm' : ''}`} onClick={click(put, 'sell', p?.bid)} title="Sell put (shift: add leg)" />
      <PriceCell value={p?.ask} className={`ask ${!itmCall ? 'itm' : ''}`} onClick={click(put, 'buy', p?.ask)} title="Buy put (shift: add leg)" />
      <td className={`num muted ${!itmCall ? 'itm' : ''}`}>{pct(p?.iv)}</td>
      <td className={`num ${!itmCall ? 'itm' : ''}`}>{dlt(p?.delta)}</td>
      <td className={`num muted ${!itmCall ? 'itm' : ''}`}>{fmtInt(p?.openInterest)}</td>
    </tr>
  )
})

export function OptionChain({ params, update, setTitle }: PanelProps<ChainParams>) {
  const linked = useLinked(params.link)
  const [local, setLocal] = useState<Instrument | undefined>()
  // Options themselves can't be an underlying: when an option is linked, keep the last underlying.
  const under = linked && linked.instrumentType !== 'Equity Option' && linked.instrumentType !== 'Future Option' ? linked : local
  const [chain, setChain] = useState<Chain | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const width = params.window ?? 12

  useEffect(() => {
    if (!under && params.symbol) void tasty.resolve(params.symbol).then(setLocal).catch(() => {})
  }, [params.symbol, under])

  useEffect(() => setTitle(under ? `Chain · ${under.symbol}` : 'Option Chain'), [under?.symbol, setTitle])

  useEffect(() => {
    if (!under) return
    let alive = true
    setLoading(true)
    setErr(null)
    tasty
      .chain(under)
      .then((c) => alive && setChain(c))
      .catch((e) => alive && (setErr(cleanError(e)), setChain(null)))
      .finally(() => alive && setLoading(false))
    if (params.symbol !== under.symbol) update({ symbol: under.symbol })
    return () => {
      alive = false
    }
  }, [under?.symbol])

  const exp: ChainExpiration | undefined = useMemo(() => {
    if (!chain?.expirations.length) return undefined
    return chain.expirations.find((e) => `${e.date}|${e.root ?? ''}` === params.expiration) ?? chain.expirations.find((e) => e.dte > 0) ?? chain.expirations[0]
  }, [chain, params.expiration])

  // Futures options price off their own future contract, not the front month.
  const [expUnder, setExpUnder] = useState<string | undefined>()
  useEffect(() => {
    if (!exp?.underlying || exp.underlying === under?.symbol) return setExpUnder(undefined)
    void tasty.resolve(exp.underlying).then((i) => setExpUnder(i.streamerSymbol)).catch(() => setExpUnder(undefined))
  }, [exp?.underlying, under?.symbol])
  const uq = useQuote(expUnder ?? under?.streamerSymbol)
  const spot = quoteMid(uq)

  const strikes = useMemo(() => {
    if (!exp) return []
    if (spot === undefined) return exp.strikes.slice(Math.max(0, Math.floor(exp.strikes.length / 2) - width), Math.floor(exp.strikes.length / 2) + width)
    let atm = 0
    for (let i = 0; i < exp.strikes.length; i++) if (Math.abs(exp.strikes[i].strike - spot) < Math.abs(exp.strikes[atm].strike - spot)) atm = i
    return exp.strikes.slice(Math.max(0, atm - width), atm + width + 1)
    // Recentre only when spot crosses a strike, not on every tick.
  }, [exp, width, spot === undefined ? undefined : Math.round(spot / ((exp?.strikes[1]?.strike ?? 1) - (exp?.strikes[0]?.strike ?? 0) || 1))])

  const atmStrike = spot === undefined ? undefined : strikes.reduce<number | undefined>((b, s) => (b === undefined || Math.abs(s.strike - spot) < Math.abs(b - spot) ? s.strike : b), undefined)

  const pick = useCallback<Pick>(
    (inst, side, append, price) => tasty.stage({ color: params.link, replace: !append, legs: [{ instrument: inst, side, ratio: 1 }], price }),
    [params.link]
  )

  return (
    <div className="panel">
      <Toolbar>
        <LinkPicker value={params.link} onChange={(link) => update({ link })} />
        <SymbolInput
          initial={under?.symbol ?? ''}
          onResolve={(inst) => {
            setLocal(inst)
            if (params.link !== 'none') setLinked(params.link, inst)
          }}
        />
        {uq && (
          <span className="quote-head">
            {fmtPrice(spot)} <span className="muted">{exp?.underlying && exp.underlying !== under?.symbol ? exp.underlying : ''}</span>
          </span>
        )}
        <span className="spacer" />
        <Seg
          value={String(width)}
          onChange={(v) => update({ window: Number(v) })}
          options={[6, 12, 20, 40].map((n) => ({ v: String(n), label: `±${n}` }))}
        />
      </Toolbar>
      {chain && (
        <div className="exp-strip">
          {chain.expirations.map((e) => {
            const k = `${e.date}|${e.root ?? ''}`
            const on = exp === e
            return (
              <button key={k} className={on ? 'on' : ''} onClick={() => update({ expiration: k })} title={`${e.type} ${e.settlement ?? ''} ${e.root ?? ''}`}>
                {e.date.slice(5)} <span className="muted">{e.dte}d</span>
                {e.root && chain.instrumentType === 'Equity Option' && e.root !== chain.underlying ? <span className="muted"> {e.root}</span> : null}
              </button>
            )
          })}
        </div>
      )}
      {err && <div className="error-box">{err}</div>}
      {!under ? (
        <Empty>Pick an underlying (AAPL, SPY, /ES…)</Empty>
      ) : loading && !chain ? (
        <Empty>Loading chain…</Empty>
      ) : !exp ? (
        <Empty>No options</Empty>
      ) : (
        <div className="scroll">
          <table className="grid chain">
            <thead>
              <tr>
                <th className="num">OI</th>
                <th className="num">Δ</th>
                <th className="num">IV</th>
                <th className="num">Bid</th>
                <th className="num">Ask</th>
                <th className="strike">Strike</th>
                <th className="num">Bid</th>
                <th className="num">Ask</th>
                <th className="num">IV</th>
                <th className="num">Δ</th>
                <th className="num">OI</th>
              </tr>
              <tr className="sub">
                <th colSpan={5}>Calls</th>
                <th />
                <th colSpan={5}>Puts</th>
              </tr>
            </thead>
            <tbody>
              {strikes.map((s) => (
                <StrikeRow
                  key={s.call}
                  s={s}
                  optType={chain!.instrumentType}
                  itmCall={spot !== undefined && s.strike < spot}
                  atm={s.strike === atmStrike}
                  onPick={pick}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

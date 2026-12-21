import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { quoteMid } from '@shared/orders'
import type { ChainExpiration, ChainStrike, Instrument, InstrumentType, OptionChain as Chain, Quote } from '@shared/types'
import { tasty } from '../api'
import { cleanError, Empty, flashCell, LinkPicker, Seg, SymbolInput, Toolbar, useVirtualRange } from '../components/common'
import { fmtInt, fmtPrice } from '../format'
import { setLinked, useLinked } from '../store/app'
import { getQuote, release, retain, subscribeQuote, useQuoteSubscriptions } from '../store/quotes'
import type { BaseParams, PanelProps } from './types'

const ROW_H = 22

export interface ChainParams extends BaseParams {
  expiration?: string
  window?: number
  symbol?: string
}

type Pick = (inst: Instrument, side: 'buy' | 'sell', append: boolean, price?: number) => void

const pct = (v?: number) => (v === undefined ? '—' : (v * 100).toFixed(1))
const dlt = (v?: number) => (v === undefined ? '—' : v.toFixed(2))

function setCellText(el: HTMLElement, text: string) {
  const n = el.firstChild
  if (n && n.nodeType === 3) (n as Text).data = text
  else el.textContent = text
}

const SpotQuote = memo(function SpotQuote({ sym, label }: { sym: string | undefined; label: string }) {
  const spanRef = useRef<HTMLSpanElement>(null)
  const txtRef = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const wrap = spanRef.current
    const txtEl = txtRef.current
    if (!wrap || !txtEl) return
    let prev = ''
    let shown = false
    const apply = (uq: Quote | undefined) => {
      if (!uq) {
        if (shown) {
          wrap.style.display = 'none'
          shown = false
        }
        return
      }
      if (!shown) {
        wrap.style.display = ''
        shown = true
      }
      const next = fmtPrice(quoteMid(uq))
      if (next !== prev) {
        prev = next
        setCellText(txtEl, next)
      }
    }
    apply(getQuote(sym))
    return sym ? subscribeQuote(sym, apply) : undefined
  }, [sym])
  return (
    <span ref={spanRef} className="quote-head" style={{ display: 'none' }}>
      <span ref={txtRef} /> {label ? <span className="muted">{label}</span> : null}
    </span>
  )
})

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
  const cOiRef = useRef<HTMLTableCellElement>(null)
  const cDltRef = useRef<HTMLTableCellElement>(null)
  const cIvRef = useRef<HTMLTableCellElement>(null)
  const cBidRef = useRef<HTMLTableCellElement>(null)
  const cAskRef = useRef<HTMLTableCellElement>(null)
  const pBidRef = useRef<HTMLTableCellElement>(null)
  const pAskRef = useRef<HTMLTableCellElement>(null)
  const pIvRef = useRef<HTMLTableCellElement>(null)
  const pDltRef = useRef<HTMLTableCellElement>(null)
  const pOiRef = useRef<HTMLTableCellElement>(null)

  useLayoutEffect(() => {
    let prevBid: number | undefined
    let prevAsk: number | undefined
    let prevOiTxt = ''
    let prevDltTxt = ''
    let prevIvTxt = ''
    let prevBidTxt = ''
    let prevAskTxt = ''
    let seeded = false
    const apply = (q: Quote | undefined) => {
      const oiEl = cOiRef.current
      if (oiEl) {
        const t = fmtInt(q?.openInterest)
        if (t !== prevOiTxt) {
          prevOiTxt = t
          setCellText(oiEl, t)
        }
      }
      const dltEl = cDltRef.current
      if (dltEl) {
        const t = dlt(q?.delta)
        if (t !== prevDltTxt) {
          prevDltTxt = t
          setCellText(dltEl, t)
        }
      }
      const ivEl = cIvRef.current
      if (ivEl) {
        const t = pct(q?.iv)
        if (t !== prevIvTxt) {
          prevIvTxt = t
          setCellText(ivEl, t)
        }
      }
      const bid = q?.bid
      const bidEl = cBidRef.current
      if (bidEl) {
        const t = fmtPrice(bid)
        if (t !== prevBidTxt) {
          prevBidTxt = t
          setCellText(bidEl, t)
        }
        if (seeded && prevBid !== undefined && bid !== undefined && bid !== prevBid) flashCell(bidEl, bid > prevBid ? 1 : -1)
        prevBid = bid
      }
      const ask = q?.ask
      const askEl = cAskRef.current
      if (askEl) {
        const t = fmtPrice(ask)
        if (t !== prevAskTxt) {
          prevAskTxt = t
          setCellText(askEl, t)
        }
        if (seeded && prevAsk !== undefined && ask !== undefined && ask !== prevAsk) flashCell(askEl, ask > prevAsk ? 1 : -1)
        prevAsk = ask
      }
      seeded = true
    }
    apply(getQuote(s.callStreamer))
    return subscribeQuote(s.callStreamer, apply)
  }, [s.callStreamer])

  useLayoutEffect(() => {
    let prevBid: number | undefined
    let prevAsk: number | undefined
    let prevBidTxt = ''
    let prevAskTxt = ''
    let prevIvTxt = ''
    let prevDltTxt = ''
    let prevOiTxt = ''
    let seeded = false
    const apply = (q: Quote | undefined) => {
      const bid = q?.bid
      const bidEl = pBidRef.current
      if (bidEl) {
        const t = fmtPrice(bid)
        if (t !== prevBidTxt) {
          prevBidTxt = t
          setCellText(bidEl, t)
        }
        if (seeded && prevBid !== undefined && bid !== undefined && bid !== prevBid) flashCell(bidEl, bid > prevBid ? 1 : -1)
        prevBid = bid
      }
      const ask = q?.ask
      const askEl = pAskRef.current
      if (askEl) {
        const t = fmtPrice(ask)
        if (t !== prevAskTxt) {
          prevAskTxt = t
          setCellText(askEl, t)
        }
        if (seeded && prevAsk !== undefined && ask !== undefined && ask !== prevAsk) flashCell(askEl, ask > prevAsk ? 1 : -1)
        prevAsk = ask
      }
      const ivEl = pIvRef.current
      if (ivEl) {
        const t = pct(q?.iv)
        if (t !== prevIvTxt) {
          prevIvTxt = t
          setCellText(ivEl, t)
        }
      }
      const dltEl = pDltRef.current
      if (dltEl) {
        const t = dlt(q?.delta)
        if (t !== prevDltTxt) {
          prevDltTxt = t
          setCellText(dltEl, t)
        }
      }
      const oiEl = pOiRef.current
      if (oiEl) {
        const t = fmtInt(q?.openInterest)
        if (t !== prevOiTxt) {
          prevOiTxt = t
          setCellText(oiEl, t)
        }
      }
      seeded = true
    }
    apply(getQuote(s.putStreamer))
    return subscribeQuote(s.putStreamer, apply)
  }, [s.putStreamer])

  const onCallBid = useCallback(
    (e: React.MouseEvent) => onPick({ symbol: s.call, instrumentType: optType, streamerSymbol: s.callStreamer }, 'sell', e.shiftKey || e.metaKey, getQuote(s.callStreamer)?.bid),
    [onPick, s.call, s.callStreamer, optType]
  )
  const onCallAsk = useCallback(
    (e: React.MouseEvent) => onPick({ symbol: s.call, instrumentType: optType, streamerSymbol: s.callStreamer }, 'buy', e.shiftKey || e.metaKey, getQuote(s.callStreamer)?.ask),
    [onPick, s.call, s.callStreamer, optType]
  )
  const onPutBid = useCallback(
    (e: React.MouseEvent) => onPick({ symbol: s.put, instrumentType: optType, streamerSymbol: s.putStreamer }, 'sell', e.shiftKey || e.metaKey, getQuote(s.putStreamer)?.bid),
    [onPick, s.put, s.putStreamer, optType]
  )
  const onPutAsk = useCallback(
    (e: React.MouseEvent) => onPick({ symbol: s.put, instrumentType: optType, streamerSymbol: s.putStreamer }, 'buy', e.shiftKey || e.metaKey, getQuote(s.putStreamer)?.ask),
    [onPick, s.put, s.putStreamer, optType]
  )
  const cItm = itmCall ? ' itm' : ''
  const pItm = !itmCall ? ' itm' : ''
  return (
    <tr className={atm ? 'atm' : ''}>
      <td ref={cOiRef} className={`num muted${cItm}`}>—</td>
      <td ref={cDltRef} className={`num${cItm}`}>—</td>
      <td ref={cIvRef} className={`num muted${cItm}`}>—</td>
      <td ref={cBidRef} className={`num bid${cItm} clickable`} onClick={onCallBid} title="Sell call (shift: add leg)">—</td>
      <td ref={cAskRef} className={`num ask${cItm} clickable`} onClick={onCallAsk} title="Buy call (shift: add leg)">—</td>
      <td className="strike">{fmtPrice(s.strike, s.strike % 1 ? 2 : 0)}</td>
      <td ref={pBidRef} className={`num bid${pItm} clickable`} onClick={onPutBid} title="Sell put (shift: add leg)">—</td>
      <td ref={pAskRef} className={`num ask${pItm} clickable`} onClick={onPutAsk} title="Buy put (shift: add leg)">—</td>
      <td ref={pIvRef} className={`num muted${pItm}`}>—</td>
      <td ref={pDltRef} className={`num${pItm}`}>—</td>
      <td ref={pOiRef} className={`num muted${pItm}`}>—</td>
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
  const underSym = expUnder ?? under?.streamerSymbol
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null)
  // Only re-render OptionChain when spot crosses a strike boundary or ATM midpoint.
  const [strikeState, setStrikeState] = useState('')
  useEffect(() => {
    if (!underSym) {
      setStrikeState('')
      return
    }
    retain([underSym])
    let prev = ''
    const compute = (q: Quote | undefined) => {
      const spot = quoteMid(q)
      let next = ''
      if (spot !== undefined && exp?.strikes.length) {
        const step = (exp.strikes[1]?.strike ?? 1) - (exp.strikes[0]?.strike ?? 0) || 1
        const bucket = Math.round(spot / step)
        let firstGe = exp.strikes.length
        let atmIdx = 0
        let bestDiff = Infinity
        for (let i = 0; i < exp.strikes.length; i++) {
          const st = exp.strikes[i].strike
          if (firstGe === exp.strikes.length && st >= spot) firstGe = i
          const d = Math.abs(st - spot)
          if (d < bestDiff) {
            bestDiff = d
            atmIdx = i
          }
        }
        next = `${bucket}:${firstGe}:${atmIdx}`
      }
      if (next !== prev) {
        prev = next
        setStrikeState(next)
      }
    }
    compute(getQuote(underSym))
    const off = subscribeQuote(underSym, compute)
    return () => {
      off()
      release([underSym])
    }
  }, [underSym, exp])
  const [bucketStr, firstGeStr, atmIdxStr] = strikeState ? strikeState.split(':') : ['', '', '']
  const bucket = bucketStr ? Number(bucketStr) : undefined
  const firstGeStrike = firstGeStr && exp ? exp.strikes[Number(firstGeStr)]?.strike : undefined
  const atmStrike = atmIdxStr && exp ? exp.strikes[Number(atmIdxStr)]?.strike : undefined

  const strikes = useMemo(() => {
    if (!exp) return []
    if (bucket === undefined) return exp.strikes.slice(Math.max(0, Math.floor(exp.strikes.length / 2) - width), Math.floor(exp.strikes.length / 2) + width)
    const atm = atmIdxStr ? Number(atmIdxStr) : 0
    return exp.strikes.slice(Math.max(0, atm - width), atm + width + 1)
    // Recentre only when spot crosses a strike, not on every tick.
  }, [exp, width, bucket])

  const allStrikeSyms = useMemo(() => {
    const out: string[] = []
    for (const s of strikes) out.push(s.callStreamer, s.putStreamer)
    return out
  }, [strikes])
  useQuoteSubscriptions(allStrikeSyms)
  const [start, end] = useVirtualRange(scrollEl, strikes.length, ROW_H)

  const tickSizes = exp?.tickSizes ?? chain?.tickSizes
  const multiplier = exp?.multiplier ?? chain?.sharesPerContract
  const pick = useCallback<Pick>(
    (inst, side, append, price) =>
      tasty.stage({
        color: params.link,
        replace: !append,
        legs: [{ instrument: { ...inst, underlying: exp?.underlying ?? chain?.underlying, tickSizes, multiplier }, side, ratio: 1 }],
        price
      }),
    [params.link, tickSizes, multiplier, exp?.underlying, chain?.underlying]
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
        <SpotQuote sym={underSym} label={exp?.underlying && exp.underlying !== under?.symbol ? exp.underlying : ''} />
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
        <div className="scroll" ref={setScrollEl}>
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
              {start > 0 && (
                <tr className="spacer-row" aria-hidden="true">
                  <td colSpan={11} style={{ height: start * ROW_H }} />
                </tr>
              )}
              {strikes.slice(start, end).map((s) => (
                <StrikeRow
                  key={s.call}
                  s={s}
                  optType={chain!.instrumentType}
                  itmCall={bucket !== undefined && (firstGeStrike === undefined || s.strike < firstGeStrike)}
                  atm={s.strike === atmStrike}
                  onPick={pick}
                />
              ))}
              {end < strikes.length && (
                <tr className="spacer-row" aria-hidden="true">
                  <td colSpan={11} style={{ height: (strikes.length - end) * ROW_H }} />
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

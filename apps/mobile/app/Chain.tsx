// Option chain: expirations strip, strikes around the money with greeks and
// IV, tap a bid to sell or an ask to buy. "Multi-leg" appends legs to build
// spreads; strategy chips build verticals, straddles, condors at the money.
import { isOption } from '@tasty-desk/core/symbols'
import type { ChainExpiration, ChainStrike, Instrument, OptionChain } from '@tasty-desk/core/types'
import * as UI from 'one/ui'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { call, conn } from '../lib/conn'
import { fixed, ivPct, px } from '../lib/format'
import { haptic } from '../lib/haptics'
import { STRATEGIES, atmIndex, buildStrategy, optionInstrument, strikesAround } from '../lib/options'
import { editTicket } from '../lib/orders'
import { netPrices, withMid } from '../lib/pricing'
import { getQuote, isFresh, quoteTick, freshTick, useQuote } from '../lib/quotes'
import { settings, ticket, ui, type SideTab } from '../lib/state'
import { useStore } from '../lib/store'
import { useQuoteSubs } from '../lib/subs'
import { stageLeg, type TicketDraft } from '../lib/ticket'
import { Empty } from './bits'
import { CanvasGrid, type GridColumn } from './grid/CanvasGrid'
import { RiskGraph } from './RiskGraph'
import { useGridMode, usePalette } from './theme'

const chains = new Map<string, OptionChain>()

function underlyingOf(i: Instrument): Instrument {
  if (!isOption(i.instrumentType) || !i.underlying) return i
  return { symbol: i.underlying, instrumentType: i.instrumentType === 'Future Option' ? 'Future' : 'Equity', streamerSymbol: i.underlying }
}

export function Chain({ wide: wideProp, onTrade, testID = 'chain' }: { wide?: boolean; onTrade?: () => void; testID?: string }) {
  // greeks and IV columns only when there is room for them (the desk's side panel is ~340 pt)
  const box = useRef<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(0)
  const wide = !!wideProp && width >= 520
  const symbol = useStore(ui, (s) => s.symbol)
  const und = useMemo(() => underlyingOf(symbol), [symbol])
  const online = useStore(conn, (c) => c.state === 'ready')
  const [chain, setChain] = useState<OptionChain | null>(() => chains.get(und.symbol) ?? null)
  const [error, setError] = useState<string | null>(null)
  const [expIdx, setExpIdx] = useState(0)
  const [multi, setMulti] = useState(false)
  const [risk, setRisk] = useState(false)
  const draft = useStore(ticket)
  const n = useStore(settings, (s) => s.chainStrikes)

  useEffect(() => {
    setChain(chains.get(und.symbol) ?? null)
    setError(null)
    if (!online) return
    let alive = true
    call('chain.get', { underlying: und })
      .then((c) => {
        chains.set(und.symbol, c)
        if (!alive) return
        setChain(c)
        // the first expiration at least a week out
        const i = c.expirations.findIndex((e) => e.dte >= 7)
        setExpIdx(Math.max(0, i))
      })
      .catch((e) => alive && setError((e as Error).message))
    return () => {
      alive = false
    }
  }, [und.symbol, online])

  useEffect(() => {
    const el = box.current
    if (!el) return
    const m = () => setWidth(Math.round(el.getBoundingClientRect().width))
    m()
    const ro = new ResizeObserver(m)
    ro.observe(el)
    return () => ro.disconnect()
    // the outer element changes between the loading and loaded states
  }, [chain === null])
  const exp: ChainExpiration | undefined = chain?.expirations[Math.min(expIdx, (chain?.expirations.length ?? 1) - 1)]
  const spotSym = exp?.underlyingStreamer ?? und.streamerSymbol
  const spotQ = useQuote(spotSym)
  const spot = spotQ?.last ?? (spotQ?.bid !== undefined && spotQ?.ask !== undefined ? (spotQ.bid + spotQ.ask) / 2 : undefined)
  const rows = useMemo(() => (exp ? strikesAround(exp.strikes, spot, n) : []), [exp, spot === undefined, n])
  const atm = useMemo(() => (exp ? rows.indexOf(exp.strikes[atmIndex(exp.strikes, spot)]) : -1), [rows, exp, spot === undefined])
  const streamers = useMemo(() => [spotSym, ...rows.flatMap((r) => [r.callStreamer, r.putStreamer])], [rows, spotSym])
  useQuoteSubs(streamers)
  useQuoteSubs(draft.legs.map((l) => l.instrument.streamerSymbol))

  const stage = (inst: Instrument, side: 'buy' | 'sell') => {
    haptic.select()
    editTicket((d) => withMid(stageLeg({ ...d, limit: undefined }, inst, side, multi || d.legs.some((l) => l.instrument.symbol === inst.symbol && d.legs.length > 1))))
  }

  const status = error
    ? `Could not load the chain: ${error}`
    : !chain
      ? online
        ? `Loading the ${und.symbol} chain…`
        : 'Offline. The chain needs the server.'
      : !chain.expirations.length || !exp
        ? `${und.symbol} has no listed options.`
        : null
  if (status || !chain || !exp)
    return (
      <div ref={box} className="panel grow">
        <Empty>{status}</Empty>
      </div>
    )

  return (
    <div ref={box} className="panel grow" data-testid={testID}>
      <UI.Scroll axis="x" style={{ flex: 'none', borderBottom: '1px solid var(--line)' }}>
        <div className="row" style={{ gap: 4, padding: '6px 8px' }}>
          {chain.expirations.map((e, i) => (
            <button
              key={e.date + e.type}
              type="button"
              className={i === expIdx ? 'chip chipOn' : 'chip'}
              data-testid={`exp-${e.date}`}
              onClick={() => {
                haptic.select()
                setExpIdx(i)
              }}
            >
              {e.date.slice(5).replace('-', '/')} · {e.dte}d{e.type !== 'Regular' ? ` ${e.type[0]}` : ''}
            </button>
          ))}
        </div>
      </UI.Scroll>
      <UI.Scroll axis="x" style={{ flex: 'none', borderBottom: '1px solid var(--line)' }}>
        <div className="row" style={{ gap: 4, padding: '6px 8px' }}>
          <button type="button" className={multi ? 'chip chipOn' : 'chip'} onClick={() => setMulti((m) => !m)} data-testid="chain-multi">
            MULTI-LEG
          </button>
          {STRATEGIES.map((s) => (
            <button
              key={s.id}
              type="button"
              className="chip"
              data-testid={`strategy-${s.id}`}
              onClick={() => {
                haptic.select()
                const legs = buildStrategy(s.id, chain, exp, spot, s.id.includes('condor') || s.id === 'strangle' ? 1 : 1)
                editTicket((d) => withMid({ ...d, legs, limit: undefined, priceEffect: undefined, bracket: undefined, orderType: 'Limit' }))
              }}
            >
              {s.label.toUpperCase()}
            </button>
          ))}
        </div>
      </UI.Scroll>
      <div className="thead" style={{ padding: 0 }}>
        <span className="th" style={{ flex: 1, textAlign: 'center' }}>
          Calls
        </span>
        <span className="th" style={{ width: 70, textAlign: 'center' }} data-testid="chain-spot">
          {px(spot)}
        </span>
        <span className="th" style={{ flex: 1, textAlign: 'center' }}>
          Puts
        </span>
      </div>
      <ChainTable chain={chain} exp={exp} rows={rows} atm={atm} spot={spot} wide={!!wide} draft={draft} onStage={stage} />
      <StagedBar draft={draft} onRisk={() => setRisk(true)} onTrade={onTrade} />
      <UI.Sheet.Root open={risk} onOpenChange={setRisk} snapPoints={[0.62, 0.95]}>
        <UI.Sheet.Viewport>
          <UI.Sheet.Popup>
            <div className="td sheetBody" style={{ height: 500 }}>
              <div className="row" style={{ justifyContent: 'flex-end', padding: '4px 8px 0' }}>
                <UI.Sheet.Close>
                  <span className="iconBtn" data-testid="risk-close">
                    DONE
                  </span>
                </UI.Sheet.Close>
              </div>
              <RiskGraph draft={draft} spot={spot} multiplier={exp.multiplier ?? chain.sharesPerContract} />
            </div>
          </UI.Sheet.Popup>
        </UI.Sheet.Viewport>
      </UI.Sheet.Root>
    </div>
  )
}

function legSide(draft: TicketDraft, symbol: string): 'buy' | 'sell' | undefined {
  return draft.legs.find((l) => l.instrument.symbol === symbol)?.side
}

function ChainTable(p: {
  chain: OptionChain
  exp: ChainExpiration
  rows: ChainStrike[]
  atm: number
  spot?: number
  wide: boolean
  draft: TicketDraft
  onStage: (inst: Instrument, side: 'buy' | 'sell') => void
}) {
  const mode = useGridMode()
  if (mode === 'canvas') return <ChainCanvas {...p} />
  return (
    <div className="col scroll" style={{ flex: 1 }} data-testid="chain-rows">
      {p.rows.map((r, i) => (
        <div key={r.strike}>
          <ChainRow chain={p.chain} exp={p.exp} row={r} spot={p.spot} wide={p.wide} draft={p.draft} onStage={p.onStage} />
          {i === p.atm ? <div className="atmLine" /> : null}
        </div>
      ))}
    </div>
  )
}

const ChainRow = memo(function ChainRow({
  chain,
  exp,
  row,
  spot,
  wide,
  draft,
  onStage
}: {
  chain: OptionChain
  exp: ChainExpiration
  row: ChainStrike
  spot?: number
  wide: boolean
  draft: TicketDraft
  onStage: (inst: Instrument, side: 'buy' | 'sell') => void
}) {
  const c = useQuote(row.callStreamer)
  const p = useQuote(row.putStreamer)
  const call = optionInstrument(chain, exp, row, 'C')
  const put = optionInstrument(chain, exp, row, 'P')
  const cs = legSide(draft, call.symbol)
  const ps = legSide(draft, put.symbol)
  const cItm = spot !== undefined && row.strike < spot
  const pItm = spot !== undefined && row.strike > spot
  const h = 38
  const cell = (text: string, w: number | string, cls = '') => (
    <span className={`chainCell ${cls}`} style={{ width: w, flex: typeof w === 'string' ? 1 : undefined }}>
      {text}
    </span>
  )
  const tapCell = (text: string, inst: Instrument, side: 'buy' | 'sell', on: boolean, id: string) => (
    <button type="button" className={on ? 'chainCell staged' : 'chainCell'} style={{ flex: 1, height: h }} onClick={() => onStage(inst, side)} data-testid={id}>
      {text}
    </button>
  )
  return (
    <div className="chainRow" style={{ height: h }}>
      <div className={cItm ? 'row itm' : 'row'} style={{ flex: 1 }}>
        {wide ? cell(fixed(c?.delta), 46, 'faint') : null}
        {wide ? cell(ivPct(c?.iv), 52, 'faint') : null}
        {tapCell(px(c?.bid), call, 'sell', cs === 'sell', `bid-C-${row.strike}`)}
        {tapCell(px(c?.ask), call, 'buy', cs === 'buy', `ask-C-${row.strike}`)}
      </div>
      <span className="chainStrike" style={{ width: 70 }}>
        {row.strike}
      </span>
      <div className={pItm ? 'row itm' : 'row'} style={{ flex: 1 }}>
        {tapCell(px(p?.bid), put, 'sell', ps === 'sell', `bid-P-${row.strike}`)}
        {tapCell(px(p?.ask), put, 'buy', ps === 'buy', `ask-P-${row.strike}`)}
        {wide ? cell(ivPct(p?.iv), 52, 'faint') : null}
        {wide ? cell(fixed(p?.delta), 46, 'faint') : null}
      </div>
    </div>
  )
})

function ChainCanvas(p: {
  chain: OptionChain
  exp: ChainExpiration
  rows: ChainStrike[]
  atm: number
  spot?: number
  wide: boolean
  draft: TicketDraft
  onStage: (inst: Instrument, side: 'buy' | 'sell') => void
}) {
  const pal = usePalette()
  const columns = useMemo<GridColumn[]>(() => {
    const side = (k: string): GridColumn[] => [{ id: `${k}bid`, width: 60, flex: true, align: 'right' }, { id: `${k}ask`, width: 60, flex: true, align: 'right' }]
    const greeks = (k: string): GridColumn[] => (p.wide ? [{ id: `${k}delta`, width: 46, align: 'right' }, { id: `${k}iv`, width: 52, align: 'right' }] : [])
    return [...greeks('c'), ...side('c'), { id: 'strike', width: 70, align: 'center' }, ...side('p'), ...greeks('p').reverse()]
  }, [p.wide])
  // flex columns share the rest equally
  const flexCols = useMemo(() => columns.map((c) => ({ ...c, flex: c.flex })), [columns])
  const signals = useMemo(() => [quoteTick, freshTick], [])
  const cell = (r: number, ci: number) => {
    const row = p.rows[r]
    if (!row) return null
    const id = columns[ci].id
    if (id === 'strike') return { text: String(row.strike), color: pal.strong, bold: true, bg: pal.panel2 }
    const isCall = id[0] === 'c'
    const sym = isCall ? row.callStreamer : row.putStreamer
    const q = getQuote(sym)
    const fresh = isFresh(sym)
    const field = id.slice(1)
    const inst = isCall ? row.call : row.put
    const staged = legSide(p.draft, inst)
    const itm = p.spot !== undefined && (isCall ? row.strike < p.spot : row.strike > p.spot)
    if (field === 'bid' || field === 'ask') {
      const on = (field === 'bid' && staged === 'sell') || (field === 'ask' && staged === 'buy')
      return { text: px(q?.[field]), color: on ? pal.accent : fresh ? pal.text : pal.stale, bg: on ? pal.accentDim : itm ? pal.itm : undefined, bold: on }
    }
    if (field === 'iv') return { text: ivPct(q?.iv), color: pal.faint, bg: itm ? pal.itm : undefined }
    return { text: fixed(q?.delta), color: pal.faint, bg: itm ? pal.itm : undefined }
  }
  return (
    <CanvasGrid
      rows={p.rows.length}
      rowHeight={38}
      columns={flexCols}
      cell={cell}
      palette={pal}
      signals={signals}
      markerAfterRow={p.atm}
      initialRow={p.atm}
      testID="chain-canvas"
      onTap={(r, ci) => {
        const row = p.rows[r]
        const id = columns[ci]?.id
        if (!row || !id || (!id.endsWith('bid') && !id.endsWith('ask'))) return
        const inst = optionInstrument(p.chain, p.exp, row, id[0] === 'c' ? 'C' : 'P')
        p.onStage(inst, id.endsWith('bid') ? 'sell' : 'buy')
      }}
    />
  )
}

function StagedBar({ draft, onRisk, onTrade }: { draft: TicketDraft; onRisk: () => void; onTrade?: () => void }) {
  useStore(ticket)
  // re-render with quotes for the net price
  const [, force] = useState(0)
  useEffect(() => quoteTick.subscribe(() => force((n) => (n + 1) % 1e6)), [])
  if (!draft.legs.length || !draft.legs.some((l) => isOption(l.instrument.instrumentType))) return null
  const n = netPrices(draft)
  return (
    <div className="hairline-t row" style={{ padding: '8px 10px', gap: 10, borderTop: '1px solid var(--line)', backgroundColor: 'var(--panel-2)' }} data-testid="staged-bar">
      <div className="col grow">
        <span className="lbl">
          {draft.legs.length} leg{draft.legs.length > 1 ? 's' : ''} · {n ? `${n.effect === 'Debit' ? 'DB' : 'CR'} mid ${px(n.mid)}` : 'no quote'}
        </span>
        <span style={{ fontSize: 11.5 }} className="muted">
          {draft.legs.map((l) => `${l.side === 'buy' ? '+' : '−'}${l.ratio} ${l.instrument.symbol.slice(-9, -8)}${Number(l.instrument.symbol.slice(-8)) / 1000 || l.instrument.symbol}`).join('  ')}
        </span>
      </div>
      <button type="button" className="btn btnSm" onClick={onRisk} data-testid="open-risk">
        RISK
      </button>
      <button
        type="button"
        className="btn btnSm btnPrimary"
        data-testid="open-ticket"
        onClick={() => {
          haptic.tap()
          if (onTrade) onTrade()
          else ui.set((s) => ({ ...s, tab: 'trade', side: 'ticket' as SideTab }))
        }}
      >
        TRADE
      </button>
    </div>
  )
}

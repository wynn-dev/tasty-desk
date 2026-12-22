// Options on the followed symbol: what volatility costs, the expirations, and
// either the strikes (calls left, puts right) or the volatility views. Tap a
// bid to sell or an ask to buy; "Multi-leg" appends legs to build spreads and
// the strategies build theirs at the money. All of it only stages the ticket.
import { chainLevels, expirationKey, expirationViews, normalizeChainColumns } from '@tasty-desk/core/options'
import { isOption } from '@tasty-desk/core/symbols'
import type { ChainExpiration, Instrument, OptionChain } from '@tasty-desk/core/types'
import * as UI from 'one/ui'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { select, selection, spotOf, useMetrics, useSpot } from '../lib/analytics'
import { chainWindow, fitColumns, windowIsOff } from '../lib/chain'
import { call, conn } from '../lib/conn'
import { exactPx } from '../lib/format'
import { haptic } from '../lib/haptics'
import { STRATEGIES, buildStrategy } from '../lib/options'
import { editTicket } from '../lib/orders'
import { withMid } from '../lib/pricing'
import { getQuote, useQuote } from '../lib/quotes'
import { settings, ticket, ui, type ChainMode, type SideTab, type VolViewId } from '../lib/state'
import { useStore } from '../lib/store'
import { useNetPrices, useQuoteSubs } from '../lib/subs'
import { draftOf, stageLeg, type TicketDraft } from '../lib/ticket'
import { Empty, Seg } from './bits'
import { ColumnPicker } from './chain/Columns'
import { ChainGrid } from './chain/Grid'
import { OptionStats } from './chain/Stats'
import { ExpirationStrip } from './chain/Strip'
import { RiskGraph } from './RiskGraph'
import type { ScrollHandle } from './grid/openAt'
import { VOL_VIEWS, VolView } from './vol/VolView'

/** Room of the CHAIN | VOL switch. */
const SEG_W = 112
const chains = new Map<string, OptionChain>()

function underlyingOf(i: Instrument): Instrument {
  if (!isOption(i.instrumentType) || !i.underlying) return i
  return { symbol: i.underlying, instrumentType: i.instrumentType === 'Future Option' ? 'Future' : 'Equity', streamerSymbol: i.underlying }
}

export function Chain({ onTrade, testID = 'chain' }: { wide?: boolean; onTrade?: () => void; testID?: string }) {
  const box = useRef<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(0)
  const symbol = useStore(ui, (s) => s.symbol)
  const und = useMemo(() => underlyingOf(symbol), [symbol])
  const online = useStore(conn, (c) => c.state === 'ready')
  const mode = useStore(ui, (s) => s.chainMode)
  const [loaded, setLoaded] = useState<OptionChain | null>(null)
  const [error, setError] = useState<string | null>(null)
  const chain = loaded?.underlying === und.symbol ? loaded : (chains.get(und.symbol) ?? null)

  useEffect(() => {
    setError(null)
    if (!online) return
    let alive = true
    call('chain.get', { underlying: und })
      .then((c) => {
        chains.set(und.symbol, c)
        if (alive) setLoaded(c)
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
  }, [])

  const status =
    error && !chain
      ? `Could not load the chain: ${error}`
      : !chain
        ? online
          ? `Loading the ${und.symbol} chain…`
          : 'Offline. The chain needs the server.'
        : !chain.expirations.some((e) => e.strikes.length)
          ? `${und.symbol} has no listed options.`
          : null
  return (
    <div ref={box} className="panel grow" data-testid={testID}>
      {status || !chain ? <Empty>{status}</Empty> : width > 0 ? <Loaded key={und.symbol} und={und} chain={chain} width={width} mode={mode} onTrade={onTrade} /> : null}
    </div>
  )
}

function Loaded({ und, chain, width, mode, onTrade }: { und: Instrument; chain: OptionChain; width: number; mode: ChainMode; onTrade?: () => void }) {
  const [multi, setMulti] = useState(false)
  const [picker, setPicker] = useState(false)
  const draft = useStore(ticket)
  const each = useStore(settings, (s) => s.chainStrikes)
  const chosen = useStore(settings, (s) => s.chainColumns)
  const picked = useStore(selection, (s) => s[und.symbol]?.expiry)
  const volView = useStore(ui, (s) => s.volView)
  const metrics = useMetrics(und.symbol)
  // on a narrow panel the last views are off to the right: bring the shown one in
  const tools = useRef<ScrollHandle | null>(null)
  const chips = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const r = requestAnimationFrame(() => {
      const last = mode === 'vol' && VOL_VIEWS.findIndex((v) => v.id === volView) > 2
      const content = chips.current?.getBoundingClientRect().width ?? 0
      tools.current?.scrollTo({ x: last ? Math.max(0, content - (width - SEG_W)) : 0, y: 0, animated: false })
    })
    return () => cancelAnimationFrame(r)
  }, [mode, volView, width])

  // the picked expiration, or the first at least a week out
  const byDate = useMemo(() => [...chain.expirations].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)), [chain])
  const exp: ChainExpiration = byDate.find((e) => expirationKey(e) === picked) ?? byDate.find((e) => e.dte >= 7) ?? byDate[byDate.length - 1]
  const expKey = expirationKey(exp)
  const spotSym = exp.underlyingStreamer ?? und.streamerSymbol
  const spot = useSpot(spotSym)

  // the selected expiration's IV from its own options where the metrics have none (futures)
  const views = useMemo(
    () =>
      expirationViews(chain, {
        metrics: metrics ?? undefined,
        spot: (e) => spotOf(e.underlyingStreamer ?? und.streamerSymbol),
        iv: (e) => (e === exp ? atmIv(e, spot) : undefined)
      }),
    [chain, metrics, spot, exp, und]
  )
  const view = views.find((v) => v.key === expKey)

  // The rows are chosen once per expiration, not per tick, and again when the price has left them.
  const id = `${expKey}|${exp.strikes.length}|${spot !== undefined}|${view?.move !== undefined}`
  const [anchor, setAnchor] = useState({ id, spot, move: view?.move })
  const rows = useMemo(() => chainWindow(exp.strikes, anchor.spot, anchor.move, each), [exp, anchor, each])
  if (anchor.id !== id || (anchor.spot !== spot && windowIsOff(rows, spot))) setAnchor({ id, spot, move: view?.move })

  const streamers = useMemo(() => [spotSym, ...(mode === 'chain' ? rows.flatMap((r) => [r.callStreamer, r.putStreamer]) : [])], [rows, spotSym, mode])
  useQuoteSubs(streamers)
  useQuoteSubs(draft.legs.map((l) => l.instrument.streamerSymbol))

  const top = rows.length ? rows[rows.length - 1].strike : 0
  const fit = useMemo(() => fitColumns(normalizeChainColumns(chosen), width, Math.min(top, spot ?? top)), [chosen, width, top, spot === undefined])

  const onStage = useCallback(
    (inst: Instrument, side: 'buy' | 'sell') => {
      haptic.select()
      editTicket((d) => withMid(stageLeg(d, inst, side, multi || d.legs.some((l) => l.instrument.symbol === inst.symbol && d.legs.length > 1))))
    },
    [multi]
  )
  const onExpiration = useCallback((key: string) => select(und.symbol, { expiry: key }), [und.symbol])

  return (
    <>
      <OptionStats underlying={und} exp={exp} width={width} />
      <ExpirationStrip views={views} selected={expKey} width={width} onSelect={onExpiration} />
      <div className="row" style={{ flex: 'none', height: 39, borderBottom: '1px solid var(--line)' }}>
        <div style={{ paddingLeft: 8, width: SEG_W, boxSizing: 'border-box', flex: 'none' }}>
          <Seg<ChainMode>
            value={mode}
            options={[
              { id: 'chain', label: 'CHAIN' },
              { id: 'vol', label: 'VOL' }
            ]}
            onChange={(v) => ui.set((s) => ({ ...s, chainMode: v }))}
            testID="chain-mode"
          />
        </div>
        <UI.Scroll axis="x" ref={tools as never} style={{ flex: 1, height: 38 }}>
          <div ref={chips} className="row" style={{ gap: 4, padding: '0 8px', height: 38, width: 'max-content' }}>
            {mode === 'vol' ? (
              VOL_VIEWS.map((v) => (
                <button
                  key={v.id}
                  type="button"
                  className={v.id === volView ? 'chip chipOn' : 'chip'}
                  data-testid={`vol-${v.id}`}
                  onClick={() => {
                    haptic.select()
                    ui.set((s) => ({ ...s, volView: v.id as VolViewId }))
                  }}
                >
                  {v.label}
                </button>
              ))
            ) : (
              <>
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
                      const legs = buildStrategy(s.id, chain, exp, spotOf(spotSym), 1)
                      editTicket(() => withMid(draftOf(legs)))
                    }}
                  >
                    {s.label.toUpperCase()}
                  </button>
                ))}
              </>
            )}
          </div>
        </UI.Scroll>
        {mode === 'chain' ? (
          <button type="button" className="iconBtn" style={{ borderLeft: '1px solid var(--line)', height: 38, padding: '0 10px' }} onClick={() => setPicker(true)} data-testid="chain-columns">
            COLS
          </button>
        ) : null}
      </div>
      {mode === 'vol' ? (
        <VolView und={und} view={volView} width={width} expKey={expKey} metrics={metrics ?? undefined} />
      ) : (
        <>
          <div className="thead" style={{ padding: 0 }}>
            {fit.side.map((c) => (
              <span key={c.id} className="th" style={{ width: c.width, boxSizing: 'border-box', paddingRight: 6 }}>
                {c.label}
              </span>
            ))}
            <span className="th" style={{ width: fit.strikeWidth, textAlign: 'center' }}>
              STRIKE
            </span>
            {[...fit.side].reverse().map((c) => (
              <span key={c.id} className="th" style={{ width: c.width, boxSizing: 'border-box', paddingRight: 6 }}>
                {c.label}
              </span>
            ))}
          </div>
          <ChainGrid chain={chain} exp={exp} view={view} rows={rows} fit={fit} openKey={`${expKey}|${chainLevels(rows, spot) ? 'at' : 'wait'}`} spotSym={spotSym} draft={draft} onStage={onStage} />
          <ColumnPicker open={picker} onOpenChange={setPicker} shown={fit.side.map((c) => c.id)} />
        </>
      )}
      <Staged draft={draft} spotSym={spotSym} multiplier={exp.multiplier ?? chain.sharesPerContract} onTrade={onTrade} />
    </>
  )
}

/** Middle of the call and put IV at the money, while their quotes are loaded. */
function atmIv(e: ChainExpiration, spot: number | undefined): number | undefined {
  const at = chainLevels(e.strikes, spot)?.atm
  if (at === undefined) return undefined
  const ivs = [getQuote(e.strikes[at].callStreamer)?.iv, getQuote(e.strikes[at].putStreamer)?.iv].filter((v): v is number => v !== undefined && v > 0)
  return ivs.length ? ivs.reduce((a, b) => a + b, 0) / ivs.length : undefined
}

function Staged({ draft, spotSym, multiplier, onTrade }: { draft: TicketDraft; spotSym: string; multiplier: number; onTrade?: () => void }) {
  const [risk, setRisk] = useState(false)
  return (
    <>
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
              <LiveRisk draft={draft} spotSym={spotSym} multiplier={multiplier} />
            </div>
          </UI.Sheet.Popup>
        </UI.Sheet.Viewport>
      </UI.Sheet.Root>
    </>
  )
}

function LiveRisk({ draft, spotSym, multiplier }: { draft: TicketDraft; spotSym: string; multiplier: number }) {
  useQuote(spotSym)
  return <RiskGraph draft={draft} spot={spotOf(spotSym)} multiplier={multiplier} />
}

function StagedBar({ draft, onRisk, onTrade }: { draft: TicketDraft; onRisk: () => void; onTrade?: () => void }) {
  useStore(ticket)
  const n = useNetPrices(draft)
  if (!draft.legs.length || !draft.legs.some((l) => isOption(l.instrument.instrumentType))) return null
  return (
    <div className="hairline-t row" style={{ padding: '8px 10px', gap: 10, borderTop: '1px solid var(--line)', backgroundColor: 'var(--panel-2)' }} data-testid="staged-bar">
      <div className="col grow">
        <span className="lbl">
          {draft.legs.length} leg{draft.legs.length > 1 ? 's' : ''} · {n ? `${n.mid.effect === 'Debit' ? 'DB' : 'CR'} mid ${exactPx(n.mid.price)}` : 'no quote'}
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

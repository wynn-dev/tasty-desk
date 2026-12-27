// Options on the followed symbol: what volatility costs, the expirations, and
// either the strikes (calls left, puts right) or the volatility views. Tap a
// bid to sell or an ask to buy; "Multi-leg" appends legs to build spreads and
// the strategies build theirs at the money. All of it only stages the ticket.
import { chainLevels, easternDateOf, expirationKey, expirationViews } from '@tasty-desk/core/options'
import { isOption, underlyingSymbol } from '@tasty-desk/core/symbols'
import type { ChainExpiration, Instrument, OptionChain } from '@tasty-desk/core/types'
import * as UI from 'one/ui'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { openFollowed, select, selection, spotOf, useMetrics, useSpot, useStripSamples } from '../lib/analytics'
import { chainHead, chainText, chainWindow, chosenColumns, expiryDate, fitColumns, HEAD, openingOf, optionDecimals, volTools, windowIsOff } from '../lib/chain'
import { call, conn } from '../lib/conn'
import { exactPx, px } from '../lib/format'
import { haptic } from '../lib/haptics'
import { STRATEGIES, atmIndex, buildStrategy, riskMarketOf } from '../lib/options'
import { useFresh } from '../lib/quotes'
import { aside, stagedBar, stageStrategy, tapStrike, undoNewOrder, waiting } from '../lib/staging'
import { openTicket } from '../lib/nav'
import { multiLeg, settings, ticket, ui, type ChainMode, type VolViewId } from '../lib/state'
import { useStore } from '../lib/store'
import { useNetPrices, useQuoteSubs } from '../lib/subs'
import type { TicketDraft } from '../lib/ticket'
import { barText, pt, useTextScale } from '../lib/textScale'
import { Empty, Seg } from './bits'
import { ColumnPicker } from './chain/Columns'
import { ChainGrid, useChainMarks, type PriceAway } from './chain/Grid'
import { OptionStats } from './chain/Stats'
import { ExpirationStrip } from './chain/Strip'
import { RiskGraph } from './RiskGraph'
import type { ScrollHandle } from './grid/openAt'
import { pageWidth } from './grid/ink'
import { VolFacts, VOL_VIEWS, VolView } from './vol/VolView'
import { TallSheet } from './SheetBody'
import { useSize } from './size'
import { useGridMode } from './theme'

/** Room of the CHAIN | VOL switch, at the standard text size. */
const SEG_W = 120
/** what a folded part's button takes beside its words */
const FOLD_W = 40
/** the chart beside the strikes on a narrow screen */
const SIDE_W = 112
const chains = new Map<string, OptionChain>()

function underlyingOf(i: Instrument): Instrument {
  if (!isOption(i.instrumentType)) return i
  const symbol = i.underlying ?? underlyingSymbol(i.symbol)
  return { symbol, instrumentType: i.instrumentType === 'Future Option' ? 'Future' : 'Equity', streamerSymbol: symbol }
}

export function Chain({ testID = 'chain' }: { testID?: string }) {
  const box = useRef<HTMLDivElement | null>(null)
  const { w: width, h: height } = useSize(box)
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
  useLayoutEffect(() => {
    if (chain) openFollowed(und.symbol, chain, symbol)
  }, [und.symbol, chain, symbol])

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
      {status || !chain ? <Empty>{status}</Empty> : width > 0 ? <Loaded key={und.symbol} und={und} chain={chain} width={width} height={height} mode={mode} /> : null}
    </div>
  )
}

function Loaded({ und, chain, width, height, mode }: { und: Instrument; chain: OptionChain; width: number; height: number; mode: ChainMode }) {
  const multi = useStore(multiLeg)
  const [picker, setPicker] = useState(false)
  const [away, setAway] = useState<PriceAway>(null)
  const draft = useStore(ticket)
  const each = useStore(settings, (s) => s.chainStrikes)
  const chosen = useStore(settings, (s) => s.chainColumns)
  const picked = useStore(selection, (s) => s[und.symbol]?.expiry)
  const open = useStore(selection, (s) => s[und.symbol]?.open)
  const volView = useStore(ui, (s) => s.volView)
  const metrics = useMetrics(und.symbol)
  const text = useTextScale()
  const bar = barText(text)
  const head = chainHead(height, text)
  const segW = SEG_W * bar
  const toolsH = Math.round((HEAD.tools - 1) * bar)
  // in a low panel the tools' line also holds the expirations, or the views, while one is being picked
  const [picking, setPicking] = useState<'expiration' | 'view' | null>(null)
  const pick = head.strip ? null : picking
  const flip = (what: 'expiration' | 'view') => {
    haptic.select()
    setPicking((now) => (now === what ? null : what))
  }
  // on a narrow panel the last views are off to the right: bring the shown one in
  const tools = useRef<ScrollHandle | null>(null)
  const chips = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const r = requestAnimationFrame(() => {
      const last = mode === 'vol' && VOL_VIEWS.findIndex((v) => v.id === volView) > 2
      const content = chips.current?.getBoundingClientRect().width ?? 0
      tools.current?.scrollTo({ x: last ? Math.max(0, content - (width - segW)) : 0, y: 0, animated: false })
    })
    return () => cancelAnimationFrame(r)
  }, [mode, volView, width, segW, pick])

  // the picked expiration, or the first at least a week out
  const byDate = useMemo(() => [...chain.expirations].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)), [chain])
  const exp: ChainExpiration = byDate.find((e) => expirationKey(e) === picked) ?? byDate.find((e) => e.dte >= 7) ?? byDate[byDate.length - 1]
  const expKey = expirationKey(exp)
  const spotSym = exp.underlyingStreamer ?? und.streamerSymbol
  const spot = useSpot(spotSym)

  // the IV from the options themselves where the metrics have none (futures)
  const samples = useStripSamples(chain, metrics ?? undefined, und.streamerSymbol)
  const views = useMemo(
    () => expirationViews(chain, { metrics: metrics ?? undefined, spot: (e) => samples.spots[expirationKey(e)], iv: (e) => samples.ivs[expirationKey(e)] }),
    [chain, metrics, samples]
  )
  const view = views.find((v) => v.key === expKey)

  // The rows are chosen once per expiration, not per tick, and again when the price has left them.
  const id = `${expKey}|${exp.strikes.length}|${spot !== undefined}|${view?.move !== undefined}`
  const [anchor, setAnchor] = useState({ id, spot, move: view?.move })
  const rows = useMemo(() => chainWindow(exp.strikes, anchor.spot, anchor.move, each, open?.strike), [exp, anchor, each, open])
  if (anchor.id !== id || (anchor.spot !== spot && !open && windowIsOff(rows, spot))) setAnchor({ id, spot, move: view?.move })

  const streamers = useMemo(() => [spotSym, ...(mode === 'chain' ? rows.flatMap((r) => [r.callStreamer, r.putStreamer]) : [])], [rows, spotSym, mode])
  useQuoteSubs(streamers)
  useQuoteSubs(draft.legs.map((l) => l.instrument.streamerSymbol))

  const top = rows.length ? rows[rows.length - 1].strike : 0
  const rowText = chainText(height, text)
  const marks = useChainMarks()
  // the dearest strike at the top, as on the chart
  const shown = useMemo(() => [...rows].reverse(), [rows])
  const canvas = useGridMode() === 'canvas'
  const side = canvas && width < 560 && text <= 1.5 ? SIDE_W : 0
  const decimals = optionDecimals(exp.tickSizes ?? chain.tickSizes)
  const fit = useMemo(() => fitColumns(chosenColumns(chosen), width - side, Math.min(top, spot ?? top), rowText, 58, decimals), [chosen, width, side, top, spot === undefined, rowText, decimals])

  // near an end of the list some strategies have no strikes to be built from
  const atm = atmIndex(exp.strikes, spot)
  const buildable = useMemo(() => STRATEGIES.map((s) => ({ ...s, ok: buildStrategy(s.id, chain, exp, exp.strikes[atm]?.strike).length > 0 })), [chain, exp, atm])

  const onStage = useCallback(
    (inst: Instrument, side: 'buy' | 'sell') => {
      haptic.select()
      tapStrike(inst, side, multiLeg.get())
    },
    []
  )
  const onExpiration = useCallback(
    (key: string) => {
      select(und.symbol, { expiry: key, delta: undefined, open: undefined })
      setPicking(null)
    },
    [und.symbol]
  )

  // the line of tools in a low panel: the expiration is a button, and where a view's figures fit
  // beside it only without the views' names, the view is one too
  const day = `${expiryDate(exp.date, easternDateOf(Date.now()))} · ${exp.dte}d`
  const dayW = (pageWidth(day, 11.5, 600) + FOLD_W) * bar
  const toolsW = width - segW - (head.strip ? 0 : dayW)
  const viewsW = VOL_VIEWS.reduce((n, v) => n + pageWidth(v.label, 11.5, 600) + 28, 16) * bar
  const shownView = VOL_VIEWS.find((v) => v.id === volView)!
  const oneViewW = (pageWidth(shownView.label, 11.5, 600) + FOLD_W) * bar
  const vol = head.strip || mode !== 'vol' ? undefined : volTools(toolsW, viewsW, oneViewW, bar)
  const oneView = !!vol?.oneView && pick !== 'expiration'
  const factsW = !vol || pick === 'expiration' ? 0 : toolsW - viewsW

  return (
    <>
      {head.stats ? <OptionStats underlying={und} exp={exp} width={width} /> : null}
      {head.strip ? <ExpirationStrip views={views} selected={expKey} width={width} onSelect={onExpiration} /> : null}
      <div className="row bar" style={{ flex: 'none', height: toolsH + 1, borderBottom: '1px solid var(--line)' }}>
        <div className="row" style={{ paddingLeft: 8, width: segW, boxSizing: 'border-box', flex: 'none' }}>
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
        {/* the names of the views take the room of both buttons while one is picked */}
        {head.strip || (oneView && pick === 'view') ? null : <Fold label={day} width={dayW} open={pick === 'expiration'} onPress={() => flip('expiration')} testID="chain-expiration" />}
        {oneView && pick !== 'view' ? <Fold label={shownView.label} width={oneViewW} open={false} onPress={() => flip('view')} testID="vol-view-pick" /> : null}
        {pick === 'expiration' ? (
          <ExpirationStrip views={views} selected={expKey} width={toolsW} slim={toolsH} onSelect={onExpiration} />
        ) : oneView && pick !== 'view' ? (
          <div className="grow" style={{ paddingLeft: 10, overflow: 'hidden' }}>
            {vol?.line ? null : <VolFacts und={und} view={volView} width={width} room={toolsW - oneViewW - 20} exp={exp} metrics={metrics ?? undefined} />}
          </div>
        ) : (
        <UI.Scroll axis="x" ref={tools as never} style={{ flex: 1, height: toolsH }}>
          <div ref={chips} className="row" style={{ gap: 4, padding: '0 8px', height: toolsH, width: 'max-content' }}>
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
                    setPicking(null)
                  }}
                >
                  {v.label}
                </button>
              ))
            ) : (
              <>
                <button type="button" className={multi ? 'chip chipOn' : 'chip'} onClick={() => multiLeg.set((m) => !m)} data-testid="chain-multi">
                  MULTI-LEG
                </button>
                {buildable.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    className="chip"
                    data-testid={`strategy-${s.id}`}
                    disabled={!s.ok}
                    aria-label={s.ok ? undefined : `${s.label}, not enough strikes`}
                    onClick={() => {
                      const legs = buildStrategy(s.id, chain, exp, spotOf(spotSym), 1)
                      if (!legs.length) return
                      haptic.select()
                      stageStrategy(legs)
                    }}
                  >
                    {s.label.toUpperCase()}
                  </button>
                ))}
              </>
            )}
          </div>
        </UI.Scroll>
        )}
        {factsW && !oneView ? (
          <div style={{ width: factsW, flex: 'none', overflow: 'hidden' }}>
            <VolFacts und={und} view={volView} width={width} room={factsW - 10} exp={exp} metrics={metrics ?? undefined} />
          </div>
        ) : null}
        {mode === 'chain' ? (
          <button type="button" className="iconBtn" style={{ borderLeft: '1px solid var(--line)', height: toolsH, padding: '0 10px' }} onClick={() => setPicker(true)} data-testid="chain-columns">
            COLS
          </button>
        ) : null}
      </div>
      {mode === 'vol' ? (
        <VolView und={und} view={volView} width={width} exp={exp} metrics={metrics ?? undefined} low={!head.strip} line={!vol || vol.line} />
      ) : (
        <>
          <div className="thead" style={{ padding: 0, '--fs': String(Math.min(bar, fit.zoom)) }}>
            {side ? <span style={{ width: side, flex: 'none' }} /> : null}
            {fit.side.map((c) => (
              <span key={c.id} className="th" style={{ width: c.width * fit.zoom, boxSizing: 'border-box', paddingRight: 6 * fit.zoom }}>
                {c.label}
              </span>
            ))}
            <StrikeHead width={fit.strikeWidth * fit.zoom} away={away} spotSym={spotSym} />
            {[...fit.side].reverse().map((c) => (
              <span key={c.id} className="th" style={{ width: c.width * fit.zoom, boxSizing: 'border-box', paddingRight: 6 * fit.zoom }}>
                {c.label}
              </span>
            ))}
          </div>
          <ChainGrid chain={chain} exp={exp} view={view} rows={shown} side={side} fit={fit} marks={marks} openKey={openingOf(expKey, open, !!chainLevels(rows, spot))} openStrike={open?.strike} foot={0} spotSym={spotSym} draft={draft} onStage={onStage} onAway={setAway} />
          <ColumnPicker open={picker} onOpenChange={setPicker} shown={fit.side.map((c) => c.id)} />
        </>
      )}
      <Staged draft={draft} width={width} height={head.staged} slim={!head.strip} />
    </>
  )
}

/** Over the strikes; once the price is scrolled out of view, what it is and which way, so that no strike has to make room for it. */
function StrikeHead({ width, away, spotSym }: { width: number; away: PriceAway; spotSym: string }) {
  const spot = useSpot(spotSym)
  const live = useFresh(spotSym)
  const text = away && spot !== undefined ? `${away === 'above' ? '▲' : '▼'} ${px(spot)}` : undefined
  if (!text)
    return (
      <span className="th" style={{ width, textAlign: 'center' }}>
        STRIKE
      </span>
    )
  return (
    <span className={live ? 'th thPrice' : 'th thPrice stale'} style={{ width }} data-testid="chain-price-away">
      {text}
    </span>
  )
}

/** One of the header's parts, folded into a button that opens it in its line. */
function Fold({ label, width, open, onPress, testID }: { label: string; width: number; open: boolean; onPress: () => void; testID: string }) {
  return (
    <button type="button" className={open ? 'chip chipOn' : 'chip'} style={{ width: width - 6, marginLeft: 6, flex: 'none', justifyContent: 'space-between', boxSizing: 'border-box' }} aria-expanded={open} onClick={onPress} data-testid={testID}>
      <span>{label}</span>
      <span className="muted">{open ? '▴' : '▾'}</span>
    </button>
  )
}

const isOptionLeg = (l: TicketDraft['legs'][number]) => isOption(l.instrument.instrumentType)

function Staged({ draft, ...bar }: { draft: TicketDraft; width: number; height: number; slim: boolean }) {
  const [risk, setRisk] = useState(false)
  return (
    <>
      <StagedBar draft={draft} {...bar} onRisk={() => setRisk(true)} />
      <TallSheet open={risk} title="Risk" share={0.7} onClose={() => setRisk(false)} closeID="risk-close">
        <LiveRisk draft={draft} />
      </TallSheet>
    </>
  )
}

/** The staged legs keep their own underlying when another symbol is followed. */
function LiveRisk({ draft }: { draft: TicketDraft }) {
  const market = useMemo(() => riskMarketOf(draft.legs, chains.values()), [draft.legs])
  const streamer = typeof market === 'string' ? undefined : market.streamer
  useQuoteSubs(streamer ? [streamer] : [])
  const spot = useSpot(streamer)
  return typeof market === 'string' ? <Empty>{market}</Empty> : <RiskGraph draft={draft} spot={spot} market={market} />
}

/** What is staged, by its own underlying and dates whatever symbol is followed. A fixed height, so its coming moves nothing but the last strikes. */
function StagedBar({ draft, width, height, slim, onRisk }: { draft: TicketDraft; width: number; height: number; slim: boolean; onRisk: () => void }) {
  useStore(ticket)
  const isNew = waiting(useStore(aside), draft) !== undefined
  const n = useNetPrices(draft)
  const k = barText(useTextScale())
  if (!draft.legs.some(isOptionLeg)) return null
  const price = n ? `${n.mid.effect === 'Debit' ? 'DB' : 'CR'} mid ${exactPx(n.mid.price)}` : 'no quote'
  const bar = stagedBar(draft, price, { width, k, slim, isNew }, pageWidth)
  const { name, first, mark, rest, count, priceBy, oneLine, tight, drawn } = bar
  const pad = tight ? { padding: '0 5px' } : undefined
  const toTicket = () => {
    haptic.tap()
    openTicket()
  }
  return (
    <div className="row bar" style={{ flex: 'none', height, boxSizing: 'border-box', padding: '0 10px', gap: tight ? 6 : 8, borderTop: '1px solid var(--line)', backgroundColor: 'var(--panel-2)' }} data-testid="staged-bar">
      <div
        className={oneLine ? 'row grow' : 'col grow'}
        style={{ gap: oneLine ? 12 : 1, overflow: 'hidden', ...(count ? { alignSelf: 'stretch', justifyContent: 'center' } : {}) }}
        {...(count ? { role: 'button', 'aria-label': `${[name, rest, bar.price].filter(Boolean).join(', ')}. Show every leg in the ticket`, onClick: toTicket, 'data-testid': 'staged-count' } : {})}
      >
        <span className="lbl stagedLine" style={{ fontSize: pt(10 * drawn) }} data-testid="staged-name">
          <span className="strong">{name}</span>
          {priceBy === 'name' ? ` · ${bar.price}` : ''}
          {first ? ` ${first}` : ''}
        </span>
        <span style={{ fontSize: pt(11.5 * drawn) }} className="muted stagedLine" data-testid="staged-legs">
          {mark ? <span className="accent">{mark}</span> : null}
          {rest}
          {priceBy === 'legs' ? <span className="strong">{`${rest ? ' · ' : ''}${bar.price}`}</span> : null}
        </span>
      </div>
      {isNew ? (
        <button
          type="button"
          className="btn btnSm"
          style={pad}
          data-testid="staged-undo"
          onClick={() => {
            haptic.select()
            undoNewOrder()
          }}
        >
          UNDO
        </button>
      ) : null}
      <button type="button" className="btn btnSm" style={pad} onClick={onRisk} data-testid="open-risk">
        RISK
      </button>
      <button
        type="button"
        className="btn btnSm btnPrimary"
        style={pad}
        data-testid="open-ticket"
        onClick={toTicket}
      >
        TRADE
      </button>
    </div>
  )
}

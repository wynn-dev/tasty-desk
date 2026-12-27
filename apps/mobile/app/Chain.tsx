// Options on the followed symbol: the expirations, and either the strikes with
// a chart on the same price scale (calls left, puts right) or the volatility
// views. Tap a bid to sell or an ask to buy; "Pick several legs" adds to the
// order and the strategies build theirs at the money. All of it only fills the
// ticket. The navigation bar has the switch and the menus (chain/Header.tsx).
import { chainLevels, expirationKey, expirationViews } from '@tasty-desk/core/options'
import { isOption, underlyingSymbol } from '@tasty-desk/core/symbols'
import type { ChainExpiration, Instrument, OptionChain } from '@tasty-desk/core/types'
import { useWindowSize } from 'one'
import { iOS } from 'one/ios'
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { openFollowed, select, selection, useMetrics, useSpot, useStripSamples, useSurface } from '../lib/analytics'
import { useBarTake } from '../lib/barTakes'
import { CHAIN_ROW, chainText, chainWindow, chosenColumns, COLUMN_HEADS, fitColumns, HEAD, openingOf, optionDecimals, putSide, windowIsOff, type ChainColumnsFit, type SideColumn } from '../lib/chain'
import { chains } from '../lib/chains'
import { call, conn } from '../lib/conn'
import { px } from '../lib/format'
import { haptic } from '../lib/haptics'
import { riskMarketOf } from '../lib/options'
import { shownExpiration } from '../lib/quoteDetails'
import { useFresh } from '../lib/quotes'
import { tapStrike } from '../lib/staging'
import { multiLeg, settings, ticket, ui, type VolViewId } from '../lib/state'
import { useStore } from '../lib/store'
import { useQuoteSubs } from '../lib/subs'
import { barText, useTextScale } from '../lib/textScale'
import type { TicketDraft } from '../lib/ticket'
import { volExpiration } from '../lib/vol'
import { Empty } from './bits'
import { ChainGrid, useChainMarks, type PriceAway } from './chain/Grid'
import { OptionsHeader, OptionsTitle, shownColumns, TITLE } from './chain/Header'
import { riskShown } from './chain/Strategies'
import { LegsBar } from './chain/LegsBar'
import { Nothing } from './chain/Nothing'
import { OptionStats } from './chain/Stats'
import { ExpirationStrip } from './chain/Strip'
import { usePaneInsets, useRail } from './Page'
import { RiskGraph } from './RiskGraph'
import { TallSheet } from './SheetBody'
import { useSize } from './size'
import { useGridMode } from './theme'
import { ScreenShown } from './visible'
import { VOL_VIEWS, VolView } from './vol/VolView'

/** the chart beside the strikes on a narrow screen */
const SIDE_W = 112
/** What stands over the strikes, in points at the standard text size. */
const CHIPS = 46
const HEADS = 22
/** A pane lower than this has the names of the volatility views and the figures in one line. */
const LOW = 340

function underlyingOf(i: Instrument): Instrument {
  if (!isOption(i.instrumentType)) return i
  const symbol = i.underlying ?? underlyingSymbol(i.symbol)
  return { symbol, instrumentType: i.instrumentType === 'Future Option' ? 'Future' : 'Equity', streamerSymbol: symbol }
}

export function Chain({ testID = 'chain' }: { testID?: string }) {
  const box = useRef<HTMLDivElement | null>(null)
  const size = useSize(box)
  const clear = usePaneInsets()
  const symbol = useStore(ui, (s) => s.symbol)
  const und = useMemo(() => underlyingOf(symbol), [symbol])
  const online = useStore(conn, (c) => c.state === 'ready')
  const [loaded, setLoaded] = useState<OptionChain | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tries, setTries] = useState(0)
  const chain = loaded?.underlying === und.symbol ? loaded : (chains.get(und.symbol) ?? null)
  const picked = useStore(selection, (s) => s[und.symbol]?.expiry)
  const start = useMemo(() => (chain?.expirations.some((e) => e.strikes.length) ? shownExpiration(chain, picked) : undefined), [chain, picked])
  // the server samples some expirations only: the volatility views open on one of those
  const vol = useStore(ui, (s) => s.chainMode === 'vol')
  const surface = useSurface(vol && !picked ? und.symbol : undefined)
  const exp = useMemo(() => (vol && !picked && chain && start ? volExpiration(chain, surface, start) : start), [vol, picked, chain, start, surface])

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
  }, [und.symbol, online, tries])
  useLayoutEffect(() => {
    if (chain) openFollowed(und.symbol, chain, symbol)
  }, [und.symbol, chain, symbol])

  // the picked legs stand in the bar while this tab is up
  const up = useContext(ScreenShown)
  const legs = useStore(ticket, (d) => d.legs.some((l) => isOption(l.instrument.instrumentType)))
  useBarTake('legs', useMemo(() => (up && legs ? <LegsBar /> : null), [up, legs]))

  const width = size.w - clear.left - clear.right
  // the chart stands beside this pane, not over it or away
  const beside = useWindowSize().width - size.w > 100
  const rail = useRail()
  const height = size.h - clear.top - clear.bottom - (rail ? TITLE : 0)
  return (
    <div ref={box} className="panel grow" style={{ boxSizing: 'border-box', paddingTop: clear.top, paddingLeft: clear.left, paddingRight: clear.right }} data-testid={testID}>
      <OptionsHeader und={und} chain={chain ?? undefined} exp={exp} />
      {rail && width > 0 ? (
        <div style={{ paddingLeft: 16, flex: 'none' }}>
          <OptionsTitle inst={und} room={width - 28} strategies={{ und, chain: chain ?? undefined, exp }} />
        </div>
      ) : null}
      {width <= 0 ? null : chain && exp ? (
        <Loaded key={und.symbol} und={und} chain={chain} exp={exp} width={width} height={height} foot={clear.bottom} beside={beside} />
      ) : chain ? (
        <Nothing title={`No options for ${und.symbol}`} symbol="square.stack.3d.up.slash" height={height} />
      ) : error ? (
        <Nothing title="Options did not load" symbol="exclamationmark.triangle" why={error} height={height} onRetry={() => setTries((n) => n + 1)} />
      ) : online ? (
        <Coming width={width} side={beside ? 0 : SIDE_W} />
      ) : (
        <Nothing title="Offline" symbol="wifi.slash" why={`Options for ${und.symbol} show when the server is back.`} height={height} />
      )}
      <Risk />
    </div>
  )
}

/** Grey bars where the expirations and strikes will be, as high as they are. */
function Coming({ width, ...p }: { width: number; side: number }) {
  const k = barText(useTextScale())
  const bar = (w: number, h = 12) => <span className="coming" style={{ width: w, height: h }} />
  const side = width < 560 ? p.side : 0
  return (
    <div className="col grow" style={{ overflow: 'hidden' }} data-testid="chain-loading">
      <div className="row" style={{ height: (CHIPS + HEADS) * k, padding: '0 20px 22px', gap: 28, boxSizing: 'border-box' }}>
        {Array.from({ length: 8 }, (_, i) => (
          <span key={i} className="col" style={{ gap: 6, flex: 'none' }}>
            {bar(48)}
            {bar(60, 9)}
          </span>
        ))}
      </div>
      {Array.from({ length: 24 }, (_, i) => (
        <div key={i} className="row" style={{ flex: 'none', height: CHAIN_ROW, paddingLeft: side, justifyContent: 'space-around' }}>
          {bar(34)}
          {bar(34)}
          {bar(42)}
          {bar(34)}
          {bar(34)}
        </div>
      ))}
    </div>
  )
}

function Loaded({ und, chain, exp, width, height, foot, beside }: { und: Instrument; chain: OptionChain; exp: ChainExpiration; width: number; height: number; foot: number; beside: boolean }) {
  const mode = useStore(ui, (s) => s.chainMode)
  const [away, setAway] = useState<PriceAway>(null)
  const [home, setHome] = useState(0)
  const draft = useStore(ticket)
  const each = useStore(settings, (s) => s.chainStrikes)
  const chosen = useStore(settings, (s) => s.chainColumns)
  const open = useStore(selection, (s) => s[und.symbol]?.open)
  const metrics = useMetrics(und.symbol)
  const text = useTextScale()
  const bar = barText(text)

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
  const rowText = chainText(height - (CHIPS + HEADS) * bar, text)
  const marks = useChainMarks()
  // the dearest strike at the top, as on the chart
  const shown = useMemo(() => [...rows].reverse(), [rows])
  const canvas = useGridMode() === 'canvas'
  const side = canvas && !beside && width < 560 && text <= 1.5 ? SIDE_W : 0
  const decimals = optionDecimals(exp.tickSizes ?? chain.tickSizes)
  const fit = useMemo(() => fitColumns(chosenColumns(chosen), width - side, Math.min(top, spot ?? top), rowText, 58, decimals), [chosen, width, side, top, spot === undefined, rowText, decimals])
  useEffect(() => shownColumns.set(fit.side.map((c) => c.id)), [fit])

  const onStage = useCallback((inst: Instrument, side: 'buy' | 'sell') => {
    haptic.select()
    tapStrike(inst, side, multiLeg.get())
  }, [])
  const onExpiration = useCallback((key: string) => select(und.symbol, { expiry: key, delta: undefined, open: undefined }), [und.symbol])
  const toMoney = () => {
    haptic.select()
    if (open) select(und.symbol, { open: undefined })
    setHome((n) => n + 1)
  }

  return (
    <>
      <ExpirationStrip views={views} selected={expKey} width={width} onSelect={onExpiration} />
      {mode === 'vol' ? (
        <Volatility und={und} exp={exp} metrics={metrics ?? undefined} width={width} height={height} foot={foot} />
      ) : (
        <>
          <Heads fit={fit} side={side} high={HEADS * bar} zoom={Math.min(bar, fit.zoom)} away={away} spotSym={spotSym} onMoney={toMoney} />
          <ChainGrid chain={chain} exp={exp} view={view} rows={shown} side={side} beside={beside} fit={fit} marks={marks} openKey={`${openingOf(expKey, open, !!chainLevels(rows, spot))}|${home}`} openStrike={open?.strike} foot={foot} spotSym={spotSym} draft={draft} onStage={onStage} onAway={setAway} />
        </>
      )}
    </>
  )
}

/** Over the strikes: which side is which, and what the columns beside bid and ask are. */
function Heads({ fit, side, high, zoom, away, spotSym, onMoney }: { fit: ChainColumnsFit; side: number; high: number; zoom: number; away: PriceAway; spotSym: string; onMoney: () => void }) {
  const half = (cols: readonly SideColumn[], name: string) => {
    const quotes = cols.filter((c) => c.id === 'bid' || c.id === 'ask').reduce((n, c) => n + c.width * fit.zoom, 0)
    return cols.map((c) =>
      c.id === 'ask' ? null : (
        <span key={c.id} className="chainHead" style={c.id === 'bid' ? { width: quotes } : { width: c.width * fit.zoom, textAlign: 'right', paddingRight: HEAD.pad * fit.zoom, boxSizing: 'border-box' }}>
          {c.id === 'bid' ? name : COLUMN_HEADS[c.id]}
        </span>
      )
    )
  }
  return (
    <div className="row" style={{ flex: 'none', height: high, '--fs': String(zoom) }}>
      {side ? <span style={{ width: side, flex: 'none' }} /> : null}
      {half(fit.side, 'Calls')}
      <Away width={fit.strikeWidth * fit.zoom} away={away} spotSym={spotSym} onPress={onMoney} />
      {half(putSide(fit.side), 'Puts')}
    </div>
  )
}

/** Once the price is scrolled out of view, what it is and which way; a tap goes back to it. */
function Away({ width, away, spotSym, onPress }: { width: number; away: PriceAway; spotSym: string; onPress: () => void }) {
  const spot = useSpot(spotSym)
  const live = useFresh(spotSym)
  if (!away || spot === undefined) return <span style={{ width, flex: 'none' }} />
  return (
    <button type="button" className={live ? 'chainAway' : 'chainAway stale'} style={{ width }} onClick={onPress} aria-label={`Back to the price, ${px(spot)}, ${away === 'above' ? 'further up' : 'further down'}`} data-testid="chain-price-away">
      {`${away === 'above' ? '↑' : '↓'} ${px(spot)}`}
    </button>
  )
}

function Volatility({ und, exp, metrics, width, height, foot }: { und: Instrument; exp: ChainExpiration; metrics?: Parameters<typeof VolView>[0]['metrics']; width: number; height: number; foot: number }) {
  const view = useStore(ui, (s) => s.volView)
  const low = height < LOW
  const names = low ? Math.min(300, width * 0.6) : width - 24
  return (
    <div className="col grow" style={{ paddingBottom: foot, boxSizing: 'border-box' }}>
      <div className="row" style={{ flex: 'none', height: 44, paddingLeft: 12 }}>
        <iOS.Picker
          label="Volatility view"
          selection={view}
          testID="vol-views"
          style={{ width: names, height: 36 }}
          swiftStyle={{ pickerStyle: 'segmented' }}
          onSelectionChange={(next) => {
            haptic.select()
            ui.set((s) => ({ ...s, volView: next as VolViewId }))
          }}
        >
          {VOL_VIEWS.map((v) => (
            <iOS.Text key={v.id} text={v.label} swiftStyle={{ tag: v.id }} />
          ))}
        </iOS.Picker>
        {low ? <OptionStats underlying={und} exp={exp} width={width - names - 12} /> : null}
      </div>
      <VolView und={und} view={view} width={width} exp={exp} metrics={metrics} low={low} />
      {low ? null : <OptionStats underlying={und} exp={exp} width={width} />}
    </div>
  )
}

/** The risk graph of the picked legs, from the strategies' menu. */
function Risk() {
  const open = useStore(riskShown)
  const draft = useStore(ticket)
  const { height } = useWindowSize()
  // cleared or sent under it: it goes, and does not come back with the next legs
  const legs = draft.legs.length > 0
  useEffect(() => {
    if (open && !legs) riskShown.set(false)
  }, [open, legs])
  // as high as the graph and its figures, which grow with the text
  const high = 80 + 200 * barText(useTextScale())
  return (
    <TallSheet open={open && legs} title="Risk" share={Math.min(0.6, high / height)} onClose={() => riskShown.set(false)} closeID="risk-close">
      <div style={{ padding: '4px 20px 20px' }}>
        <LiveRisk draft={draft} />
      </div>
    </TallSheet>
  )
}

/** The picked legs keep their own underlying when another symbol is followed. */
function LiveRisk({ draft }: { draft: TicketDraft }) {
  const market = useMemo(() => riskMarketOf(draft.legs, chains.values()), [draft.legs])
  const streamer = typeof market === 'string' ? undefined : market.streamer
  useQuoteSubs(streamer ? [streamer] : [])
  const spot = useSpot(streamer)
  return typeof market === 'string' ? <Empty>{market}</Empty> : <RiskGraph draft={draft} spot={spot} market={market} />
}

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { quoteMid } from '@shared/orders'
import { CHAIN_COLUMNS, chainMarks, chosenExpiration, easternDateOf, expirationKey, expirationMarks, expirationViews, isFixedColumn, legMarksOn, metricsIvFor, nearestStrikeIndex, type ChainColumn, type ChainColumnId, type ExpirationChoice, type LegMark } from '@shared/options'
import type { ChainExpiration, ChainStrike, Instrument, OptionChain as Chain, Quote } from '@shared/types'
import { nameOfSymbol } from '@shared/symbols'
import { bare, closeItem, columnMenu, copyItem, fillTicket, watchItem } from '../actions'
import { tasty } from '../api'
import { getGridTheme, onDensity } from '../components/canvasGrid'
import { ColumnPicker } from '../components/ColumnPicker'
import { cleanError, Empty, LinkPicker, Seg, SymbolInput, Toolbar } from '../components/common'
import { openMenu } from '../components/ContextMenu'
import { decimalsFor, fmtPrice } from '../format'
import { useLook } from '../look'
import { useMetrics } from '../store/analytics'
import { setLinked, useAccount, useLinked, useWorkingOrders } from '../store/app'
import { chainColumns } from '../store/columns'
import { getLiveQuote, getQuote, release, retain, subscribeQuote, useQuoteSubscriptions } from '../store/quotes'
import { ChainGrid, type ChainGridProps, type Right } from './chain/ChainGrid'
import { ExpirationPick, expirationLabel, Expirations } from './chain/Expirations'
import { OptionsHeader } from './options/OptionsHeader'
import type { BuilderChoice } from './options/builder'
import { StrategyBuilder } from './options/StrategyBuilder'
import type { BaseParams, PanelProps } from './types'

const GROUPS: { id: ChainColumn['group']; label: string }[] = [
  { id: 'market', label: 'Price and volatility' },
  { id: 'greeks', label: 'Greeks' },
  { id: 'activity', label: 'Activity' }
]
/** As the picker lists them: from the strike outwards, as they stand in the chain. */
const COLUMN_GROUPS = GROUPS.map((g) => ({ label: g.label, columns: CHAIN_COLUMNS.filter((c) => c.group === g.id && !isFixedColumn(c.id)).reverse() }))

export interface ChainParams extends BaseParams {
  /** the expiration picked, also under another symbol: a symbol without it shows the nearest and leaves the choice alone */
  expiration?: string
  /** tells two on one date apart under the next symbol */
  expirationKind?: ExpirationChoice['kind']
  settlement?: string
  window?: number
  symbol?: string
  /** the strategy builder is open under the grid */
  builder?: boolean
}

const SpotQuote = memo(function SpotQuote({ sym, label }: { sym: string | undefined; label: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const look = useLook()
  useLayoutEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d', { alpha: false })
    if (!ctx) return
    const theme = getGridTheme()
    let dpr = window.devicePixelRatio || 1
    const cssH = 18
    let cssW = 0
    let prevPrice = ''
    let shown = false

    const apply = (uq: Quote | undefined) => {
      if (!uq) {
        if (shown) {
          canvas.style.display = 'none'
          shown = false
        }
        return
      }
      const next = fmtPrice(quoteMid(uq))
      if (shown && next === prevPrice) return
      prevPrice = next
      if (!shown) {
        shown = true
        ctx.font = theme.fontBold
        const pw = ctx.measureText(next).width
        let lw = 0
        if (label) {
          ctx.font = theme.font
          lw = ctx.measureText(' ' + label).width
        }
        cssW = Math.max(54, Math.ceil(pw + lw) + 12)
        canvas.width = Math.round(cssW * dpr)
        canvas.height = Math.round(cssH * dpr)
        canvas.style.width = `${cssW}px`
        canvas.style.height = `${cssH}px`
        canvas.style.display = 'inline-block'
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.fillStyle = theme.panel
      ctx.fillRect(0, 0, cssW, cssH)
      ctx.font = theme.fontBold
      ctx.fillStyle = theme.text
      ctx.textBaseline = 'middle'
      ctx.textAlign = 'left'
      ctx.fillText(next, 0, cssH / 2)
      if (label) {
        const pw = ctx.measureText(next).width
        ctx.font = theme.font
        ctx.fillStyle = theme.muted
        ctx.fillText(' ' + label, pw, cssH / 2)
      }
    }
    apply(getQuote(sym))
    const off = sym ? subscribeQuote(sym, apply) : undefined
    const offDensity = onDensity(() => {
      dpr = window.devicePixelRatio || 1
      shown = false
      apply(getQuote(sym))
    })
    return () => {
      off?.()
      offDensity()
    }
  }, [sym, label, look])
  return <canvas ref={canvasRef} className="quote-head" style={{ display: 'none', verticalAlign: 'middle' }} />
})

/**
 * Counts up every 5 s, for what drifts slowly (days left, moves, sampled IVs);
 * every second at first, while a new `subject` is still filling in.
 */
function useBeat(subject: unknown): number {
  const [n, setN] = useState(0)
  useEffect(() => {
    let s = 0
    const id = setInterval(() => (++s <= 5 || s % 5 === 0) && setN((x) => x + 1), 1000)
    return () => clearInterval(id)
  }, [subject])
  return n
}

/**
 * The strike the window is built around. It follows spot in steps, not tick by
 * tick, and never moves strikes while `held` (the pointer is over them).
 */
function useAnchor(exp: ChainExpiration | undefined, spotSym: string | undefined, width: number, held: { current: boolean }): number {
  const [at, setAt] = useState<{ exp?: ChainExpiration; index: number }>({ index: -1 })
  const start = useMemo(() => {
    if (!exp) return -1
    const spot = quoteMid(getQuote(spotSym)) ?? exp.spot
    return spot === undefined ? Math.floor(exp.strikes.length / 2) : nearestStrikeIndex(exp.strikes, spot)
  }, [exp, spotSym])
  const index = at.exp === exp && at.index >= 0 ? at.index : start
  const now = useRef(index)
  now.current = index
  useEffect(() => {
    if (!exp || !spotSym) return
    retain([spotSym])
    const drift = Math.max(2, Math.floor(width / 3))
    let first = quoteMid(getQuote(spotSym)) === undefined
    const off = subscribeQuote(spotSym, (q) => {
      const spot = quoteMid(q)
      if (spot === undefined || (held.current && !first)) return
      const next = nearestStrikeIndex(exp.strikes, spot)
      if (first ? next !== now.current : Math.abs(next - now.current) >= drift) setAt({ exp, index: next })
      first = false
    })
    return () => {
      off()
      release([spotSym])
    }
  }, [exp, spotSym, width, held])
  return index
}

export function OptionChain({ params, update, setTitle }: PanelProps<ChainParams>) {
  const linked = useLinked(params.link)
  const [local, setLocal] = useState<Instrument | undefined>()
  const under = linked && linked.instrumentType !== 'Equity Option' && linked.instrumentType !== 'Future Option' ? linked : local
  const [loaded, setLoaded] = useState<{ symbol: string; chain: Chain } | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const width = params.window ?? 12
  // Never the last symbol's strikes under this symbol's name.
  const chain = loaded && loaded.symbol === under?.symbol ? loaded.chain : undefined

  useEffect(() => {
    if (!under && params.symbol) void tasty.resolve(params.symbol).then(setLocal).catch(() => {})
  }, [params.symbol, under])

  useEffect(() => setTitle(under ? `Chain · ${nameOfSymbol(under.symbol)}` : 'Option Chain'), [under?.symbol, setTitle])

  useEffect(() => {
    if (!under) return
    let alive = true
    setErr(null)
    tasty
      .chain(under)
      .then((c) => alive && setLoaded({ symbol: under.symbol, chain: c }))
      .catch((e) => alive && setErr(cleanError(e)))
    if (params.symbol !== under.symbol) update({ symbol: under.symbol })
    return () => {
      alive = false
    }
  }, [under?.symbol])

  const { expiration: picked, expirationKind: kind, settlement } = params
  const exp = useMemo(() => chain && chosenExpiration(chain.expirations, picked ? { key: picked, kind, settlement } : undefined), [chain, picked, kind, settlement])
  const expKey = exp && expirationKey(exp)

  // A futures option is priced off its own future, not the one typed in.
  const [resolved, setResolved] = useState<string | undefined>()
  const ownFuture = exp?.underlying && exp.underlying !== under?.symbol ? exp.underlying : undefined
  useEffect(() => {
    setResolved(undefined)
    if (!ownFuture || exp?.underlyingStreamer) return
    let alive = true
    void tasty.resolve(ownFuture).then((i) => alive && setResolved(i.streamerSymbol)).catch(() => {})
    return () => {
      alive = false
    }
  }, [ownFuture, exp?.underlyingStreamer])
  const underSym = ownFuture ? (exp?.underlyingStreamer ?? resolved) : under?.streamerSymbol

  // ---- expirations ----
  const metrics = useMetrics(chain && chain.instrumentType === 'Equity Option' ? chain.underlying : undefined)
  const beat = useBeat(chain)
  // never the typed future for options on another one
  const streamerOf = (e: ChainExpiration) => e.underlyingStreamer ?? (e.underlying && e.underlying !== under?.symbol ? undefined : under?.streamerSymbol)
  const spotOf = (e: ChainExpiration) => quoteMid(getQuote(streamerOf(e))) ?? e.spot
  // Where the metrics have no IV (futures), read it off the at-the-money call.
  const samples = useMemo(() => {
    const out = new Map<ChainExpiration, string>()
    for (const e of chain?.expirations ?? []) {
      const spot = spotOf(e)
      if (spot === undefined || !e.strikes.length || (metricsIvFor(metrics ?? chain?.metrics, e.date, e.settlement) ?? e.iv) !== undefined) continue
      out.set(e, e.strikes[nearestStrikeIndex(e.strikes, spot)].callStreamer)
    }
    return out
  }, [chain, metrics, beat])
  const stripSyms = useMemo(() => {
    const syms = new Set(samples.values())
    for (const e of chain?.expirations ?? []) syms.add(streamerOf(e) ?? '')
    return [...syms].sort()
  }, [chain, samples, under?.symbol, under?.streamerSymbol])
  useQuoteSubscriptions(stripSyms)
  const views = useMemo(
    () => (chain ? expirationViews(chain, { metrics, spot: spotOf, iv: (e) => getQuote(samples.get(e))?.iv }) : []),
    [chain, metrics, samples, beat]
  )
  const view = views.find((v) => v.key === expKey)
  const viewsNow = useRef(views)
  viewsNow.current = views
  const selectExpiration = useCallback(
    (expiration: string) => {
      const v = viewsNow.current.find((v) => v.key === expiration)
      update({ expiration, expirationKind: v?.kind, settlement: v?.settlement })
    },
    [update]
  )
  // The date picked under another symbol, while this one doesn't have it. One that has passed is no longer a choice.
  const pickedDate = picked?.split('|')[0]
  const missing = exp && pickedDate && pickedDate !== exp.date && pickedDate >= easternDateOf(Date.now()) ? pickedDate : undefined

  // ---- strikes ----
  const held = useRef(false)
  const anchor = useAnchor(exp, underSym, width, held)
  const strikes = useMemo(() => (exp ? exp.strikes.slice(Math.max(0, anchor - width), anchor + width + 1) : []), [exp, width, anchor])
  const strikeSyms = useMemo(() => strikes.flatMap((s) => [s.callStreamer, s.putStreamer]), [strikes])
  useQuoteSubscriptions(strikeSyms)

  const { positions } = useAccount()
  const orders = useWorkingOrders()
  const marks = useMemo(() => chainMarks(positions, orders), [positions, orders])
  const dateMarks = useMemo(() => expirationMarks(chain?.expirations ?? [], marks), [chain, marks])
  const columns = chainColumns.use()
  const [visible, setVisible] = useState<ChainColumnId[]>([])

  const tickSizes = exp?.tickSizes ?? chain?.tickSizes
  const decimals = useMemo(() => Math.max(2, ...(tickSizes ?? []).map((t) => decimalsFor(t.value))), [tickSizes])
  const order = useCallback(
    (s: ChainStrike, right: Right, side: 'buy' | 'sell', append: boolean) => {
      if (!chain) return undefined
      const [symbol, streamerSymbol] = right === 'call' ? [s.call, s.callStreamer] : [s.put, s.putStreamer]
      // Only a price from this connection may go into a ticket.
      const q = getLiveQuote(streamerSymbol)
      return {
        color: params.link,
        replace: !append,
        usualSize: true as const,
        legs: [
          {
            instrument: {
              symbol,
              instrumentType: chain.instrumentType,
              streamerSymbol,
              underlying: exp?.underlying ?? chain.underlying,
              tickSizes,
              // a futures chain has no share count to fall back on
              multiplier: exp?.multiplier ?? (chain.instrumentType === 'Future Option' ? undefined : chain.sharesPerContract)
            },
            side,
            ratio: 1
          }
        ],
        price: side === 'buy' ? q?.ask : q?.bid
      }
    },
    [chain, exp, params.link, tickSizes]
  )
  const pick = useCallback(
    (...at: Parameters<typeof order>) => {
      const o = order(...at)
      if (o) tasty.stage(o)
    },
    [order]
  )

  // ---- strategy builder: its legs are marked in the grid, a click on a strike places it ----
  const [legs, setLegs] = useState<LegMark[]>([])
  const shownLegs = useMemo(() => legMarksOn(legs, expKey), [legs, expKey])
  const choice = useRef<BuilderChoice | undefined>(undefined)
  const [clicked, setClicked] = useState<{ strike: number; n: number } | undefined>()
  const pickStrike = useCallback((strike: number) => setClicked((c) => ({ strike, n: (c?.n ?? 0) + 1 })), [])
  const canPlace = !!params.builder
  /** the chain on screen: a menu opened on another one is of no more use */
  const now = useRef<{ chain?: Chain; expKey?: string; columns: readonly ChainColumnId[]; order: typeof order }>({ columns, order })
  now.current = { chain, expKey, columns, order }
  const onMenu = useCallback<NonNullable<ChainGridProps['onMenu']>>(
    (e, { strike: s, right, column }) => {
      const at = e.target as Element
      if (!s) {
        const fixed = !!column && isFixedColumn(column.id)
        return openMenu(e, () => columnMenu(at, column?.name, column && !fixed ? () => chainColumns.set(now.current.columns.filter((c) => c !== column.id)) : undefined))
      }
      const fill = (kind: Right, side: 'buy' | 'sell', append = false) => {
        const o = now.current.order(s, kind, side, append)
        if (o) fillTicket(o)
      }
      openMenu(e, () => {
        if (now.current.chain !== chain || now.current.expKey !== expKey) return 'The chain now shows something else.'
        if (!right) {
          return {
            // both contracts: the name of one without its letter
            title: nameOfSymbol(s.call).replace(/(\d)C(?= |$)/, '$1'),
            items: [
              { label: 'Buy the call in ticket', act: () => fill('call', 'buy') },
              { label: 'Sell the call in ticket', act: () => fill('call', 'sell') },
              'line',
              { label: 'Buy the put in ticket', act: () => fill('put', 'buy') },
              { label: 'Sell the put in ticket', act: () => fill('put', 'sell') },
              'line',
              canPlace && { label: 'Place the strategy here', act: () => pickStrike(s.strike) }
            ]
          }
        }
        const [symbol, streamerSymbol] = right === 'call' ? [s.call, s.callStreamer] : [s.put, s.putStreamer]
        return {
          title: nameOfSymbol(symbol),
          items: [
            { label: 'Buy in ticket', hint: 'at the ask', act: () => fill(right, 'buy') },
            { label: 'Sell in ticket', hint: 'at the bid', act: () => fill(right, 'sell') },
            { label: 'Add a bought leg', act: () => fill(right, 'buy', true) },
            { label: 'Add a sold leg', act: () => fill(right, 'sell', true) },
            closeItem(params.link, symbol),
            'line',
            watchItem(bare(symbol, chain?.instrumentType, streamerSymbol)),
            copyItem(symbol)
          ]
        }
      })
    },
    [chain, expKey, canPlace, params.link, pickStrike]
  )
  // A click belongs to the chain it was made in, and to the builder that was open.
  useEffect(() => setClicked(undefined), [chain, params.builder])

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
        {chain && <ExpirationPick views={views} selected={expKey} onSelect={selectExpiration} />}
        <SpotQuote sym={underSym} label={ownFuture ?? ''} />
        <span className="spacer" />
        <Seg
          value={String(width)}
          onChange={(v) => update({ window: Number(v) })}
          options={[6, 12, 20, 40].map((n) => ({ v: String(n), label: `±${n}` }))}
        />
        <ColumnPicker groups={COLUMN_GROUPS} chosen={columns} visible={visible} onChange={chainColumns.set} />
        <button className={`toggle${params.builder ? ' on' : ''}`} aria-pressed={!!params.builder} onClick={() => update({ builder: !params.builder })} title="Build a spread from this chain and stage it in the ticket">
          Strategy
        </button>
      </Toolbar>
      <div className={`chain-main${params.builder && chain && exp ? ' building' : ''}`}>
        <OptionsHeader chain={chain ?? null} exp={exp} under={under} />
        {chain && <Expirations views={views} marks={dateMarks} selected={expKey} onSelect={selectExpiration} />}
        {missing && (
          <div className="exp-missing" role="status">
            <b>{expirationLabel(exp!.date)}</b> is the nearest: {under?.symbol} has no {expirationLabel(missing)}
          </div>
        )}
        {err && <div className="error-box">{err}</div>}
        {!under ? (
          <Empty>Pick an underlying (AAPL, SPY, /ES…)</Empty>
        ) : !chain ? (
          !err && <Empty>Loading chain…</Empty>
        ) : !exp ? (
          <Empty>No options</Empty>
        ) : (
          <div className="chain-body" onPointerEnter={() => (held.current = true)} onPointerLeave={() => (held.current = false)}>
            <ChainGrid
              link={params.link}
              strikes={strikes}
              expKey={`${chain.underlying}|${expKey}`}
              spotSym={underSym}
              spotHint={exp.spot}
              sigma={view?.movePct}
              t={view?.t}
              decimals={decimals}
              columns={columns}
              marks={marks}
              legs={shownLegs}
              onPick={pick}
              onStrike={params.builder ? pickStrike : undefined}
              onVisible={setVisible}
              onMenu={onMenu}
            />
          </div>
        )}
        {params.builder && chain && exp && <StrategyBuilder chain={chain} exp={exp} spotSym={underSym} link={params.link} anchor={clicked} onLegs={setLegs} last={choice} onClose={() => update({ builder: false })} />}
      </div>
    </div>
  )
}

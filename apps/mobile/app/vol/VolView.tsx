// The volatility views of the followed symbol, live from the server's surface:
// smile, term structure, 25-delta skew, heatmap and the 3D surface. They share
// the chain's expiration; touching a chart moves the selection.
import { easternDateOf, expirationKey, ivAtCallDelta, resolveSelection, toSlices, type Scale, type Slice } from '@tasty-desk/core/options'
import type { ChainExpiration, Instrument, MarketMetrics } from '@tasty-desk/core/types'
import { Gestures, useGesture } from 'one/gestures'
import * as UI from 'one/ui'
import { useValue } from 'one/values'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { select, selection, useSurface, type OptionSelection } from '../../lib/analytics'
import { clientRef, conn } from '../../lib/conn'
import { ems } from '../../lib/gridFit'
import { haptic } from '../../lib/haptics'
import { TEST_HOOKS } from '../../lib/hooks'
import type { VolViewId } from '../../lib/state'
import { useStore } from '../../lib/store'
import { barText, useTextScale } from '../../lib/textScale'
import { noCanvas } from '../../lib/testing'
import { cellSelection, heatReadout, missingSlice, volDate, volReadout } from '../../lib/vol'
import { Empty } from '../bits'
import { Nothing } from '../chain/Nothing'
import type { SkContext } from '../grid/CanvasGrid'
import { useSize } from '../size'
import { useDark, usePalette } from '../theme'
import { heatGeometry, heatModel, HEAT, paintHeat, paintSmile, paintTime, plotOf, skewModel, smileModel, smileStrikeAt, smileX, termModel, timeX, type NamePlaces } from './paint'
import { Surface3D, surfaceModel } from './Surface3D'

export const VOL_VIEWS: { id: VolViewId; label: string }[] = [
  { id: 'smile', label: 'Smile' },
  { id: 'term', label: 'Term' },
  { id: 'skew', label: 'Skew' },
  { id: 'heatmap', label: 'Heat' },
  { id: 'surface', label: '3D' }
]

interface VolProps {
  und: Instrument
  view: VolViewId
  exp: ChainExpiration
  metrics?: MarketMetrics
  /** width of the panel, which the heatmap's columns go by */
  width: number
  /** a low pane: what is picked takes one line, and the drawing the rest */
  low: boolean
}

export function VolView({ und, view, exp, metrics, width: points, low }: VolProps) {
  // laid out at the standard text size in a panel that much narrower, then enlarged as a whole
  const zoom = barText(useTextScale())
  const width = points / zoom
  const surface = useSurface(und.symbol)
  const online = useStore(conn, (c) => c.state === 'ready')
  const strike = useStore(selection, (s) => s[und.symbol]?.strike)
  const delta = useStore(selection, (s) => s[und.symbol]?.delta)
  const old = !online || surface?.state === 'stale'
  const slices = useMemo(() => (surface ? toSlices(old ? { ...surface, state: 'stale' } : surface) : []), [surface, old])
  const today = easternDateOf(Date.now())
  const expKey = expirationKey(exp)
  const picked = resolveSelection(slices, { expiry: expKey, strike })

  if (surface === null) return <None title="This server does not send volatility" why="Update it to see the volatility views." />
  if (surface?.state === 'error' && !picked) {
    const again = () => {
      const c = clientRef.get()
      c?.unsubscribeSurface(und.symbol)
      c?.subscribeSurface(und.symbol)
    }
    return <None title={`No volatility for ${und.symbol}`} why={surface.error} onRetry={again} />
  }
  if (!picked || picked.slice.state === 'empty') return online ? <Waiting low={low} zoom={zoom} /> : <None title="Offline" why={`Volatility for ${und.symbol} shows when the server is back.`} offline />

  const { slice, point } = picked
  const missing = missingSlice(exp, slice, today)
  const cell = heatReadout(slice, point, missing ? undefined : delta, width)
  const said = volReadout(view, slices, slice, point, cell, today)
  return (
    <div className="col grow" data-testid="vol-view">
      <VolCanvas
        symbol={und.symbol}
        view={view}
        slices={slices}
        slice={slice}
        chosen={expKey}
        strike={point?.strike}
        cell={cell.cell ? cell.delta : undefined}
        width={width}
        zoom={zoom}
        metrics={metrics}
        today={today}
        low={low}
        said={said}
        missing={missing}
        old={old}
      />
    </div>
  )
}

function None({ title, why, offline, onRetry }: { title: string; why?: string; offline?: boolean; onRetry?: () => void }) {
  const host = useRef<HTMLDivElement | null>(null)
  const { h } = useSize(host)
  return (
    <div ref={host} className="col grow" data-testid="vol-view">
      {h ? <Nothing title={title} symbol={offline ? 'wifi.slash' : 'exclamationmark.triangle'} why={why} height={h} onRetry={onRetry} /> : null}
    </div>
  )
}

/** The empty plot, and after a moment the sign that it is on its way. */
function Waiting({ low, zoom }: { low: boolean; zoom: number }) {
  const [late, setLate] = useState(false)
  useEffect(() => {
    const t = setTimeout(() => setLate(true), 300)
    return () => clearTimeout(t)
  }, [])
  return (
    <div className="col grow" style={{ padding: `${(low ? SLOT_LOW : SLOT) * zoom + 20}px 48px 26px 16px`, justifyContent: 'space-between', position: 'relative' }} data-testid="vol-loading">
      {[0, 1, 2, 3, 4].map((i) => (
        <span key={i} style={{ height: 1, backgroundColor: 'var(--line)' }} />
      ))}
      {late ? (
        <div style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }} aria-label="Volatility is loading">
          <UI.Spinner size="regular" />
        </div>
      ) : null}
    </div>
  )
}

/** The room over the drawing for what is picked, in points at the standard text size. */
const SLOT = 48
const SLOT_LOW = 30

/** What is picked, over its place in the drawing (`x`), or at the left where it has none. */
function Slot({ low, zoom, width, x, name, figures, old }: { low: boolean; zoom: number; width: number; x?: number; name: string; figures: string; old: boolean }) {
  const [a, b] = [ems(name) * 14.5, ems(figures) * 12.5]
  const wide = Math.min(width - 16, 24 + (low ? a + 8 + b : Math.max(a, b)))
  const left = x === undefined ? 12 : Math.max(8, Math.min(width - 8 - wide, x - wide / 2))
  return (
    <div className="volSlot bar" style={{ height: (low ? SLOT_LOW : SLOT) * zoom }}>
      <div className={low ? 'volPick volPickLow' : 'volPick'} style={{ left: left * zoom, width: wide * zoom, alignItems: low ? 'center' : x === undefined ? 'flex-start' : 'center' }} data-testid="vol-readout">
        <span className={old ? 'volName stale' : 'volName'}>{name}</span>
        <span className="volFigures">{figures}</span>
      </div>
    </div>
  )
}

/** The picked expiration is none of those the server has: the nearest is drawn, and can be picked. */
function Missing({ low, zoom, chosen, nearest, onShow }: { low: boolean; zoom: number; chosen: string; nearest: string; onShow: () => void }) {
  return (
    <div className="volSlot bar row" style={{ height: (low ? SLOT_LOW : SLOT) * zoom, padding: '0 8px 0 16px', gap: 8 }} data-testid="vol-missing">
      <span className="volName grow">{`No volatility for ${chosen}`}</span>
      <button type="button" className="volShow" onClick={onShow}>{`Show ${nearest}`}</button>
    </div>
  )
}

function VolCanvas(p: {
  symbol: string
  view: VolViewId
  slices: Slice[]
  slice: Slice
  chosen: string
  strike?: number
  cell?: number
  width: number
  zoom: number
  metrics?: MarketMetrics
  today: string
  low: boolean
  said: { name: string; figures: string }
  missing?: { chosen: string; nearest: string }
  old: boolean
}): ReactNode {
  const { view, slices, slice, width: w, zoom } = p
  const colours = usePalette()
  // amber is what is picked and live: neither an old surface nor a stand-in has any
  const grey = p.old || !!p.missing
  const pal = useMemo(() => (grey ? { ...colours, accent: colours.stale, text: colours.muted } : colours), [colours, grey])
  const dark = useDark()
  const still = useStore(noCanvas)
  const host = useRef<HTMLDivElement | null>(null)
  const h = useSize(host).h / zoom

  // a scale is kept while it still fits, so live updates do not rescale the axis
  const scales = useRef<Record<string, Scale | undefined>>({})
  const date = (s: Slice) => volDate(s.date, p.today)
  const model = useMemo(() => {
    const id = `${p.symbol}|${view}|${view === 'smile' ? slice.key : ''}`
    const prev = scales.current[id]
    const keep = <T extends { scale: Scale } | undefined>(m: T) => {
      if (m) scales.current = { ...scales.current, [id]: m.scale }
      return m
    }
    switch (view) {
      case 'smile':
        return { view, m: keep(smileModel(slices, slice, date, prev)) } as const
      case 'term':
        return { view, m: keep(termModel(slices, { hv30: p.metrics?.hv30, earnings: p.metrics?.earnings, now: Date.now() }, prev)) } as const
      case 'skew':
        return { view, m: keep(skewModel(slices, prev)) } as const
      case 'heatmap':
        return { view, m: heatModel(slices, ivAtCallDelta, date, w) } as const
      case 'surface':
        return { view, m: keep(surfaceModel(slices, date, prev)) } as const
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, slices, slice, w, p.metrics])
  const point = slice.pts.find((x) => x.strike === p.strike)

  const { chosen, cell } = p
  const state = useRef({ model, h, w, slices, slice, point, chosen, cell })
  state.current = { model, h, w, slices, slice, point, chosen, cell }
  const places = useRef<NamePlaces>(new Map())
  const redraw = useValue(0)
  useEffect(() => {
    redraw.set(redraw.get() + 1)
  })

  const touch = (x: number, y: number) => {
    const s = state.current
    const plot = plotOf(s.w, s.h)
    let next: OptionSelection | undefined
    if (s.model.view === 'smile' && s.model.m) {
      const k = smileStrikeAt(s.model.m, plot, x)
      const near = resolveSelection([s.slice], { expiry: s.slice.key, strike: k })?.point
      if (near && (near.strike !== s.point?.strike || s.slice.key !== s.chosen)) next = { expiry: s.slice.key, strike: near.strike, delta: undefined }
    } else if ((s.model.view === 'term' || s.model.view === 'skew') && s.model.m) {
      const X = timeX(s.model.m, plot)
      const near = s.model.m.days.reduce((a, b) => (Math.abs(X(b.days) - x) < Math.abs(X(a.days) - x) ? b : a))
      if (near.key !== s.chosen) next = { expiry: near.key, delta: undefined }
    } else if (s.model.view === 'heatmap' && s.model.m) {
      const hit = heatGeometry(s.model.m, s.w, s.h).hit(x, y)
      if (hit) {
        const key = s.model.m.rows[hit.r].key
        const to = s.slices.find((q) => q.key === key)
        const sel = to && cellSelection(to, hit.c >= 0 && x >= HEAT.left ? s.model.m.cols[hit.c].delta : undefined)
        if (sel && (key !== s.chosen || (sel.delta !== undefined && (sel.delta !== s.cell || sel.strike !== s.point?.strike)))) next = sel
      }
    }
    if (!next) return
    haptic.select()
    select(p.symbol, next)
  }
  const touchRef = useRef(touch)
  touchRef.current = touch
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
  const gestures = useGesture(
    useMemo(
      () =>
        Gestures.race(
          Gestures.pan({ minDist: 4, onChange: (e) => touchRef.current(e.x / zoomRef.current, e.y / zoomRef.current) }),
          Gestures.tap({ onEnd: (e, ok) => ok && touchRef.current(e.x / zoomRef.current, e.y / zoomRef.current) })
        ),
      []
    )
  )
  const signals = useMemo(() => [redraw], [redraw])
  const draw = (c: SkContext) => {
    const s = state.current
    const m = s.model
    c.save()
    c.scale(zoom, zoom)
    if (m.view === 'smile' && m.m) paintSmile(c, m.m, s.point, s.w, s.h, pal, places.current)
    else if ((m.view === 'term' || m.view === 'skew') && m.m) paintTime(c, m.m, s.slice.key, s.w, s.h, pal, places.current)
    else if (m.view === 'heatmap' && m.m) paintHeat(c, m.m, s.slice.key, s.cell ?? s.point?.delta, s.w, s.h, pal, dark)
    c.restore()
  }
  // where the picked one stands, for its figures to stand over it
  const plot = plotOf(w, h)
  const day = (model.view === 'term' || model.view === 'skew') && model.m ? model.m.days.find((d) => d.key === slice.key)?.days : undefined
  const x = model.view === 'smile' && model.m && point ? smileX(model.m, plot)(point.strike) : (model.view === 'term' || model.view === 'skew') && model.m && day !== undefined ? timeX(model.m, plot)(day) : undefined
  const show = () => {
    haptic.select()
    select(p.symbol, { expiry: slice.key, strike: undefined, delta: undefined })
  }
  return (
    <>
      {p.missing ? <Missing low={p.low} zoom={zoom} {...p.missing} onShow={show} /> : <Slot low={p.low} zoom={zoom} width={w} x={x} old={p.old} {...p.said} />}
      <div ref={host} style={{ flex: 1, minHeight: 0, position: 'relative' }} data-testid={`vol-canvas-${view}`}>
        {!model.m ? (
          <Empty>{view === 'skew' ? 'No expiration is quoted out to 25 delta yet' : 'Not enough quotes to draw this yet'}</Empty>
        ) : h > 40 && !(TEST_HOOKS && still) ? (
          model.view === 'surface' ? (
            <Surface3D model={model.m} selected={slice.key} sel={point} w={w} h={h} zoom={zoom} pal={pal} dark={dark} />
          ) : (
            <>
              <div style={{ position: 'absolute', left: 0, top: 0, width: w * zoom, height: h * zoom }}>
                <UI.Canvas key={`${view}${dark}${grey}`} width={w * zoom} height={h * zoom} signals={signals} draw={draw} />
              </div>
              <div ref={gestures} style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0 }} />
            </>
          )
        ) : null}
      </div>
    </>
  )
}

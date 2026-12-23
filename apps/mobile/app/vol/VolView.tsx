// The volatility views of the followed symbol, live from the server's surface:
// smile, term structure, 25-delta skew, heatmap and the 3D surface. They share
// the chain's expiration; touching a chart moves the selection.
import { easternDateOf, expirationKey, ivAtCallDelta, resolveSelection, skewByExpiry, termStructure, toSlices, type Scale, type Slice, type SlicePoint } from '@tasty-desk/core/options'
import type { ChainExpiration, Instrument, MarketMetrics } from '@tasty-desk/core/types'
import { Gestures, useGesture } from 'one/gestures'
import * as UI from 'one/ui'
import { useValue } from 'one/values'
import { useEffect, useMemo, useRef } from 'react'
import { useSize } from '../size'
import { select, selection, useSurface, type OptionSelection } from '../../lib/analytics'
import { expiryDate, moveText } from '../../lib/chain'
import { haptic } from '../../lib/haptics'
import { TEST_HOOKS } from '../../lib/hooks'
import type { VolViewId } from '../../lib/state'
import { useStore } from '../../lib/store'
import { barText, pt, useTextScale } from '../../lib/textScale'
import { noCanvas } from '../../lib/testing'
import { cellSelection, heatReadout, missingSlice } from '../../lib/vol'
import { Empty } from '../bits'
import type { SkContext } from '../grid/CanvasGrid'
import { useDark, usePalette } from '../theme'
import { pageWidth } from '../grid/ink'
import { heatGeometry, heatModel, HEAT, paintHeat, paintSmile, paintTime, plotOf, skewModel, smileModel, smileStrikeAt, termModel, timeX } from './paint'
import { Surface3D, surfaceModel } from './Surface3D'

export const VOL_VIEWS: { id: VolViewId; label: string }[] = [
  { id: 'smile', label: 'SMILE' },
  { id: 'term', label: 'TERM' },
  { id: 'skew', label: 'SKEW' },
  { id: 'heatmap', label: 'HEATMAP' },
  { id: 'surface', label: 'SURFACE' }
]

const pc = (v: number | undefined, d = 1) => (v === undefined ? '—' : `${(v * 100).toFixed(d)}%`)
const pts = (v: number | undefined) => (v === undefined ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v * 100).toFixed(1)}`)

interface VolProps {
  und: Instrument
  view: VolViewId
  exp: ChainExpiration
  metrics?: MarketMetrics
  /** width of the panel, which the heatmap's columns go by */
  width: number
}

/** The surface and what is selected on it. */
function useVolPick({ und, exp, width: points }: VolProps) {
  // laid out at the standard text size in a panel that much narrower, then enlarged as a whole
  const zoom = barText(useTextScale())
  const width = points / zoom
  const surface = useSurface(und.symbol)
  const strike = useStore(selection, (s) => s[und.symbol]?.strike)
  const delta = useStore(selection, (s) => s[und.symbol]?.delta)
  const slices = useMemo(() => (surface ? toSlices(surface) : []), [surface])
  const today = easternDateOf(Date.now())
  const picked = resolveSelection(slices, { expiry: expirationKey(exp), strike })
  const missing = picked ? missingSlice(exp, picked.slice, today) : undefined
  const cell = picked ? heatReadout(picked.slice, picked.point, missing ? undefined : delta, width) : undefined
  return { zoom, width, surface, slices, today, picked, missing, cell }
}

/** The figures of the selected point alone, in the tools of a low panel; the button before them has the date. `room` in points. */
export function VolFacts({ room, ...p }: VolProps & { room: number }) {
  const { zoom, surface, slices, picked, cell } = useVolPick(p)
  if (!picked || !cell || picked.slice.state === 'empty') return null
  return (
    <div className="row bar" style={{ gap: 10, whiteSpace: 'nowrap', fontSize: pt(12) }} data-testid="vol-readout">
      <Facts facts={fitting(readout(p.view, slices, picked.slice, picked.point, cell, p.metrics), room / zoom - (surface?.state === 'live' ? 0 : 60), 0)} />
      {surface?.state === 'live' ? null : <span className="statK accent">{surface?.state === 'stale' ? 'STALE' : 'LOADING'}</span>}
    </div>
  )
}

const Facts = ({ facts }: { facts: Fact[] }) =>
  facts.map((f) => (
    <span key={f.k} className="row" style={{ gap: 4 }}>
      <span className="statK">{f.k}</span>
      <span className="strong">{f.v}</span>
    </span>
  ))

/** `low`: a low panel, where the drawing has all the room. `line`: the figures have a line here; else they stand in the tools (VolFacts). */
export function VolView({ low, line, ...p }: VolProps & { low: boolean; line: boolean }) {
  const { und, view, exp, metrics } = p
  const { zoom, width, surface, slices, today, picked, missing, cell } = useVolPick(p)
  const expKey = expirationKey(exp)
  const status =
    surface === null
      ? 'This server does not send volatility surfaces. Update it to see them.'
      : surface?.state === 'error'
        ? `No surface for ${und.symbol}: ${surface.error ?? 'unknown error'}`
        : !picked || picked.slice.state === 'empty'
          ? `Building the ${und.symbol} surface…`
          : null
  if (status || !picked || !surface || !cell)
    return (
      <div className="col grow" data-testid="vol-view">
        <Empty>{status}</Empty>
      </div>
    )
  const { slice, point } = picked
  return (
    <div className="col grow" data-testid="vol-view">
      {!line ? null : (
        <div className="row volRead" data-testid="vol-readout">
          <span className="strong accent">{expiryDate(slice.date, today)}</span>
          <span className="muted">{slice.dte}d</span>
          <Facts facts={fitting(readout(view, slices, slice, point, cell, metrics), width - 120)} />
          <span className="grow" />
          <span className={surface.state === 'live' ? 'statK' : 'statK accent'} data-testid="vol-state">
            {surface.state === 'live' ? 'LIVE' : surface.state === 'stale' ? 'STALE' : 'LOADING'}
          </span>
        </div>
      )}
      {missing ? (
        <div className="row volNote" data-testid="vol-missing">
          {missing}
        </div>
      ) : null}
      <VolCanvas symbol={und.symbol} view={view} slices={slices} slice={slice} chosen={expKey} strike={point?.strike} cell={cell.cell ? cell.delta : undefined} width={width} zoom={zoom} metrics={metrics} today={today} low={low} />
    </div>
  )
}

interface Fact {
  k: string
  v: string
  /** left out first when the line is too narrow (a side pane, an ordinary iPhone) */
  extra?: boolean
}

/** The facts that fit in `room` points, `least` at any rate: extras go first, then from the end. */
function fitting(facts: Fact[], room: number, least = 1): Fact[] {
  const wide = (f: Fact) => 10 + (f.k ? pageWidth(f.k.toUpperCase(), 9, 600) + 4 : 0) + pageWidth(f.v, 12, 700)
  const out = [...facts]
  while (out.length > least && out.reduce((n, f) => n + wide(f), 0) > room) {
    const extra = out.findIndex((f) => f.extra)
    out.splice(extra < 0 ? out.length - 1 : extra, 1)
  }
  return out
}

function readout(view: VolViewId, slices: readonly Slice[], s: Slice, p: SlicePoint | undefined, cell: ReturnType<typeof heatReadout>, metrics?: MarketMetrics): Fact[] {
  if (view === 'term') {
    const t = termStructure(slices).find((x) => x.key === s.key)
    return [
      { k: 'ATM IV', v: pc(t?.iv) },
      { k: 'Forward', v: pc(t?.forward) },
      ...(metrics?.hv30 !== undefined ? [{ k: 'HV 30', v: pc(metrics.hv30), extra: true }] : []),
      ...(s.expectedMove ? [{ k: 'Move', v: moveText(s.expectedMove) }] : [])
    ]
  }
  if (view === 'skew') {
    const k = skewByExpiry(slices).find((x) => x.key === s.key)
    return [
      { k: 'Skew', v: pts(k?.skew) },
      { k: 'Fly', v: pts(k?.fly), extra: true },
      { k: '25Δ put', v: pc(k?.put) },
      { k: '25Δ call', v: pc(k?.call) }
    ]
  }
  const name = (d: number | undefined) => (d === undefined ? '—' : d >= 0.5 ? `${Math.round((1 - d) * 100)}Δ put` : `${Math.round(d * 100)}Δ call`)
  // a cell lies between listed strikes: its own delta and IV, and the strike a touch selects now
  if (view === 'heatmap' && cell.cell)
    return [
      { k: '', v: name(cell.delta) },
      { k: 'IV', v: pc(cell.iv) },
      { k: 'Near strike', v: cell.strike === undefined ? '—' : String(cell.strike) }
    ]
  return [
    { k: 'Strike', v: p ? String(p.strike) : '—' },
    { k: 'IV', v: pc(p?.iv) },
    { k: '', v: name(p?.delta) },
    ...(view === 'smile' && p?.bid !== undefined && p.ask !== undefined ? [{ k: 'Bid–ask', v: `${(p.bid * 100).toFixed(1)}–${(p.ask * 100).toFixed(1)}` }] : [])
  ]
}

function VolCanvas(p: { symbol: string; view: VolViewId; slices: Slice[]; slice: Slice; chosen: string; strike?: number; cell?: number; width: number; zoom: number; metrics?: MarketMetrics; today: string; low: boolean }) {
  const { view, slices, slice, width: w, zoom } = p
  const pal = usePalette()
  const dark = useDark()
  const still = useStore(noCanvas)
  const host = useRef<HTMLDivElement | null>(null)
  const h = useSize(host).h / zoom

  // a scale is kept while it still fits, so live updates do not rescale the axis
  const scales = useRef<Record<string, Scale | undefined>>({})
  const date = (s: Slice) => expiryDate(s.date, p.today)
  const model = useMemo(() => {
    const id = `${p.symbol}|${view}|${view === 'smile' ? slice.key : ''}`
    const prev = scales.current[id]
    const keep = <T extends { scale: Scale } | undefined>(m: T) => {
      if (m) scales.current = { ...scales.current, [id]: m.scale }
      return m
    }
    switch (view) {
      case 'smile':
        return { view, m: keep(smileModel(slices, slice, prev)) } as const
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
    if (m.view === 'smile' && m.m) paintSmile(c, m.m, s.point, s.w, s.h, pal)
    else if ((m.view === 'term' || m.view === 'skew') && m.m) paintTime(c, m.m, s.slice.key, s.w, s.h, pal)
    else if (m.view === 'heatmap' && m.m) paintHeat(c, m.m, s.slice.key, s.cell ?? s.point?.delta, s.w, s.h, pal, dark)
    c.restore()
  }
  return (
    <>
      <div ref={host} style={{ flex: 1, minHeight: 0, position: 'relative' }} data-testid={`vol-canvas-${view}`}>
        {!model.m ? (
          <Empty>{view === 'skew' ? 'No expiration is quoted out to 25 delta yet.' : 'Not enough quotes to draw this yet.'}</Empty>
        ) : h > 40 && !(TEST_HOOKS && still) ? (
          model.view === 'surface' ? (
            <>
              <Surface3D model={model.m} selected={slice.key} sel={point} w={w} h={h} zoom={zoom} pal={pal} dark={dark} />
              <span className="volHint">Drag to turn, double-tap to reset</span>
            </>
          ) : (
            <>
              <div style={{ position: 'absolute', left: 0, top: 0, width: w * zoom, height: h * zoom }}>
                <UI.Canvas key={`${view}${dark}`} width={w * zoom} height={h * zoom} signals={signals} draw={draw} />
              </div>
              <div ref={gestures} style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0 }} />
            </>
          )
        ) : null}
      </div>
      {KEYS[view].length && !p.low ? <div className="row volKey">{KEYS[view].map((k) => <span key={k}>{k}</span>)}</div> : null}
    </>
  )
}

/** What the marks stand for, under each chart. */
const KEYS: Record<VolViewId, string[]> = {
  smile: ['● mid', '┃ bid to ask', '— fitted curve', 'grey: nearby dates'],
  term: ['● at-the-money IV', '┄ forward IV between expirations'],
  skew: ['● 25Δ put IV − 25Δ call IV', '┄ butterfly', 'in vol points'],
  heatmap: ['IV % by delta', 'P puts, C calls', 'touch to select'],
  surface: []
}

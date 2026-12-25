import { useEffect, useMemo, useRef, useState } from 'react'
import type { SurfaceAxis } from '@shared/options'
import { underlyingSymbol } from '@shared/symbols'
import type { VolSurface as Surface } from '@shared/types'
import { copyItem, showItems } from '../actions'
import { Empty, LinkPicker, Seg, SymbolInput, Toolbar } from '../components/common'
import { openMenu } from '../components/ContextMenu'
import { useMetrics, watchSurface } from '../store/analytics'
import { setLinked, useLinked, useLock } from '../store/app'
import type { BaseParams, PanelProps } from './types'
import type { Pose } from './volsurface/camera'
import { HeatmapView } from './volsurface/heatmap'
import { SurfaceModel, type ViewId } from './volsurface/model'
import { ExpiryStrip, Footer, Readout } from './volsurface/Readout'
import { SmileView } from './volsurface/smile'
import { Stage, type View } from './volsurface/stage'
import { Surface3D } from './volsurface/surface3d'
import { SkewView, TermView } from './volsurface/term'
import './volsurface/volsurface.css'

export interface SurfaceParams extends BaseParams {
  symbol?: string
  view?: ViewId
  /** horizontal axis, remembered per view */
  axes?: Partial<Record<ViewId, SurfaceAxis>>
  /** selected expiration (`date|root`) and strike; no strike: at the money */
  expiry?: string
  strike?: number
  compare?: string[]
  pose?: Pose
}

const VIEWS: { v: ViewId; label: string }[] = [
  { v: 'surface', label: 'Surface' },
  { v: 'smile', label: 'Smile' },
  { v: 'term', label: 'Term' },
  { v: 'skew', label: 'Skew' },
  { v: 'heatmap', label: 'Heatmap' }
]
const AXES: { v: SurfaceAxis; label: string }[] = [
  { v: 'delta', label: 'Delta' },
  { v: 'moneyness', label: '% Spot' },
  { v: 'strike', label: 'Strike' }
]
/** Views with a strike axis, and the one each starts with. */
const DEFAULT_AXIS: Partial<Record<ViewId, SurfaceAxis>> = { surface: 'delta', smile: 'strike', heatmap: 'delta' }

/** A canvas driven by a Stage for as long as it is mounted. */
function StageCanvas({ model, make, paused, className, label, onStage }: { model: SurfaceModel; make: (redraw: () => void) => View & { destroy?(): void }; paused: boolean; className?: string; label: string; onStage?: (s: Stage | null) => void }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const stage = useRef<Stage | null>(null)
  useEffect(() => {
    const view = make(() => stage.current?.invalidate())
    const s = (stage.current = new Stage(ref.current!, model, view))
    onStage?.(s)
    return () => {
      onStage?.(null)
      stage.current = null
      s.destroy()
      view.destroy?.()
    }
  }, [model, make, onStage])
  useEffect(() => stage.current?.setPaused(paused), [paused, make])
  return <canvas ref={ref} className={`vs-canvas ${className ?? ''}`} tabIndex={0} role="img" aria-label={label} />
}

/** Live implied volatility of an underlying: 3D surface, smile, term structure, skew and heatmap. */
export function VolSurface({ params, update, setTitle }: PanelProps<SurfaceParams>) {
  const linked = useLinked(params.link)
  // A linked option shows its underlying; with nothing linked, the panel keeps its own symbol.
  const symbol = linked ? underlyingSymbol(linked.symbol) : params.symbol
  const locked = !!useLock()?.locked
  const [state, setState] = useState<{ symbol: string; status: 'loading' | 'ready' | 'error'; error?: string }>()
  const [stage, setStage] = useState<Stage | null>(null)
  const view = params.view ?? 'surface'
  const axis = params.axes?.[view] ?? DEFAULT_AXIS[view]

  const latest = useRef({ params, update })
  latest.current = { params, update }

  const model = useMemo(() => {
    const m = new SurfaceModel()
    const p = latest.current.params
    m.sel = { expiry: p.expiry, strike: p.strike }
    m.compare = p.compare ?? []
    m.onSelect = (sel, compare) => latest.current.update({ expiry: sel.expiry, strike: sel.strike, compare: [...compare] })
    return m
  }, [])

  useEffect(() => setTitle(symbol ? `Vol Surface · ${symbol}` : 'Vol Surface'), [symbol, setTitle])

  useEffect(() => {
    if (!symbol) return
    const { params: p, update: up } = latest.current
    if (p.symbol !== symbol) up({ symbol })
    if (model.symbol !== undefined && model.symbol !== symbol) {
      // another underlying: stay near the same expiration, back at the money
      const sel = { expiry: model.sel.expiry }
      model.setSelection(sel, [])
      up({ ...sel, strike: undefined, compare: [] })
    }
    model.symbol = symbol
    model.clear()
    let status = 'loading'
    setState({ symbol, status: 'loading' })
    const off = watchSurface(symbol, (s: Surface) => {
      const next = s.state === 'error' && !s.expiries.length ? 'error' : s.expiries.length ? 'ready' : 'loading'
      if (next === 'ready') model.setData(s)
      if (next !== status || next === 'error') setState({ symbol, status: next, error: s.error })
      status = next
    })
    return off
  }, [symbol, model])

  const earnings = useMetrics(symbol)?.earnings
  useEffect(() => model.setEarnings(earnings), [model, earnings, state?.status, symbol])
  useEffect(() => void (axis && model.setAxis(axis)), [model, axis])

  const make = useMemo(
    () => (redraw: () => void) => {
      if (view === 'smile') return new SmileView(model)
      if (view === 'term') return new TermView(model)
      if (view === 'skew') return new SkewView(model)
      if (view === 'heatmap') return new HeatmapView(model)
      let t = 0
      const v = new Surface3D(model, redraw, (pose) => {
        clearTimeout(t)
        t = window.setTimeout(() => latest.current.update({ pose }), 400)
      })
      if (latest.current.params.pose) v.pose = latest.current.params.pose
      return v
    },
    [view, model]
  )
  const railSmile = useMemo(() => () => new SmileView(model, true), [model])
  const railTerm = useMemo(() => () => new TermView(model, true), [model])

  const body = useRef<HTMLDivElement>(null)
  const [wide, setWide] = useState(false)
  useEffect(() => {
    const el = body.current
    if (!el) return
    const ro = new ResizeObserver(() => setWide(el.clientWidth >= 860 && el.clientHeight >= 340))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const ready = state?.status === 'ready' && state.symbol === symbol
  const name = VIEWS.find((v) => v.v === view)!.label
  return (
    <div className="panel" data-view={view}>
      <Toolbar>
        <LinkPicker value={params.link} onChange={(link) => update({ link })} />
        <SymbolInput
          initial={symbol ?? ''}
          onResolve={(inst) => {
            if (params.link === 'none') update({ symbol: underlyingSymbol(inst.symbol) })
            else setLinked(params.link, inst)
          }}
        />
        <Seg value={view} options={VIEWS} onChange={(v) => update({ view: v })} />
        <span className="spacer" />
        {axis && <Seg value={axis} options={AXES} onChange={(a) => update({ axes: { ...params.axes, [view]: a } })} />}
        {(view === 'surface' || view === 'heatmap') && (
          <button onClick={() => stage?.reset()} title="Reset the view (double-click, or 0)">
            Reset
          </button>
        )}
      </Toolbar>
      {ready && view === 'smile' && <ExpiryStrip model={model} />}
      {ready && <Readout model={model} />}
      <div className="vs-body" ref={body} onContextMenu={(e) => symbol && openMenu(e, () => ({ title: symbol, items: [...showItems(params.link, symbol), copyItem(symbol)] }))}>
        <div className="vs-main">
          <StageCanvas key={view} model={model} make={make} paused={locked} onStage={setStage} className={view === 'surface' ? 'orbit' : ''} label={`${name} of ${symbol ?? 'no symbol'} implied volatility`} />
          {!ready && (
            <div className="vs-note">
              <Empty>{!symbol ? 'Pick an underlying (AAPL, SPY, /ES…)' : state?.status === 'error' ? (state.error ?? `No volatility surface for ${symbol}`) : `Sampling ${symbol} volatility…`}</Empty>
            </div>
          )}
        </div>
        {ready && wide && view === 'surface' && (
          <div className="vs-rail">
            <div>
              <StageCanvas model={model} make={railSmile} paused={locked} label="Smile of the selected expiration" />
            </div>
            <div>
              <StageCanvas model={model} make={railTerm} paused={locked} label="Term structure" />
            </div>
          </div>
        )}
      </div>
      {ready && <Footer model={model} view={view} />}
    </div>
  )
}

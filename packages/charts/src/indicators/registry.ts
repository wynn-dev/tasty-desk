import type { BarColumns } from '../core/series.ts'
import type { ChartTheme } from '../render/theme.ts'
import { ADX, ATR, BB, CCI, DONCHIAN, EMA, ICHIMOKU, KELTNER, MACD, OBV, PSAR, RSI, SMA, STOCH, SUPERTREND, VOLUME_PROFILE, VWAP, WMA } from './builtins.ts'
import type { IndicatorDef, OutputSpec, Params } from './types.ts'

const registry = new Map<string, IndicatorDef<any>>()

/** Add an indicator type (replaces one with the same `type`). */
export function registerIndicator<P extends Params>(def: IndicatorDef<P>): void {
  registry.set(def.type, def)
}

export function getIndicator(type: string): IndicatorDef | undefined {
  return registry.get(type)
}

export function listIndicators(): IndicatorDef[] {
  return [...registry.values()]
}

for (const d of [SMA, EMA, WMA, VWAP, BB, KELTNER, DONCHIAN, RSI, MACD, STOCH, ATR, ADX, OBV, CCI, ICHIMOKU, SUPERTREND, PSAR, VOLUME_PROFILE]) registerIndicator(d as IndicatorDef<any>)

export interface OutputStyleOverride {
  color?: string
  width?: number
  visible?: boolean
}

/** Serializable description of an indicator on a chart. */
export interface IndicatorConfig {
  id: string
  type: string
  params?: Params
  /** Per-output style overrides keyed by output key. */
  style?: Record<string, OutputStyleOverride>
  hidden?: boolean
}

/**
 * A live indicator: owns its output/state buffers and recomputes incrementally from the
 * earliest changed bar.
 */
export class IndicatorInstance {
  readonly def: IndicatorDef
  params: Params
  style: Record<string, OutputStyleOverride>
  hidden: boolean
  out: Float64Array[] = []
  state: Float64Array[] = []
  outputs: OutputSpec[] = []
  /** Bars [0, valid) are computed. */
  valid = 0
  /** Pane index assigned by the chart. */
  pane = 0

  readonly id: string

  constructor(
    id: string,
    def: IndicatorDef,
    params: Params | undefined,
    style: Record<string, OutputStyleOverride> | undefined,
    hidden: boolean | undefined,
    theme: ChartTheme
  ) {
    this.id = id
    this.def = def
    this.params = { ...def.defaults, ...params }
    this.style = { ...style }
    this.hidden = !!hidden
    this.refreshOutputs(theme)
  }

  refreshOutputs(theme: ChartTheme): void {
    this.outputs = this.def.outputs(this.params, theme).map((o) => {
      const s = this.style[o.key]
      return s ? { ...o, color: s.color ?? o.color, width: s.width ?? o.width } : o
    })
    this.out = []
    this.state = []
    this.valid = 0
  }

  setParams(params: Params, theme: ChartTheme): void {
    this.params = { ...this.def.defaults, ...params }
    this.refreshOutputs(theme)
  }

  get label(): string {
    return this.def.label(this.params)
  }

  /** Bring outputs up to date with `bars`; `dirtyFrom` is the earliest changed bar. */
  update(bars: BarColumns, flags: Uint8Array, dirtyFrom: number): void {
    const n = bars.length
    const cap = bars.time.length
    const nOut = this.outputs.length
    const nState = this.def.states ?? 0
    let from = Math.min(this.valid, dirtyFrom)
    if (this.out.length !== nOut || this.state.length !== nState || (this.out[0] ?? this.state[0])?.length !== cap) {
      const grow = (old: Float64Array | undefined) => {
        const a = new Float64Array(cap).fill(NaN)
        if (old) a.set(old.subarray(0, Math.min(old.length, cap)))
        return a
      }
      const fresh = this.out.length !== nOut || this.state.length !== nState
      this.out = Array.from({ length: nOut }, (_, k) => grow(fresh ? undefined : this.out[k]))
      this.state = Array.from({ length: nState }, (_, k) => grow(fresh ? undefined : this.state[k]))
      if (fresh) from = 0
    }
    if (from >= n) return
    this.def.compute({ bars, flags, from, params: this.params, out: this.out, state: this.state })
    this.valid = n
  }

  config(): IndicatorConfig {
    const c: IndicatorConfig = { id: this.id, type: this.def.type, params: { ...this.params } }
    if (Object.keys(this.style).length) c.style = { ...this.style }
    if (this.hidden) c.hidden = true
    return c
  }
}

/** Run an indicator over complete data (tests, server-side quant). */
export function computeIndicator(type: string, bars: BarColumns, params?: Params, flags?: Uint8Array, theme?: ChartTheme): Float64Array[] {
  const def = getIndicator(type)
  if (!def) throw new Error(`Unknown indicator ${type}`)
  const inst = new IndicatorInstance(type, def, params, undefined, false, theme ?? ({ palette: [] } as unknown as ChartTheme))
  inst.update(bars, flags ?? new Uint8Array(bars.time.length), 0)
  return inst.out.map((a) => a.subarray(0, bars.length))
}

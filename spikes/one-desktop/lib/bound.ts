/**
 * Experimental (TD_BOUND=1): quote cells as one/values text bindings instead of React
 * state. One's reconciler accepts a Value as a text child ("BoundText": the host text
 * node follows the value with no React render). This is undocumented in One 3.18; it
 * is what runtime.md describes and react-runtime/reconciler.ts implements.
 *
 * On each coalesced flush the store calls `update(sym)`, which formats the changed
 * fields into their Values and flashes the registered cells. Rows render once.
 */
import { Values, type Value } from 'one/values'
import { px } from './format'
import { getQuote, subscribeSymbol, type Quote } from './market'

export type Field = 'last' | 'chg' | 'pct' | 'bid' | 'ask' | 'vol' | 'delta' | 'iv' | 'oi'
const FLASH: Partial<Record<Field, true>> = { last: true, bid: true, ask: true }

interface Entry {
  values: Partial<Record<Field, Value<string>>>
  prev: Partial<Record<Field, number>>
  cells: Partial<Record<Field, Map<{ className: string }, string>>>
}
const entries = new Map<string, Entry>()

function num(q: Quote, f: Field): number | undefined {
  switch (f) {
    case 'last':
      return q.last
    case 'bid':
      return q.bid
    case 'ask':
      return q.ask
    case 'chg':
      return q.last - q.prevClose
    case 'pct':
      return ((q.last - q.prevClose) / q.prevClose) * 100
    case 'vol':
      return q.volume
    case 'delta':
      return q.delta
    case 'iv':
      return q.iv
    case 'oi':
      return q.oi
  }
}
function text(f: Field, v: number | undefined): string {
  if (v === undefined) return ''
  switch (f) {
    case 'chg':
      return (v > 0 ? '+' : '') + v.toFixed(2)
    case 'pct':
      return (v > 0 ? '+' : '') + v.toFixed(2) + '%'
    case 'vol':
      return v >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : v >= 1e3 ? (v / 1e3).toFixed(1) + 'K' : String(v)
    case 'iv':
      return (v * 100).toFixed(1)
    case 'oi':
      return String(v)
    default:
      return px(v)
  }
}

const flashing = new Map<{ className: string }, { until: number; base: string }>()
let sweep: ReturnType<typeof setTimeout> | null = null
function sweepFlashes() {
  sweep = null
  const now = performance.now()
  for (const [el, f] of flashing)
    if (f.until <= now) {
      el.className = f.base
      flashing.delete(el)
    }
  if (flashing.size) sweep = setTimeout(sweepFlashes, 350)
}

function update(sym: string) {
  const e = entries.get(sym)
  const q = getQuote(sym)
  if (!e || !q) return
  const now = performance.now()
  Values.batch(() => {
    for (const f of Object.keys(e.values) as Field[]) {
      const v = num(q, f)
      const p = e.prev[f]
      if (v === p) continue
      e.prev[f] = v
      e.values[f]!.set(text(f, v))
      const cells = FLASH[f] && p !== undefined && v !== undefined ? e.cells[f] : undefined
      if (cells)
        for (const [el, base] of cells) {
          el.className = `${base} ${v! > p! ? 'flash-up' : 'flash-down'}`
          flashing.set(el, { until: now + 350, base })
        }
    }
  })
  if (flashing.size && sweep === null) sweep = setTimeout(sweepFlashes, 350)
}

/** The text Value for one field of one symbol (created on first use). */
export function bound(sym: string, f: Field): Value<string> {
  let e = entries.get(sym)
  if (!e) {
    e = { values: {}, prev: {}, cells: {} }
    entries.set(sym, e)
    subscribeSymbol(sym, () => update(sym))
  }
  let v = e.values[f]
  if (!v) {
    const n = getQuote(sym) ? num(getQuote(sym)!, f) : undefined
    e.prev[f] = n
    v = e.values[f] = Values.value(text(f, n))
  }
  return v
}

/** ref callback for a cell that flashes when its field moves. */
export function flashRef(sym: string, f: Field, base: string) {
  let current: { className: string } | null = null
  return (el: { className: string } | null) => {
    const e = entries.get(sym)
    if (!e) return
    const cells = e.cells[f] ?? (e.cells[f] = new Map())
    if (current) cells.delete(current)
    current = el
    if (el) cells.set(el, base)
  }
}

/** Render a Value as a text child (BoundText). Typed as string for JSX. */
export const T = (v: Value<string>) => v as unknown as string

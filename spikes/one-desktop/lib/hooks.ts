import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { getQuote, release, retain, subscribeSymbol, type Quote } from './market'

const noop = () => () => {}

/** Live quote for one symbol (the panel that owns the rows holds the subscription). */
export function useQuote(sym: string | undefined): Quote | undefined {
  const sub = useCallback((cb: () => void) => (sym ? subscribeSymbol(sym, cb) : noop()), [sym])
  return useSyncExternalStore(sub, () => (sym ? getQuote(sym) : undefined))
}

/** Hold feed subscriptions for a set of symbols (e.g. the visible rows of a list). */
export function useSubscriptions(symbols: readonly string[]) {
  const key = symbols.join('|')
  useEffect(() => {
    const list = key ? key.split('|') : []
    retain(list)
    return () => release(list)
  }, [key])
}

/**
 * Flash a cell green/red when `value` moves. Imperative className, the same trick the
 * Electron app uses (components/common.tsx), so a flash costs no extra React render.
 */
const FLASH_MS = 350
const active = new Map<{ className: string }, { until: number; base: string }>()
let sweep: ReturnType<typeof setTimeout> | null = null
function sweepFlashes() {
  sweep = null
  const now = performance.now()
  for (const [el, f] of active) {
    if (f.until <= now) {
      el.className = f.base
      active.delete(el)
    }
  }
  if (active.size) sweep = setTimeout(sweepFlashes, FLASH_MS)
}

export function useFlash<T extends { className: string }>(value: number | undefined, base: string) {
  const ref = useRef<T | null>(null)
  const prev = useRef<number | undefined>(undefined)
  useEffect(() => {
    const p = prev.current
    prev.current = value
    const el = ref.current
    if (!el || p === undefined || value === undefined || value === p) return
    el.className = `${base} ${value > p ? 'flash-up' : 'flash-down'}`
    active.set(el, { until: performance.now() + FLASH_MS, base })
    if (sweep === null) sweep = setTimeout(sweepFlashes, FLASH_MS)
  }, [value, base])
  return ref
}

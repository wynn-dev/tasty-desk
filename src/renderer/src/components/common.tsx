import { memo, useEffect, useRef, useState, type ReactNode } from 'react'
import { LINK_COLORS, type Instrument, type LinkColor } from '@shared/types'
import { tasty } from '../api'
import { fmtPrice } from '../format'
import { onQuoteFlush } from '../store/quotes'

type FlashEntry = { dir: 1 | -1; expires: number }
const activeFlashes = new Map<HTMLElement, FlashEntry>()
let flashTimer: number | null = null
const FLASH_MS = 260

function scheduleIdleSweep() {
  if (flashTimer !== null) {
    clearTimeout(flashTimer)
    flashTimer = null
  }
  if (activeFlashes.size === 0) return
  let soonest = Infinity
  for (const entry of activeFlashes.values()) if (entry.expires < soonest) soonest = entry.expires
  // Keep fallback slightly past the quote flush interval so active ticks sweep flashes without extra frames.
  const delay = Math.max(120, soonest - performance.now())
  flashTimer = window.setTimeout(sweepFlashes, delay)
}

function sweepFlashes() {
  if (flashTimer !== null) {
    clearTimeout(flashTimer)
    flashTimer = null
  }
  if (activeFlashes.size === 0) return
  const now = performance.now()
  for (const [el, entry] of activeFlashes) {
    if (now >= entry.expires || !el.isConnected) {
      el.classList.remove(entry.dir === 1 ? 'flash-up' : 'flash-down')
      activeFlashes.delete(el)
    }
  }
  if (activeFlashes.size > 0) scheduleIdleSweep()
}

// Piggyback flash expiration onto quote flushes so Blink doesn't wake up on an unaligned timer.
onQuoteFlush(sweepFlashes)

/**
 * Discrete timed tick highlight without forced reflow or per-frame CSS
 * keyframe repainting. Repeated ticks in the same direction only extend expiry.
 */
export function flashCell(el: HTMLElement, dir: 1 | -1) {
  const expires = performance.now() + FLASH_MS
  const prev = activeFlashes.get(el)
  if (prev) {
    prev.expires = expires
    if (prev.dir === dir) return
    el.classList.remove(prev.dir === 1 ? 'flash-up' : 'flash-down')
    prev.dir = dir
  } else {
    activeFlashes.set(el, { dir, expires })
    if (flashTimer === null) flashTimer = window.setTimeout(sweepFlashes, FLASH_MS)
  }
  el.classList.add(dir === 1 ? 'flash-up' : 'flash-down')
}

/**
 * Price cell that flashes green/red when the value moves. The flash is a
 * direct classList toggle managed by a shared timer so it avoids React renders,
 * forced reflows, and continuous CSS animation repaints.
 */
export const PriceCell = memo(function PriceCell({
  value,
  decimals = 2,
  className = '',
  onClick,
  title
}: {
  value: number | undefined
  decimals?: number
  className?: string
  onClick?: (e: React.MouseEvent) => void
  title?: string
}) {
  const ref = useRef<HTMLTableCellElement>(null)
  const prev = useRef(value)
  useEffect(() => {
    const el = ref.current
    const p = prev.current
    prev.current = value
    if (!el || p === undefined || value === undefined || p === value) return
    flashCell(el, value > p ? 1 : -1)
  }, [value])
  return (
    <td ref={ref} className={`num ${className}${onClick ? ' clickable' : ''}`} onClick={onClick} title={title}>
      {fmtPrice(value, decimals)}
    </td>
  )
})

export function LinkPicker({ value, onChange }: { value: LinkColor; onChange: (c: LinkColor) => void }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="link-picker" title="Link color: panels with the same color follow the same symbol">
      <button className={`link-dot link-${value}`} onClick={() => setOpen((o) => !o)} aria-label={`Link group ${value}`} />
      {open && (
        <div className="link-menu" onMouseLeave={() => setOpen(false)}>
          {LINK_COLORS.map((c) => (
            <button
              key={c}
              className={`link-dot link-${c}${c === value ? ' active' : ''}`}
              onClick={() => {
                onChange(c)
                setOpen(false)
              }}
              aria-label={c}
              title={c}
            />
          ))}
        </div>
      )}
    </div>
  )
}

export function SymbolInput({
  onResolve,
  placeholder = 'Symbol',
  initial = '',
  autoFocus
}: {
  onResolve: (inst: Instrument) => void
  placeholder?: string
  initial?: string
  autoFocus?: boolean
}) {
  const [text, setText] = useState(initial)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [hits, setHits] = useState<{ symbol: string; description: string }[]>([])
  const [hi, setHi] = useState(0)
  const seq = useRef(0)

  useEffect(() => setText(initial), [initial])

  useEffect(() => {
    const q = text.trim()
    if (!q || q === initial || q.length < 1 || q.includes(' ')) return setHits([])
    const my = ++seq.current
    const t = setTimeout(() => {
      tasty
        .search(q)
        .then((r) => my === seq.current && (setHits(r.slice(0, 8)), setHi(0)))
        .catch(() => my === seq.current && setHits([]))
    }, 180)
    return () => clearTimeout(t)
  }, [text, initial])

  const submit = async (value: string) => {
    const v = value.trim()
    if (!v) return
    setBusy(true)
    setErr(null)
    setHits([])
    try {
      const inst = await tasty.resolve(v)
      setText(inst.symbol)
      onResolve(inst)
    } catch (e) {
      setErr(cleanError(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="symbol-input">
      <input
        value={text}
        placeholder={placeholder}
        autoFocus={autoFocus}
        spellCheck={false}
        className={err ? 'error' : ''}
        title={err ?? undefined}
        onChange={(e) => {
          setText(e.target.value.toUpperCase())
          setErr(null)
        }}
        onFocus={(e) => e.target.select()}
        onBlur={() => setTimeout(() => setHits([]), 150)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' && hits.length) {
            e.preventDefault()
            setHi((h) => Math.min(hits.length - 1, h + 1))
          } else if (e.key === 'ArrowUp' && hits.length) {
            e.preventDefault()
            setHi((h) => Math.max(0, h - 1))
          } else if (e.key === 'Enter') {
            void submit(hits.length && text.trim() !== hits[hi]?.symbol && hi > 0 ? hits[hi].symbol : text)
          } else if (e.key === 'Escape') setHits([])
        }}
      />
      {busy && <span className="spinner" />}
      {hits.length > 0 && (
        <div className="search-hits">
          {hits.map((h, i) => (
            <div key={h.symbol} className={`hit${i === hi ? ' hi' : ''}`} onMouseDown={() => void submit(h.symbol)}>
              <b>{h.symbol}</b> <span>{h.description}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

const ICONS: Record<string, string> = {
  plus: 'M8 3v10M3 8h10',
  minus: 'M3 8h10',
  close: 'M4 4l8 8M12 4l-8 8',
  popout: 'M9 3h4v4M13 3L7.5 8.5M11 9.5V13H3V5h3.5',
  trash: 'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5',
  chevron: 'M4 6l4 4 4-4',
  check: 'M3.5 8.5l3 3 6-7',
  stop: 'M4 4h8v8H4z'
}

/** 16-unit stroke icons; crisp at 12-14 px. */
export function Icon({ name, size = 12 }: { name: keyof typeof ICONS | string; size?: number }) {
  return (
    <svg className="ico" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="square" aria-hidden="true">
      <path d={ICONS[name] ?? ''} />
    </svg>
  )
}

export function Toolbar({ children }: { children: ReactNode }) {
  return <div className="toolbar">{children}</div>
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>
}

export function cleanError(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e)
  return m.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

export function useVirtualRange(el: HTMLElement | null, count: number, rowHeight: number, overscan = 3): [number, number] {
  const [range, setRange] = useState<[number, number]>(() => [0, Math.min(count, 40)])
  useEffect(() => {
    if (!el) return
    let raf: number | null = null
    const compute = () => {
      raf = null
      const top = el.scrollTop
      const h = el.clientHeight
      const start = Math.max(0, Math.floor(top / rowHeight) - overscan)
      const end = Math.min(count, Math.ceil((top + h) / rowHeight) + overscan)
      setRange((prev) => (prev[0] === start && prev[1] === end ? prev : [start, end]))
    }
    compute()
    const onScroll = () => {
      if (raf === null) raf = requestAnimationFrame(compute)
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    const ro = new ResizeObserver(compute)
    ro.observe(el)
    return () => {
      el.removeEventListener('scroll', onScroll)
      ro.disconnect()
      if (raf !== null) cancelAnimationFrame(raf)
    }
  }, [el, count, rowHeight, overscan])
  return [Math.min(range[0], count), Math.min(range[1], count)]
}

export function Seg<T extends string>({ value, options, onChange }: { value: T; options: { v: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="seg">
      {options.map((o) => (
        <button key={o.v} className={o.v === value ? 'on' : ''} onClick={() => onChange(o.v)}>
          {o.label}
        </button>
      ))}
    </div>
  )
}

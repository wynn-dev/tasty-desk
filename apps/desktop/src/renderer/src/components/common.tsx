import { createContext, memo, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { LINK_COLORS, type Instrument, type LinkColor } from '@shared/types'
import { tasty } from '../api'
import { nameOfSymbol } from '@shared/symbols'
import { fmtPrice } from '../format'
import { startPick } from '../store/app'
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

/** The link color of the panel a component is in. */
export const PanelLink = createContext<LinkColor>('none')
/** The id of the panel a component is in. */
export const PanelId = createContext('')

/** Group ids are stored in layouts; "blue" keeps its id but is drawn, and named, white. */
const linkName = (c: LinkColor) => (c === 'blue' ? 'white' : c)

export function LinkPicker({ value, onChange }: { value: LinkColor; onChange: (c: LinkColor) => void }) {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (!open) return
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [open])
  return (
    <div className="link-picker" title="Link color: panels with the same color follow the same symbol">
      <button className={`link-dot link-${value}`} onClick={() => setOpen((o) => !o)} aria-label={`Link group ${linkName(value)}`} />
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
              aria-label={linkName(c)}
              title={linkName(c)}
            />
          ))}
        </div>
      )}
    </div>
  )
}

type Hit = { symbol: string; description: string }

/**
 * Rows for `q`, first row highlighted. When `q` itself is a valid symbol it is
 * always the first row, so AAP + Enter can never become AAPL.
 */
async function findSymbols(q: string): Promise<Hit[]> {
  const found = await tasty.search(q).catch((): Hit[] => [])
  let exact: Hit | undefined = found.find((h) => h.symbol === q)
  if (!exact) {
    try {
      const inst = await tasty.resolve(q)
      exact = { symbol: inst.symbol, description: inst.description ?? '' }
    } catch (e) {
      // Only a definite "Unknown …" lets another symbol be first; if the lookup itself failed, show nothing.
      if (!/^Unknown /.test(cleanError(e))) return []
    }
  }
  const first = exact
  return (first ? [first, ...found.filter((h) => h.symbol !== first.symbol)] : found).slice(0, 8)
}

/** Where the focus was when typing went into a symbol box by itself. */
let typedFrom: { box: HTMLInputElement; back: HTMLElement | null } | undefined

/** Puts the focus in a panel's symbol box for the key being pressed, which then lands there. */
export function typeInto(box: HTMLInputElement) {
  typedFrom = { box, back: document.activeElement as HTMLElement | null }
  box.focus({ preventScroll: true })
}

/** That text was entered or given up: the keys work again where they did. Never on a button, which the next Enter would press. */
function endTyping(box: HTMLInputElement | null) {
  const from = typedFrom
  typedFrom = undefined
  if (!box || from?.box !== box || document.activeElement !== box) return
  box.blur()
  if (from.back?.isConnected && !from.back.closest('button, a, .dv-tab')) from.back.focus({ preventScroll: true })
}

/**
 * Symbol picker. Enter takes the highlighted row, and nothing else; with no
 * rows on screen for the current text it resolves exactly that text. An
 * Enter still being looked up is dropped once something newer is typed,
 * entered, shown (`initial`, `selection`) or picked in the panel's link group,
 * unless `keepAll` is set. A symbol the panel gets from elsewhere never mixes
 * with typing: text being typed stays, and any other text is replaced whole.
 * Text that was not entered goes with Escape, or once the box is left: it then
 * names what the panel shows.
 */
export function SymbolInput({
  onResolve,
  onLookup,
  onText,
  placeholder = 'Symbol',
  initial,
  selection,
  keepAll,
  autoFocus
}: {
  onResolve: (inst: Instrument) => void
  /**
   * An Enter is being looked up. What it returns is called when `onResolve` will
   * not follow: with the reason, or without one after a newer pick in the link group.
   */
  onLookup?: (symbol: string) => (why?: string) => void
  /**
   * For a form that also takes text left without Enter: what the box says and
   * `onResolve` has not told, undefined once it was given up and the box names
   * `initial` again. Such text stays in the box when it is left.
   */
  onText?: (text: string | undefined) => void
  placeholder?: string
  /** the panel's symbol, for a picker that sets it (and with it the link group's) */
  initial?: string
  /** what else the panel follows, when `initial` alone does not show that it changed */
  selection?: string
  /** adds to a list: every Enter counts, whatever comes after it, and the box is empty for the next one */
  keepAll?: boolean
  autoFocus?: boolean
}) {
  const [text, setText] = useState(() => nameOfSymbol(initial ?? ''))
  /** the symbol the box shows by its name: an option reads "AAPL 12/24/26 267.5C", and Enter on that is still its symbol */
  const shown = useRef(initial ?? '')
  const show = (symbol: string) => {
    shown.current = symbol
    setText(nameOfSymbol(symbol))
  }
  const panelLink = useContext(PanelLink)
  const link = initial === undefined ? 'none' : panelLink
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [hits, setHits] = useState<Hit[]>([])
  const [hi, setHi] = useState(0)
  const searchSeq = useRef(0)
  const submitSeq = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const box = useRef<HTMLInputElement>(null)
  /** text is being typed: not entered, and the box not left */
  const typing = useRef(false)
  /** the panel's symbol changed under this typing; the box shows it once left */
  const missed = useRef(false)
  /** what an Enter here put in the panel before its lookup answered (`onLookup`): the panel shows that, not `initial` */
  const entered = useRef<string>(undefined)

  /** Close the list and drop any search still on its way: rows on screen always belong to the current text. */
  const closeHits = () => {
    clearTimeout(timer.current)
    searchSeq.current++
    setHits([])
  }

  /** Something newer is here: an Enter still being looked up no longer counts. */
  const supersede = () => {
    submitSeq.current++
    setBusy(false)
    setErr(null)
    closeHits()
  }

  const showPanelSymbol = () => {
    typing.current = missed.current = false
    supersede()
    show(entered.current ?? initial ?? '')
  }

  const giveUp = () => {
    onText?.(undefined)
    showPanelSymbol()
  }

  useEffect(() => {
    entered.current = undefined
    if (typing.current) missed.current = true
    else showPanelSymbol()
  }, [initial, selection])
  useEffect(() => supersede, [])

  // New text in a focused box is selected, as on focus, so the next key replaces it.
  useLayoutEffect(() => {
    if (!typing.current && box.current?.matches(':focus')) box.current.select()
  }, [text])

  const type = (value: string) => {
    typing.current = value !== ''
    setText(value)
    onText?.(value)
    supersede()
    const q = value.trim()
    if (!q || q.includes(' ')) return
    const my = searchSeq.current
    timer.current = setTimeout(async () => {
      const found = await findSymbols(q)
      if (my !== searchSeq.current) return
      setHits(found)
      setHi(0)
    }, 180)
  }

  const submit = async (value: string) => {
    const said = value.trim()
    if (!said) return
    const v = said === nameOfSymbol(shown.current) ? shown.current : said
    typing.current = missed.current = false
    onText?.(v)
    const my = ++submitSeq.current
    const newest = startPick(link)
    const failed = onLookup?.(v)
    if (onLookup) entered.current = v
    const dropped = () => {
      if (keepAll) return false
      if (my !== submitSeq.current) return true
      if (newest()) return false
      // Another panel picked after this Enter: show the panel's symbol again.
      entered.current = undefined
      giveUp()
      return true
    }
    closeHits()
    setText(said)
    // the next symbol typed replaces this one, also when its text stays as it was typed
    if (box.current?.matches(':focus')) box.current.select()
    setBusy(true)
    setErr(null)
    try {
      const inst = await tasty.resolve(v)
      if (dropped()) return failed?.(newest() ? 'something newer was typed' : undefined)
      shown.current = inst.symbol
      // what is typed since can read the same, as the start of a longer one
      const next = !keepAll ? nameOfSymbol(inst.symbol) : my === submitSeq.current ? '' : said
      setText((t) => (t === said ? next : t))
      onResolve(inst)
      endTyping(box.current)
    } catch (e) {
      if (!dropped()) {
        // the box was left meanwhile: it names what the panel shows, and the message what did not load
        if (!keepAll && !onText && !box.current?.matches(':focus')) showPanelSymbol()
        setErr(cleanError(e))
      }
      failed?.(newest() ? cleanError(e) : undefined)
    } finally {
      if (my === submitSeq.current) setBusy(false)
    }
  }

  return (
    <div className="symbol-input">
      <input
        ref={box}
        value={text}
        placeholder={placeholder}
        autoFocus={autoFocus}
        spellCheck={false}
        className={err ? 'error' : ''}
        title={err ?? undefined}
        onChange={(e) => type(e.target.value.toUpperCase())}
        onFocus={(e) => e.target.select()}
        // A click would put the cursor in the text, and typing would join the two: it takes the whole text, unless that is being typed.
        onMouseDown={(e) => {
          if (e.button !== 0 || typing.current) return
          e.preventDefault()
          e.currentTarget.focus()
          e.currentTarget.select()
        }}
        onBlur={() => {
          closeHits()
          // an Enter being looked up goes on, and names the panel once it is known
          if (onText) setErr(null)
          else if (!busy && initial !== undefined && (typing.current || !text || err || missed.current)) showPanelSymbol()
          typing.current = false
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' && hits.length) {
            e.preventDefault()
            setHi((h) => Math.min(hits.length - 1, h + 1))
          } else if (e.key === 'ArrowUp' && hits.length) {
            e.preventDefault()
            setHi((h) => Math.max(0, h - 1))
          } else if (e.key === 'Enter') void submit(hits[hi]?.symbol ?? text)
          else if (e.key === 'Escape') {
            // what an Enter put in the ticket is its symbol already, and goes on being looked up
            if (busy && entered.current !== undefined) closeHits()
            else giveUp()
            endTyping(e.currentTarget)
          }
        }}
      />
      {busy && <span className="spinner" />}
      {err && !hits.length && (
        <div className="search-hits search-err" role="alert">
          {err}
        </div>
      )}
      {hits.length > 0 && (
        <div className="search-hits">
          {hits.map((h, i) => (
            // Moving the mouse highlights; a list opening under a resting pointer must not.
            <div key={`${link}:${h.symbol}`} className={`hit${i === hi ? ' hi' : ''}`} onMouseMove={() => setHi(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => void submit(h.symbol)}>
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
  moveback: 'M7.5 4.5v4h4M7.5 8.5L13 3M11 9.5V13H3V5h2.5',
  putback: 'M9.5 3v3.5H13M6.5 13V9.5H3M9.5 6.5L13 3M6.5 9.5L3 13',
  trash: 'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5',
  import: 'M8 2.5v7M5 7l3 3 3-3M3 10v3.5h10V10',
  columns: 'M2.5 3h11v10h-11zM6.25 3v10M9.75 3v10',
  pencil: 'M3 13l.7-3L11 2.7 13.3 5 6 12.3zM9.5 4.2l2.3 2.3',
  chevron: 'M4 6l4 4 4-4',
  check: 'M3.5 8.5l3 3 6-7',
  stop: 'M4 4h8v8H4z',
  lock: 'M4 7.5h8v6H4zM5.75 7.5V5.25a2.25 2.25 0 0 1 4.5 0V7.5',
  sound: 'M2.5 6v4h2.5l3.5 3V3L5 6zM10.75 6.25a2.5 2.5 0 0 1 0 3.5M12.5 4.25a5.3 5.3 0 0 1 0 7.5',
  soundoff: 'M2.5 6v4h2.5l3.5 3V3L5 6zM11 6.25l3.5 3.5M14.5 6.25L11 9.75',
  gear: 'M6.80 3.66L6.98 1.68L9.02 1.68L9.20 3.66L10.22 4.08L11.75 2.81L13.19 4.25L11.92 5.78L12.34 6.80L14.32 6.98L14.32 9.02L12.34 9.20L11.92 10.22L13.19 11.75L11.75 13.19L10.22 11.92L9.20 12.34L9.02 14.32L6.98 14.32L6.80 12.34L5.78 11.92L4.25 13.19L2.81 11.75L4.08 10.22L3.66 9.20L1.68 9.02L1.68 6.98L3.66 6.80L4.08 5.78L2.81 4.25L4.25 2.81L5.78 4.08zM6.1 8a1.9 1.9 0 1 0 3.8 0a1.9 1.9 0 1 0-3.8 0z',
  bell: 'M4.5 11V7a3.5 3.5 0 0 1 7 0v4l1.5 1H3zM8 3.5V2M6.75 14h2.5',
  // chart tools
  latest: 'M3.5 4l4 4-4 4M8.5 4l4 4-4 4',
  cursor: 'M4.5 2.5v10l2.6-2.4 1.8 4 1.5-.7-1.8-3.9h3.4z',
  trend: 'M4 12l8-8M2.5 11.5h2v2h-2zM11.5 2.5h2v2h-2z',
  ray: 'M4 12l9.5-9.5M2.5 11.5h2v2h-2z',
  extended: 'M1.5 14.5l13-13M5 9.5h1.5V11H5zM9.5 5H11v1.5H9.5z',
  hline: 'M1.5 8h13M7.25 7.25h1.5v1.5h-1.5z',
  hray: 'M4.5 8h10M2.5 7h2v2h-2z',
  vline: 'M8 1.5v13M7.25 7.25h1.5v1.5h-1.5z',
  channel: 'M2 10.5L10.5 2M5.5 14L14 5.5',
  rect: 'M2.5 4h11v8h-11z',
  fib: 'M2 3h12M2 6.5h12M2 10h12M2 13.5h12',
  fibext: 'M2 13l3.5-8 3 5M10 3.5h4.5M10 7h4.5M10 10.5h4.5',
  pricerange: 'M8 2.5v11M5.5 5L8 2.5 10.5 5M5.5 11L8 13.5 10.5 11M3 2.5h10M3 13.5h10',
  daterange: 'M2.5 8h11M5 5.5L2.5 8 5 10.5M11 5.5L13.5 8 11 10.5M2.5 3v10M13.5 3v10',
  measure: 'M2.5 13.5h11v-11M2.5 13.5l11-11',
  long: 'M2 13.5h12M3.5 10.5l3-3 2 2 4-4M9.5 5.5h3v3',
  short: 'M2 2.5h12M3.5 5.5l3 3 2-2 4 4M9.5 10.5h3v-3',
  text: 'M3 3.5h10M8 3.5v10M6 13.5h4',
  arrow: 'M3.5 12.5l9-9M7 3.5h5.5V9',
  magnet: 'M3.5 2.5v5.5a4.5 4.5 0 0 0 9 0V2.5h-3v5.5a1.5 1.5 0 0 1-3 0V2.5zM3.5 5.5h3M9.5 5.5h3',
  eye: 'M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM8 6.25a1.75 1.75 0 1 0 0 3.5 1.75 1.75 0 0 0 0-3.5z',
  eyeoff: 'M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM2.5 2.5l11 11',
  indicators: 'M1.5 12.5l3.5-4.5 3 2.5 3.5-6 3 3',
  compare: 'M1.5 10.5l4-4 3 3 6-6M1.5 14l4-3 3 2 6-4.5'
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

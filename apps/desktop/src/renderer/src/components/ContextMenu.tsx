import { useEffect, useLayoutEffect, useRef, useState, type FocusEvent as ReactFocusEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { LEAVING } from '@shared/shortcuts'
import { Box } from '../store/box'
import { rowCells, rowsText } from '../tableText'

// The one right-click menu of the app. A panel says what a menu is about with a
// function that reads its row as it is now. That function runs again while the
// menu is open and once more at the press, so an item acts on exactly the row
// the menu names, or, when that row is gone or the item went off, not at all.
// No item sends, changes or cancels anything: it fills the ticket or opens the
// review or confirmation there already is.

export interface MenuItem {
  label: string
  /** at the right: a shortcut, or what the item is about */
  hint?: string
  checked?: boolean
  /** what it acts on, where the menu does not say it: a position, with its account */
  on?: string
  danger?: boolean
  /** why it can't be used now, said under the menu; `true` where that needs no words */
  disabled?: string | boolean
  act: () => void
}

export interface MenuView {
  /** exactly what the menu is about */
  title: string
  detail?: string
  /** 'line' separates; what is not there is left out */
  items: (MenuItem | 'line' | false | undefined)[]
}

/** The menu as it is now, or why what it was opened on is gone. */
export type BuildMenu = (row?: Element) => MenuView | string

export interface Point {
  x: number
  y: number
}

interface Open {
  id: number
  at: Point
  build: BuildMenu
  first: MenuView
  /** opened with the keyboard: its first item is lit */
  keys: boolean
  /** what gets the focus back; none for a text field, which keeps it */
  back: HTMLElement | null
  field: boolean
  /** the row it is about, marked while it is open */
  row?: Element
  /** what was right-clicked, and all it was in then: a cell can go while its row stays */
  from?: EventTarget[]
  openedAt: number
}

const menuBox = new Box<Open | null>(null)
/** The menu closed, and presses are still held back: the second click of a double click is not for what is beneath. */
const heldBox = new Box(false)
const noticeBox = new Box<{ text: string; at: Point; ok?: boolean } | null>(null)

let seq = 0
/** the event a menu was opened for: what is around the row does not open another for it */
let handled: Event | null = null
let lastPointer: Point = { x: 0, y: 0 }

const FIELD = 'textarea, input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=button])'
const fieldOf = (t: EventTarget | null) => (t instanceof Element ? t.closest<HTMLInputElement | HTMLTextAreaElement>(FIELD) : null)

function show(at: Point, build: BuildMenu, opts: { keys?: boolean; field?: boolean; back?: HTMLElement | null; row?: Element; from?: EventTarget[] } = {}) {
  const first = build(opts.row)
  noticeBox.set(null)
  if (typeof first === 'string') return notice(first, at)
  mark(opts.row)
  const focused = document.activeElement === document.body ? null : (document.activeElement as HTMLElement | null)
  menuBox.set({ id: ++seq, at, build, first, keys: !!opts.keys, field: !!opts.field, back: opts.field ? null : (opts.back ?? focused), openedAt: performance.now(), row: opts.row, from: opts.from })
}

let marked: Element | undefined
function mark(row?: Element) {
  marked?.classList.remove('menu-open')
  marked = row
  row?.classList.add('menu-open')
}

/**
 * Opens a menu for a right-click. For `onContextMenu`, and for canvases that
 * find their row by themselves. A text field in the row keeps its own menu, and
 * so does whatever was handled closer to the pointer.
 */
export function openMenu(e: MouseEvent | ReactMouseEvent, build: BuildMenu) {
  const native = 'nativeEvent' in e ? e.nativeEvent : e
  if (native === handled || fieldOf(native.target)) return
  handled = native
  native.preventDefault()
  const row = 'nativeEvent' in e && e.currentTarget instanceof Element && e.currentTarget.matches('tr') ? e.currentTarget : undefined
  show({ x: native.clientX, y: native.clientY }, build, { keys: byKeys, row, from: native.composedPath() })
}

/** The menu of a row React draws, for its `onContextMenu`: it reads the row as last drawn, and one no longer drawn is gone. */
export function useRowMenu(build: BuildMenu, gone: string) {
  const live = useRef(build)
  useLayoutEffect(() => {
    live.current = build
  })
  useLayoutEffect(() => () => void (live.current = () => gone), [gone])
  return (e: ReactMouseEvent) => openMenu(e, (row) => live.current(row))
}

/** The right-click did something by itself: no menu opens for it. */
export function takeMenu(e: MouseEvent) {
  handled = e
  e.preventDefault()
}

/** Another menu in place of the one an item was pressed in. */
export function openNext(build: BuildMenu) {
  if (last) show(last.at, build, { keys: last.keys, back: last.back, row: last.row, from: last.from })
}
/** the menu whose item is being done */
let last: Open | null = null
/** Where the menu was whose item is being done: for what opens in its place. */
export const menuAt = (): Point => last?.at ?? lastPointer

/** Says something where the menu was. It goes with the next press; what went well also by itself. */
export function notice(text: string | null, at: Point = menuAt(), ok = false) {
  noticeBox.set(text ? { text, at, ok } : null)
}

/** The open menu is about something in `box`. */
export const menuIn = (box: Element) => !!menuBox.get()?.from?.includes(box)

/** For what closes with a press outside it: one in the menu, or beside it while it is open, is the menu's. */
export const inMenu = (at: EventTarget | null) => at instanceof Element && !!at.closest('.ctx-menu, .menu-shade')

export function closeMenu() {
  const m = menuBox.get()
  if (!m) return
  menuBox.set(null)
  mark()
  if (m.back?.isConnected) m.back.focus({ preventScroll: true })
}

const CHANGED = 'This changed while the menu was open.'
const usable = (i: MenuView['items'][number]): i is MenuItem => !!i && i !== 'line'
/** The item that still is and does what `shown` said when the menu opened: "sell 100" is not "buy 50", whatever its label. */
const sameIn = (view: MenuView, shown: MenuItem | undefined) =>
  shown && view.items.filter(usable).find((i) => i.label === shown.label && i.hint === shown.hint && i.checked === shown.checked && i.on === shown.on)

/** Does what the item said. Not when its row is gone, it went off, or it would now do something else: then it says so. */
function press(m: Open, label: string) {
  const now = m.build(m.row)
  const item = typeof now === 'string' ? undefined : sameIn(now, m.first.items.filter(usable).find((i) => i.label === label))
  if (item?.disabled === true) return
  closeMenu()
  hold()
  last = m
  if (typeof now === 'string') return notice(now)
  if (!item || typeof item.disabled === 'string') return notice(item?.disabled ? String(item.disabled) : `${CHANGED} Nothing was done.`)
  item.act()
}

let holding: ReturnType<typeof setTimeout> | undefined
function hold(ms = 300) {
  clearTimeout(holding)
  heldBox.set(true)
  holding = setTimeout(() => heldBox.set(false), ms)
}

// ---------------------------------------------------------------- keyboard

let byKeys = false
let placed = false
/** The last hand on the window was a Tab: a mouse that rests somewhere since then means nothing. */
let tabbed = false
/** What can have the focus but is drawn, not built of elements, says where its menu opens by keyboard. `pointer`: it points at something there, and is taken when this says nothing. */
const places = new WeakMap<Element, { on: Element; at: (pointer: Point | undefined) => Point | undefined }>()
/** `on`: what is drawn in `el`, and takes the right-click. */
export const menuPlace = (el: Element, on: Element, at: (pointer: Point | undefined) => Point | undefined) => void places.set(el, { on, at })
/** While a menu opens: at the place its panel gave, not where a pointer is. */
export const atMenuPlace = () => placed

/** For a table whose rows have menus (and tabIndex -1): one Tab stop, at its first row, and arrows from row to row. The menu key then opens the menu of that row, and ⌘C copies it. */
export const tableKeys = {
  tabIndex: 0,
  onFocus: (e: ReactFocusEvent<HTMLTableElement>) => {
    // back from a row, with Shift+Tab, it goes on to what is before the table
    if (e.target === e.currentTarget && e.target.matches(':focus-visible') && !e.currentTarget.contains(e.relatedTarget)) focusRow(rowsOf(e.currentTarget)[0])
  },
  onKeyDown: (e: ReactKeyboardEvent<HTMLTableElement>) => {
    if (copyRowKey(e, rowsOf(e.currentTarget).find((r) => r.contains(e.target as Element)))) return
    if ((e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || fieldOf(e.target) || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
    e.preventDefault()
    const rows = rowsOf(e.currentTarget)
    const at = rows.findIndex((r) => r.contains(e.target as Element))
    focusRow(rows[at < 0 ? 0 : at + (e.key === 'ArrowDown' ? 1 : -1)])
  }
}
/** ⌘C copies the marked row of a table, unless it is for a field or for selected text. */
export function copyRowKey(e: ReactKeyboardEvent, row: HTMLTableRowElement | null | undefined): boolean {
  if (!e.metaKey || e.key !== 'c' || e.altKey || e.ctrlKey || e.shiftKey || fieldOf(e.target) || getSelection()?.isCollapsed === false) return false
  const cells = row && rowCells(row)
  if (cells) {
    e.preventDefault()
    window.tasty.copyText(rowsText([cells]))
  }
  return true
}
/** All of the row comes into view, below the headings, which stay over what scrolls. */
const focusRow = (row: HTMLTableRowElement | undefined) => {
  const table = row?.closest('table')
  if (!row || !table) return
  table.parentElement!.style.scrollPaddingTop = `${Math.ceil(table.tHead?.rows[0].cells[0].getBoundingClientRect().height ?? 0)}px`
  row.focus()
}
const rowsOf = (table: Element) => [...table.querySelectorAll<HTMLTableRowElement>('tbody > tr[tabindex]')]

/** Opens the menu of what has the focus; where that has none, of what the pointer rests on. */
function openByKeys() {
  const at = document.activeElement ?? document.body
  byKeys = true
  try {
    const r = at.getBoundingClientRect()
    const under = document.elementFromPoint(lastPointer.x, lastPointer.y)
    // A panel is not a place: the row under the pointer says more than its corner.
    const pointed = at.contains(under)
    const drawn = places.get(at)
    const place = drawn?.at(pointed && !tabbed ? lastPointer : undefined)
    placed = !!place
    const own = at !== document.body && (fieldOf(at) || !pointed)
    const p = place ?? (own ? { x: r.left + Math.min(12, r.width / 2), y: r.bottom - Math.min(4, r.height / 2) } : lastPointer)
    ;((place ? drawn!.on : own ? at : under) ?? document.body).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, button: 2 }))
  } finally {
    byKeys = placed = false
  }
}

const MAC = /Mac/.test(navigator.userAgent)
/** One of the menu bar's shortcuts that go somewhere else. */
function leaves(e: KeyboardEvent) {
  if (e.repeat || e.altKey || !(MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) return false
  const key = /^Digit(\d)$/.exec(e.code)?.[1] ?? e.key.toUpperCase()
  return LEAVING.has(`${e.shiftKey && /[A-Z]/.test(key) ? 'Shift+' : ''}CmdOrCtrl+${key}`)
}

/** set by the open menu */
let onMenuKey: ((e: KeyboardEvent) => void) | null = null

// Loaded before Modal.tsx's own listener (it imports this file): Escape closes a menu first, then the dialog under it.
window.addEventListener(
  'keydown',
  (e) => {
    if (menuBox.get()) {
      if (['Meta', 'Control'].includes(e.key)) return
      // No key goes on to what is behind the menu, where ⌘↵ sends. One that closes it does only that.
      e.preventDefault()
      e.stopImmediatePropagation()
      onMenuKey?.(e)
    } else if ((e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) && !e.repeat) {
      e.preventDefault()
      openByKeys()
    } else if (e.key === 'Tab') tabbed = true
    // The page gets a shortcut before the menu bar does, and the keys after it before what the menu bar asks. So what
    // has the keyboard loses it here: the next key is not for the order in the ticket. Also what a closed menu gave it to.
    if (leaves(e)) window.dispatchEvent(new Event('leave'))
  },
  true
)
// The browser would open one more menu when the key goes up.
window.addEventListener('keyup', (e) => e.key === 'ContextMenu' && e.preventDefault(), true)
const onPointer = (e: PointerEvent) => {
  // not what the browser reports because something moved under the pointer; a real move can come with that one's movement, 0
  if (e.type === 'pointerdown' || e.clientX !== lastPointer.x || e.clientY !== lastPointer.y) tabbed = false
  lastPointer = { x: e.clientX, y: e.clientY }
}
window.addEventListener('pointermove', onPointer, { capture: true, passive: true })
window.addEventListener('pointerdown', onPointer, { capture: true, passive: true })
window.addEventListener('blur', closeMenu)
window.addEventListener('resize', closeMenu)

// ---------------------------------------------------------------- text, and what has no menu of its own

const COPY = 'Copy'
/** What a right-click means where no row took it: the text there, or `around`, the panel's own menu. */
export function useMenuFallback(around: (target: Element, at: { clientX: number; clientY: number }) => BuildMenu | undefined) {
  const latest = useRef(around)
  latest.current = around
  useEffect(() => {
    const onMenu = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null
      if (e === handled || !target) return
      const field = fieldOf(target)
      const at = { x: e.clientX, y: e.clientY }
      if (field) {
        handled = e
        e.preventDefault()
        if (field.disabled) return
        field.focus({ preventScroll: true })
        show(at, () => textMenu(field), { keys: byKeys, field: true })
        return
      }
      const picked = getSelection()
      const text = picked?.toString().trim()
      if (text && picked!.containsNode(target, true)) {
        handled = e
        e.preventDefault()
        show(at, () => ({ title: 'Selected text', items: [{ label: COPY, hint: '⌘C', act: () => window.tasty.copyText(text) }] }), { keys: byKeys })
        return
      }
      const build = latest.current(target, e)
      if (build) openMenu(e, build)
    }
    window.addEventListener('contextmenu', onMenu)
    return () => window.removeEventListener('contextmenu', onMenu)
  }, [])
}

function textMenu(field: HTMLInputElement | HTMLTextAreaElement): MenuView | string {
  if (!field.isConnected || document.activeElement !== field) return 'This field is no longer open.'
  // number and date fields do not say what is selected in them
  const some = field.selectionStart === null || field.selectionStart !== field.selectionEnd
  const secret = field.type === 'password'
  return {
    title: '',
    items: [
      !field.readOnly && !secret && { label: 'Cut', hint: '⌘X', disabled: !some, act: () => window.tasty.edit('cut') },
      !secret && { label: COPY, hint: '⌘C', disabled: !some, act: () => window.tasty.edit('copy') },
      !field.readOnly && { label: 'Paste', hint: '⌘V', act: () => window.tasty.edit('paste') }
    ]
  }
}

// ---------------------------------------------------------------- the menu on screen

/** Everything below is drawn over the whole window, dialogs too. */
export function ContextMenuHost() {
  const open = menuBox.use()
  const held = heldBox.use()
  const said = noticeBox.use()
  return createPortal(
    <>
      {(open || held) && <Shade open={!!open} />}
      {open && <Menu key={open.id} m={open} />}
      {said && <Notice key={said.text} {...said} />}
    </>,
    document.body
  )
}

/** Between the menu and the window: a press beside the menu closes it and does nothing else. */
function Shade({ open }: { open: boolean }) {
  return (
    <div
      className="menu-shade"
      onMouseDown={(e) => e.preventDefault()}
      onPointerDown={(e) => {
        if (!open || e.button === 2 || e.ctrlKey) return
        hold()
        closeMenu()
      }}
      // A right-click beside the menu is for what is there.
      onContextMenu={(e) => {
        handled = e.nativeEvent
        e.preventDefault()
        const { clientX, clientY } = e
        flushSync(() => {
          clearTimeout(holding)
          heldBox.set(false)
          closeMenu()
        })
        document.elementFromPoint(clientX, clientY)?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX, clientY, button: 2 }))
      }}
    />
  )
}

const EDGE = 6

function Menu({ m }: { m: Open }) {
  const [, again] = useState(0)
  useEffect(() => {
    const t = setInterval(() => again((n) => n + 1), 250)
    return () => clearInterval(t)
  }, [])
  const built = m.build(m.row)
  /** the last menu with the row still there: it stays, off, once that is gone */
  const view = useRef(m.first)
  if (typeof built !== 'string') view.current = built
  const gone = typeof built === 'string' ? built : undefined
  const { title, detail } = view.current
  // No item comes, goes or moves under the pointer: one no longer there stays, off.
  const items = m.first.items.flatMap((i): (MenuItem | 'line')[] => (!i ? [] : i === 'line' ? [i] : [sameIn(view.current, i) ?? { ...i, disabled: CHANGED }]))
  const off = (i: MenuItem) => !!gone || !!i.disabled
  const pressable = items.flatMap((i) => (i !== 'line' && !off(i) ? [i.label] : []))
  const [lit, setLit] = useState<string | undefined>(m.keys ? pressable[0] : undefined)
  const box = useRef<HTMLDivElement>(null)
  /** the item a mouse button went down on */
  const down = useRef<string | undefined>(undefined)

  useLayoutEffect(() => {
    if (!m.field) box.current!.focus({ preventScroll: true })
  }, [])
  // At the pointer; to its left, and further up, where the window ends.
  useLayoutEffect(() => {
    const el = box.current!
    const { offsetWidth: w, offsetHeight: h } = el
    const x = m.at.x + w + EDGE > window.innerWidth ? m.at.x - w : m.at.x
    el.style.left = `${Math.max(EDGE, Math.min(x, window.innerWidth - w - EDGE))}px`
    el.style.top = `${Math.max(EDGE, Math.min(m.at.y, window.innerHeight - h - EDGE))}px`
  })

  const onKey = (e: KeyboardEvent) => {
    if (e.metaKey || (e.ctrlKey && e.key !== 'F10')) {
      // the shortcut an item shows, as Mac menus do
      const its = e.metaKey && !e.repeat && items.find((i) => i !== 'line' && i.hint === `⌘${e.key.toUpperCase()}` && !off(i))
      return its ? press(m, (its as MenuItem).label) : closeMenu()
    }
    const n = lit === undefined ? -1 : pressable.indexOf(lit)
    const to = (i: number) => {
      setLit(pressable[(i + pressable.length) % pressable.length])
    }
    if (e.key === 'Escape' || e.key === 'Tab' || e.key === 'ContextMenu' || e.key === 'F10') !e.repeat && closeMenu()
    else if (e.key === 'ArrowDown') to(n + 1)
    else if (e.key === 'ArrowUp') to(n < 0 ? -1 : n - 1)
    else if (e.key === 'Home') to(0)
    else if (e.key === 'End') to(-1)
    else if ((e.key === 'Enter' || e.key === ' ') && !e.repeat && lit !== undefined) press(m, lit)
  }
  // Before the next key can come; and a menu that goes takes away only its own, not that of the one in its place.
  useLayoutEffect(() => {
    onMenuKey = onKey
    return () => void (onMenuKey === onKey && (onMenuKey = null))
  })

  const moved = (e: { clientX: number; clientY: number }) => Math.hypot(e.clientX - m.at.x, e.clientY - m.at.y) > 5
  /** Each reason once; with its item's name when there is more than one. */
  const reasons = new Map<string, string[]>()
  if (gone) reasons.set(gone, [])
  else for (const i of items) if (i !== 'line' && typeof i.disabled === 'string') reasons.set(i.disabled, [...(reasons.get(i.disabled) ?? []), i.label])
  return (
    <div
      ref={box}
      className="ctx-menu"
      role="menu"
      aria-label={title || 'Edit'}
      aria-activedescendant={lit === undefined ? undefined : `ctx-${items.findIndex((i) => i !== 'line' && i.label === lit)}`}
      tabIndex={-1}
      onMouseDown={(e) => e.preventDefault()}
      onContextMenu={(e) => {
        handled = e.nativeEvent
        e.preventDefault()
      }}
      onPointerLeave={() => setLit(undefined)}
    >
      {title && (
        <div className="ctx-title" role="presentation">
          <b>{title}</b>
          {detail && <span>{detail}</span>}
        </div>
      )}
      {items.map((i, n) =>
        i === 'line' ? (
          n > 0 && n < items.length - 1 && items[n - 1] !== 'line' && <hr key={`line${n}`} />
        ) : (
          <div
            key={i.label}
            id={`ctx-${n}`}
            role={i.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
            aria-checked={i.checked}
            aria-disabled={off(i) || undefined}
            title={typeof i.disabled === 'string' ? i.disabled : undefined}
            className={`ctx-item${lit === i.label && !off(i) ? ' hi' : ''}${i.danger ? ' danger' : ''}`}
            // only a hand on the mouse lights an item, not a menu opening under it
            onPointerMove={(e) => (e.movementX || e.movementY) && setLit(i.label)}
            onPointerDown={() => (down.current = i.label)}
            onPointerUp={(e) => {
              // pressed here, or held since the right-click and let go on the item, as Mac menus allow
              const meant = down.current === i.label || (down.current === undefined && performance.now() - m.openedAt > 300 && moved(e))
              down.current = undefined
              if (meant && !off(i)) press(m, i.label)
            }}
            // VoiceOver presses without a pointer
            onClick={(e) => e.detail === 0 && !off(i) && press(m, i.label)}
          >
            {i.checked !== undefined && <i aria-hidden="true">{i.checked ? '✓' : ''}</i>}
            <span>{i.label}</span>
            {i.hint && <em>{i.hint}</em>}
          </div>
        )
      )}
      {reasons.size > 0 && (
        <div className="ctx-why" role="note">
          {[...reasons].map(([why, labels]) => (
            <div key={why}>{reasons.size > 1 ? `${labels.join(', ')}: ${why}` : why}</div>
          ))}
        </div>
      )}
    </div>
  )
}

function Notice({ text, at, ok }: { text: string; at: Point; ok?: boolean }) {
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = box.current!
    el.style.left = `${Math.max(EDGE, Math.min(at.x, window.innerWidth - el.offsetWidth - EDGE))}px`
    el.style.top = `${Math.max(EDGE, Math.min(at.y, window.innerHeight - el.offsetHeight - EDGE))}px`
  })
  useEffect(() => {
    const done = () => noticeBox.set(null)
    const events = ['pointerdown', 'keydown', 'resize'] as const
    for (const e of events) window.addEventListener(e, done, true)
    const t = ok ? setTimeout(done, 2500) : undefined
    return () => {
      clearTimeout(t)
      for (const e of events) window.removeEventListener(e, done, true)
    }
  }, [])
  return (
    <div ref={box} className="press-again said" role={ok ? 'status' : 'alert'}>
      {text}
    </div>
  )
}

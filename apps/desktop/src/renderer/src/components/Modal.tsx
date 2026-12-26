import { useLayoutEffect, useRef, type ComponentProps, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { closeMenu, takeMenu } from './ContextMenu'

// Every overlay in a window goes through here (dialogs, approvals, the lock
// screen). While one is open, the desk and any overlay under it are inert: no
// keys, no clicks, no focus. Buttons keep their native activation, so Enter
// and Space only ever act on the button that has the focus.

interface Layer {
  root: HTMLElement
  /** what goes over what, as painted: 0 dialogs, 1 agent approval, 2 lock screen */
  rank: number
  escape: () => void
  /** what had the focus here when another layer covered it */
  last: HTMLElement | null
}

/** bottom to top */
const layers: Layer[] = []
/** what had the focus on the desk before the first layer opened */
let back: HTMLElement | null = null

const focused = () => (document.activeElement === document.body ? null : (document.activeElement as HTMLElement | null))

function applyInert() {
  const desk = document.querySelector<HTMLElement>('.desk')
  if (desk) desk.inert = layers.length > 0
  layers.forEach((l, i) => (l.root.inert = i < layers.length - 1))
}

/**
 * Put the focus where it belongs: on the top layer's `data-safe` button (else
 * the dialog itself, where Enter does nothing), or back on the desk.
 */
export function settleFocus() {
  const top = layers.at(-1)
  const at = focused()
  if (!top) {
    if (!at) back?.focus({ preventScroll: true })
    back = null
    return
  }
  const box = top.root.querySelector<HTMLElement>('.modal') ?? top.root
  if (at && at !== box && top.root.contains(at)) return
  box.focus({ preventScroll: true })
  const to = top.root.querySelector<HTMLElement>('[data-safe]') ?? top.last
  to?.focus({ preventScroll: true })
}

// A shortcut went somewhere else (ContextMenu.tsx): no overlay gives the focus back to where it was, and a button of one
// that is open does not keep it.
window.addEventListener('leave', () => {
  back = null
  if (!layers.length || !focused()?.matches('button')) return
  focused()!.blur()
  settleFocus()
})

window.addEventListener(
  'keydown',
  (e) => {
    // A held key never presses a button: not one that just appeared under it, nor one that just got the focus back.
    if (e.repeat && (e.key === 'Enter' || e.key === ' ') && (e.target as Element).closest?.('button')) e.preventDefault()
    const top = layers.at(-1)
    if (!top || e.key !== 'Escape') return
    e.preventDefault()
    e.stopImmediatePropagation()
    if (!e.repeat) top.escape()
  },
  true
)

/** An element that is an overlay for as long as it is mounted. */
export function Layer({ rank, onEscape, ...div }: { rank: number; onEscape?: () => void } & ComponentProps<'div'>) {
  const ref = useRef<HTMLDivElement>(null)
  const escape = useRef(onEscape)
  escape.current = onEscape
  useLayoutEffect(() => {
    const layer: Layer = { root: ref.current!, rank, escape: () => escape.current?.(), last: null }
    closeMenu()
    const under = layers.at(-1)
    const at = focused()
    if (!under) back ??= at
    else if (at && under.root.contains(at)) under.last = at
    layers.push(layer)
    layers.sort((a, b) => a.rank - b.rank)
    applyInert()
    settleFocus()
    return () => {
      layers.splice(layers.indexOf(layer), 1)
      applyInert()
      // after React has removed it (another layer may take its place in the same commit)
      queueMicrotask(settleFocus)
    }
  }, [rank])
  return <div ref={ref} {...div} />
}

export function Modal({
  className,
  label,
  alert,
  rank = 0,
  onEscape,
  onBackdrop,
  children
}: {
  className: string
  label: string
  alert?: boolean
  rank?: 0 | 1
  onEscape?: () => void
  onBackdrop?: () => void
  children: ReactNode
}) {
  return createPortal(
    <Layer
      rank={rank}
      onEscape={onEscape}
      className={`modal-backdrop${rank ? ' approval-backdrop' : ''}`}
      // The second press of a double click belongs to the button that opened it. A right-click, on a Mac also one with
      // Control held, waits for its own event: closed at the press, the panel behind would get that and open its menu.
      onMouseDown={(e) => e.target === e.currentTarget && e.button !== 2 && !e.ctrlKey && e.detail < 2 && onBackdrop?.()}
      onContextMenu={(e) => {
        if (e.target !== e.currentTarget || !onBackdrop) return
        takeMenu(e.nativeEvent)
        onBackdrop()
      }}
    >
      <div className={`modal ${className}`} role={alert ? 'alertdialog' : 'dialog'} aria-modal="true" aria-label={label} tabIndex={-1}>
        {children}
      </div>
    </Layer>,
    document.body
  )
}

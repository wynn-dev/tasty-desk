import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { CHANGED } from '@shared/terms'

// Only a new, deliberate press sends, changes or cancels an order, and only
// what the button stood for when it was pressed. Every button that does goes
// through here.

/** the key or mouse button now down: since when, and whether the key is repeating */
let press: { at: number; repeat: boolean } | null = null
/** Enter and Space press a button; any other key (VoiceOver's own) does not. */
const presses = (e: Event) => !(e instanceof KeyboardEvent) || e.key === 'Enter' || e.key === ' '
const down = (e: Event) => {
  if (presses(e)) press = { at: e.timeStamp, repeat: e instanceof KeyboardEvent && e.repeat }
}
/** once the click it makes was handled, also one that a handler stops: a key still held presses again only as a repeat */
const over = (e: Event) => {
  const ended = press
  if (presses(e)) setTimeout(() => press === ended && (press = null))
}
window.addEventListener('pointerdown', down, true)
window.addEventListener('keydown', down, true)
for (const e of ['keyup', 'click']) window.addEventListener(e, over, true)
// a press that makes no click ends here: a right-click, or on a button that is off. (A finger's click comes later.)
window.addEventListener('pointerup', (e) => e.pointerType !== 'touch' && over(e), true)
const lose = () => void (press = null)
window.addEventListener('pointercancel', lose, true)
// the window's own: a field that loses the focus is not one
window.addEventListener('blur', lose)

/**
 * A button that places, changes or cancels an order. `terms` is what it stands
 * for now, in full: action, quantity, contract, price, account. They are taken
 * at the press. If they differ at the release, nothing happens and it asks for
 * a new press; else `onAct` gets them, to send along for main to compare.
 * Ignored: the later clicks of a multi-click, a held key, and a press that
 * began before the button could be pressed. A click without mouse or key
 * (VoiceOver) takes the terms as it comes.
 * Give it a key of its own where another button takes the same place.
 */
export function ActButton({ terms, onAct, ...button }: Omit<ComponentProps<'button'>, 'onClick' | 'onPointerDown' | 'onKeyDown'> & { terms: string; onAct: (terms: string) => void }) {
  const since = useRef(Infinity)
  useLayoutEffect(() => {
    since.current = button.disabled ? Infinity : performance.now()
  }, [button.disabled])
  const pressed = useRef<{ press: typeof press; terms: string } | null>(null)
  const take = () => void (pressed.current = { press, terms })
  /** where to say that it changed */
  const [changed, setChanged] = useState<DOMRect | null>(null)
  const click = (e: MouseEvent<HTMLButtonElement>) => {
    const taken = pressed.current
    if (e.detail > 1) return
    if (!press) return e.detail === 0 ? onAct(terms) : undefined
    if (press.repeat || press.at < since.current || taken?.press !== press) return
    if (taken.terms !== terms) return setChanged(e.currentTarget.getBoundingClientRect())
    onAct(terms)
  }
  return (
    <>
      <button data-acts="" {...button} onPointerDown={take} onKeyDown={(e) => !e.repeat && (e.key === 'Enter' || e.key === ' ') && take()} onClick={click} />
      {changed && <Changed at={changed} onDone={() => setChanged(null)} />}
    </>
  )
}

/** Over the button, so that nothing moves under the pointer. Goes with the next press. */
function Changed({ at, onDone }: { at: DOMRect; onDone: () => void }) {
  useEffect(() => {
    const events = ['pointerdown', 'keydown', 'resize'] as const
    for (const e of events) window.addEventListener(e, onDone, true)
    return () => {
      for (const e of events) window.removeEventListener(e, onDone, true)
    }
  }, [])
  const above = at.top > 60
  return createPortal(
    <div
      className="press-again"
      role="alert"
      style={{ right: Math.max(6, Math.min(window.innerWidth - 246, window.innerWidth - at.right)), ...(above ? { bottom: window.innerHeight - at.top + 5 } : { top: at.bottom + 5 }) }}
    >
      {CHANGED}
    </div>,
    document.body
  )
}

import { useLayoutEffect, useRef, type ComponentProps, type MouseEvent } from 'react'

// Only a new, deliberate press sends, changes or cancels an order. Every button
// that does goes through here.

/** the key or mouse button now down: since when, and whether the key is repeating */
let press: { at: number; repeat: boolean } | null = null
const down = (e: Event) => (press = { at: e.timeStamp, repeat: e instanceof KeyboardEvent && e.repeat })
const over = () => void (press = null)
window.addEventListener('pointerdown', down, true)
window.addEventListener('keydown', down, true)
for (const e of ['keyup', 'pointercancel']) window.addEventListener(e, over, true)
window.addEventListener('blur', over)
// after the click was handled: a key still held presses again only as a repeat
window.addEventListener('click', over)

/**
 * A press on a button that could be pressed since `since`. Not one: the later
 * clicks of a multi-click, a held key, and a press that began before the button
 * was there. A click without mouse or key (VoiceOver) has nothing to compare.
 */
const deliberate = (e: MouseEvent, since: number) => (press ? !press.repeat && press.at >= since : e.detail === 0) && e.detail <= 1

/** A button that places, changes or cancels an order. Give it a key of its own where another button takes the same place. */
export function ActButton({ onAct, ...button }: Omit<ComponentProps<'button'>, 'onClick'> & { onAct: () => void }) {
  const since = useRef(Infinity)
  useLayoutEffect(() => {
    since.current = button.disabled ? Infinity : performance.now()
  }, [button.disabled])
  return <button {...button} onClick={(e) => deliberate(e, since.current) && onAct()} />
}

import { useLayoutEffect, useRef, type ComponentProps } from 'react'
import { pricePoint } from '@tasty-desk/core/typed'

/**
 * The box for every number. What it is worth is up to its owner, who reads the
 * text strictly (`plainNumber`): wrong text stays on screen, marked by `bad`,
 * and is never guessed at. It can be empty.
 * A click or a step takes the whole number, so typing replaces it and never
 * joins the two; ← and → put a cursor in it.
 * It is a text box: the wheel over it scrolls what it is in, never the number.
 */
export function NumberField({ text, onText, price, whole, bad, onStep, onKeyDown, ...input }: Omit<ComponentProps<'input'>, 'value' | 'onChange' | 'type'> & {
  text: string
  onText: (text: string) => void
  /** a comma is the decimal sign, and shown as the point */
  price?: boolean
  whole?: boolean
  bad?: boolean
  /** ↑ and ↓ */
  onStep?: (dir: 1 | -1) => void
}) {
  const box = useRef<HTMLInputElement>(null)
  const typed = useRef<string | null>(null)
  // set from elsewhere (a step, a button, a review): the next key replaces that too
  useLayoutEffect(() => {
    if (text === typed.current) return
    typed.current = null
    if (box.current?.matches(':focus')) box.current.select()
  }, [text])
  return (
    <input
      className="num"
      {...input}
      ref={box}
      inputMode={whole ? 'numeric' : 'decimal'}
      autoComplete="off"
      spellCheck={false}
      aria-invalid={bad || undefined}
      value={text}
      onChange={(e) => {
        const el = e.target
        if (price && el.value.includes(',')) {
          const at = el.selectionStart
          el.value = pricePoint(el.value)
          el.setSelectionRange(at, at)
        }
        typed.current = el.value
        onText(el.value)
      }}
      onFocus={(e) => e.target.select()}
      onMouseDown={(e) => {
        if (e.button !== 0) return
        e.preventDefault()
        e.currentTarget.focus()
        e.currentTarget.select()
      }}
      onKeyDown={(e) => {
        const step = e.key === 'ArrowUp' ? 1 : e.key === 'ArrowDown' ? -1 : undefined
        if (!step || !onStep || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return onKeyDown?.(e)
        e.preventDefault()
        onStep(step)
      }}
    />
  )
}

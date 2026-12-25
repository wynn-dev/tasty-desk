import { useLayoutEffect, useRef, type ComponentProps } from 'react'
import { stepPrice } from '@tasty-desk/core/orders'
import { priceText } from '@tasty-desk/core/orderWords'
import { parsePrice } from '@tasty-desk/core/typed'

/**
 * The box for every number. What it is worth is up to its owner, who reads the
 * text strictly (`plainNumber`): wrong text stays on screen, marked by `bad`,
 * and is never guessed at. It can be empty.
 * A click or a step takes the whole number, so typing replaces it and never
 * joins the two; ← and → put a cursor in it. ↑ and ↓ go one step, with Shift ten.
 * It is a text box: the wheel over it scrolls what it is in, never the number.
 */
export function NumberField({ text, onText, whole, bad, onStep, tick, from, onKeyDown, ...input }: Omit<ComponentProps<'input'>, 'value' | 'onChange' | 'type'> & {
  text: string
  onText: (text: string) => void
  whole?: boolean
  bad?: boolean
  /** ↑ and ↓: how many steps, 10 with Shift; below zero is down */
  onStep?: (steps: number) => void
  /** a price box, instead of `onStep`: the tick of its contract at a price. Text that is no price stays */
  tick?: (price: number) => number
  /** the price an empty box steps from; without one it stays empty */
  from?: number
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
        typed.current = e.target.value
        onText(e.target.value)
      }}
      onFocus={(e) => e.target.select()}
      onMouseDown={(e) => {
        if (e.button !== 0) return
        e.preventDefault()
        e.currentTarget.focus()
        e.currentTarget.select()
      }}
      onKeyDown={(e) => {
        const dir = e.key === 'ArrowUp' ? 1 : e.key === 'ArrowDown' ? -1 : undefined
        if (!dir || !(onStep || tick) || input.readOnly || e.metaKey || e.ctrlKey || e.altKey) return onKeyDown?.(e)
        e.preventDefault()
        const steps = e.shiftKey ? dir * 10 : dir
        const price = parsePrice(text) ?? from
        if (onStep) onStep(steps)
        else if (tick && price !== undefined && Number.isFinite(price)) onText(priceText(stepPrice(price, steps, tick)))
        // also when the number stayed, at its lowest: the next key replaces it
        e.currentTarget.select()
      }}
    />
  )
}

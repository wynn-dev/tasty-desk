// A box for a price: typed in, or set by a button beside it. It keeps the text
// as typed, comma too: `parsePrice` has to see it.
import type { One } from 'one'
import { useEffect, useRef, useState } from 'react'

interface Props {
  value: string
  onChange: (text: string) => void
  label: string
  testID: string
  disabled?: boolean
  placeholder?: string
  className?: string
  style?: One.CSSProperties
  onFocus?: () => void
  onBlur?: () => void
  /** the text can change by itself: called with the first touch, which has to stop it */
  onTouch?: () => void
  /** as a tap opens the field: what has to be in it by then */
  onOpen?: () => void
}

/** Until the field says that it has the keyboard, a tap on it counts for this long (ms). */
const ASKED = 1000
/** The box tapped last: of two taps before one render, only its field opens. */
let tapped: unknown
/** A field beside them that opens by itself was tapped: none of them does after it. */
export const tappedBeside = () => void (tapped = undefined)

/**
 * iOS draws the digits a program puts into a field at the system's size, beside
 * typed ones at ours. So a text that was not typed here gets a field of its own,
 * where all of it is drawn alike. It takes over the keyboard, if that was up.
 * A finger goes with the field it came down on: one whose text changes by itself
 * has something over it that stays, and that opens whichever field is there.
 * It opens once, when its text has settled: replaced in the moment the keyboard is
 * asked for, iOS tells of one without a height and leaves the sheet under it.
 */
export function PriceBox({ value, onChange, label, testID, disabled, placeholder, className = 'input', style, onFocus, onBlur, onTouch, onOpen }: Props) {
  const typed = useRef(value)
  const box = useRef(0)
  const field = useRef<HTMLInputElement | null>(null)
  const editing = useRef(false)
  const asked = useRef(-ASKED)
  const [on, setOn] = useState(false)
  const [taps, setTaps] = useState(0)
  if (typed.current !== value) {
    typed.current = value
    box.current++
  }
  useEffect(() => {
    if (!taps || tapped !== box) return
    asked.current = performance.now()
    field.current?.focus()
  }, [taps])
  return (
    <>
      <input
        key={box.current}
        ref={field}
        className={className}
        style={style}
        inputMode="decimal"
        disabled={disabled}
        value={value}
        placeholder={placeholder}
        aria-label={label}
        data-testid={testID}
        autoFocus={editing.current || performance.now() - asked.current < ASKED}
        onFocus={() => {
          editing.current = true
          setOn(true)
          onFocus?.()
        }}
        onBlur={() => {
          editing.current = false
          asked.current = -ASKED
          setOn(false)
          onBlur?.()
        }}
        onChange={(e) => {
          const text = (e.target as HTMLInputElement).value
          typed.current = text
          onChange(text)
        }}
      />
      {onTouch && !on ? (
        <div
          className="priceTap"
          aria-hidden
          data-testid={`${testID}-tap`}
          onPointerDown={onTouch}
          onClick={() => {
            tapped = box
            onTouch()
            onOpen?.()
            // after what these two wrote, which the store tells in a microtask
            queueMicrotask(() => setTaps((n) => n + 1))
          }}
        />
      ) : null}
    </>
  )
}

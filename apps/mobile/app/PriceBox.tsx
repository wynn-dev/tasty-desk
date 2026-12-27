// A box for a price: typed in, or set by a button beside it. It keeps the text
// as typed, comma too: `parsePrice` has to see it.
import type { One } from 'one'
import { useRef } from 'react'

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
}

/**
 * iOS draws the digits a program puts into a field at the system's size, beside
 * typed ones at ours. So a text that was not typed here gets a field of its own,
 * where all of it is drawn alike. It takes over the keyboard, if that was up.
 */
export function PriceBox({ value, onChange, label, testID, disabled, placeholder, className = 'input', style, onFocus, onBlur }: Props) {
  const typed = useRef(value)
  const box = useRef(0)
  const editing = useRef(false)
  if (typed.current !== value) {
    typed.current = value
    box.current++
  }
  return (
    <input
      key={box.current}
      className={className}
      style={style}
      inputMode="decimal"
      disabled={disabled}
      value={value}
      placeholder={placeholder}
      aria-label={label}
      data-testid={testID}
      autoFocus={editing.current}
      onFocus={() => {
        editing.current = true
        onFocus?.()
      }}
      onBlur={() => {
        editing.current = false
        onBlur?.()
      }}
      onChange={(e) => {
        const text = (e.target as HTMLInputElement).value
        typed.current = text
        onChange(text)
      }}
    />
  )
}

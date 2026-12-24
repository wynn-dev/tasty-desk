// Every button that sends, approves or confirms goes through here, and takes
// only a press that means it (lib/press.ts). Until it takes one it is off, and dim:
// iOS makes no click of a finger that went down on a button that was off, or that
// goes off under it. (Pointer events do not tell: after a double tap, the next
// press's click came with the finger-down of the one before.)
import type { One } from 'one'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { SEEN_MS } from '../lib/answers'
import { pressRule } from '../lib/press'
import { useVisible } from './visible'

/** `terms`: all that is answered. Other terms are seen anew. */
export function usePress(terms: string, on: boolean) {
  const rule = useRef(pressRule(() => performance.now())).current
  const [ready, setReady] = useState(false)
  useLayoutEffect(() => {
    if (!on) return
    rule.shown()
    const t = setTimeout(() => setReady(true), SEEN_MS)
    return () => {
      clearTimeout(t)
      rule.hidden()
      setReady(false)
    }
  }, [rule, terms, on])
  return { rule, ready }
}

interface Props {
  terms: string
  /** how many of the open sheets it stands on or under without being covered (`useVisible`) */
  sheets?: number
  className: string
  style?: One.CSSProperties
  disabled?: boolean
  children: ReactNode
  'data-testid': string
  'aria-label'?: string
  onAct: () => void
}

export function ActButton({ terms, sheets, onAct, style, ...button }: Props) {
  const on = useVisible(sheets) && !button.disabled
  const { rule, ready } = usePress(terms, on)
  return (
    <button
      {...button}
      type="button"
      disabled={!on || !ready}
      style={on && !ready ? { ...style, opacity: 0.55 } : style}
      onClick={() => rule.counts() && onAct()}
    />
  )
}

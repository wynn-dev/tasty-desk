// Every button that sends, approves or confirms goes through here, and takes
// only a press that means it (lib/press.ts). Dim until it takes one.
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
      style={on && !ready ? { ...style, opacity: 0.55 } : style}
      onPointerDown={rule.down}
      onPointerCancel={rule.cancelled}
      onClick={() => rule.counts() && onAct()}
    />
  )
}

// Every button that sends, approves or confirms goes through here, and takes
// only a press that means it (lib/press.ts). Until it takes one it is off, and dim:
// iOS makes no click of a finger that went down on a button that was off, or that
// goes off under it. (Timing the finger-down instead did not work: after a double
// tap, the next press that meant it was ignored.)
import type { One } from 'one'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { SEEN_MS } from '../lib/answers'
import { pressRule } from '../lib/press'
import { useStore } from '../lib/store'
import { windowShape } from './reserve'
import { useVisible } from './visible'

/** `terms`: all that is answered. Other terms are seen anew, and so are the same ones once the phone is folded or turned: the button stands elsewhere then. */
export function usePress(terms: string, on: boolean) {
  const rule = useRef(pressRule(() => performance.now())).current
  const [ready, setReady] = useState(false)
  const place = JSON.stringify(useStore(windowShape))
  useLayoutEffect(() => {
    if (!on) return
    rule.shown()
    const t = setTimeout(() => setReady(true), SEEN_MS)
    return () => {
      clearTimeout(t)
      rule.hidden()
      setReady(false)
    }
  }, [rule, terms, place, on])
  return { rule, ready }
}

interface Props {
  terms: string
  className: string
  style?: One.CSSProperties
  disabled?: boolean
  children: ReactNode
  'data-testid': string
  'aria-label'?: string
  onAct: () => void
}

export function ActButton({ terms, onAct, style, ...button }: Props) {
  const on = useVisible() && !button.disabled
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

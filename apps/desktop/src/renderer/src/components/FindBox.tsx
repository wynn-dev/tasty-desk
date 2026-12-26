import { useEffect, useRef } from 'react'

// Finding rows of a list as you type. ⌘F (Ctrl+F elsewhere) goes to the box of
// the panel in use; Esc clears it.

const boxes = new Set<HTMLInputElement>()
/** where the person last pressed or typed */
let last: Element | null = null
const panelOf = (el: Element | null | undefined) => el?.closest('[data-panel]')

/** The box of the panel that has the focus, else the one under the pointer, else the last one used, else the first on screen. */
function boxInUse(): HTMLInputElement | undefined {
  const seen = [...boxes].filter((b) => b.checkVisibility() && !b.closest('[inert]'))
  const inPanel = (at: Element | null | undefined) => (panelOf(at) ? seen.find((b) => panelOf(b) === panelOf(at)) : undefined)
  return inPanel(document.activeElement) ?? inPanel([...document.querySelectorAll('[data-panel] :hover')].at(-1)) ?? inPanel(last) ?? seen[0]
}

const MAC = /Mac/.test(navigator.userAgent)
const note = (e: Event) => void (e.target instanceof Element && (last = e.target))
function onKey(e: KeyboardEvent) {
  note(e)
  if (e.key.toLowerCase() !== 'f' || e.shiftKey || e.altKey || !(MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) return
  const box = boxInUse()
  if (!box) return
  e.preventDefault()
  box.focus()
  box.select()
}

/**
 * `found` of `of` is said while it filters; `more`: rows shown all the same,
 * and why (`moreWhy`); `onGo`: ↓ or Return goes on to what was found. The text is the panel's to keep, and is not saved.
 */
export function FindBox({ text, onText, label, found, of, more = 0, moreWhy, onGo }: { text: string; onText: (t: string) => void; label: string; found: number; of: number; more?: number; moreWhy?: string; onGo?: () => void }) {
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const box = input.current!
    if (!boxes.size) {
      window.addEventListener('keydown', onKey)
      window.addEventListener('pointerdown', note, true)
    }
    boxes.add(box)
    return () => {
      boxes.delete(box)
      if (boxes.size) return
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', note, true)
    }
  }, [])
  return (
    <span className={`find${text.trim() ? ' on' : ''}`}>
      <input
        ref={input}
        aria-label={label}
        title={`${label} (${MAC ? '⌘' : 'Ctrl+'}F)`}
        placeholder="Find"
        spellCheck={false}
        value={text}
        onChange={(e) => onText(e.target.value)}
        onKeyDown={(e) => {
          if (onGo && found && text.trim() && (e.key === 'ArrowDown' || e.key === 'Enter')) {
            e.preventDefault()
            onGo()
          }
          if (e.key !== 'Escape') return
          if (text) onText('')
          else e.currentTarget.blur()
        }}
      />
      <span className="found" role="status" title={more ? moreWhy : undefined}>
        {text.trim() && `${found} of ${of}${more ? ` +${more}` : ''}`}
      </span>
    </span>
  )
}

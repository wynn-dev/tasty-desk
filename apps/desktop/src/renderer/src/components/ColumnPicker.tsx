import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from './common'

export interface ColumnGroup<Id extends string> {
  /** none: the only group */
  label?: string
  columns: readonly { id: Id; name: string }[]
}

interface Props<Id extends string> {
  groups: readonly ColumnGroup<Id>[]
  chosen: readonly Id[]
  /** the ones that fit right now */
  visible: readonly Id[]
  /** how to see the ones that do not */
  hint?: string
  /** an icon among icons, where the word leaves no room for the rest */
  icon?: boolean
  /** `undefined`: back to the default columns */
  onChange: (ids: Id[] | undefined) => void
}

/** The Columns button of a table, and its menu: what the table shows. */
export function ColumnPicker<Id extends string>({ groups, chosen, visible, hint = 'Widen the panel to see them all', icon, onChange }: Props<Id>) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  // On the window, not in the panel, which clips it: below the button, above it, or wherever it fits.
  useLayoutEffect(() => {
    if (!open || !ref.current || !menu.current) return
    const b = ref.current.getBoundingClientRect()
    const { offsetHeight: h, offsetWidth: w, style } = menu.current
    const top = b.bottom + 4 + h <= innerHeight ? b.bottom + 4 : b.top - 4 - h >= 0 ? b.top - 4 - h : Math.max(4, innerHeight - 4 - h)
    style.top = `${top}px`
    style.left = `${Math.max(4, b.right - w)}px`
  }, [open])
  useEffect(() => {
    if (!open) return
    const outside = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && !menu.current?.contains(e.target as Node) && setOpen(false)
    const close = () => setOpen(false)
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    window.addEventListener('mousedown', outside)
    window.addEventListener('keydown', esc)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('mousedown', outside)
      window.removeEventListener('keydown', esc)
      window.removeEventListener('resize', close)
    }
  }, [open])
  const toggle = (id: Id) => onChange(chosen.includes(id) ? chosen.filter((c) => c !== id) : [...chosen, id])
  const hidden = chosen.filter((c) => !visible.includes(c)).length
  return (
    <div className="col-picker" ref={ref}>
      <button className={icon ? 'icon' : undefined} aria-label="Columns" title={icon ? 'Choose the columns' : undefined} onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        {icon ? <Icon name="columns" /> : 'Columns'}
      </button>
      {open && createPortal(
        <div className="col-menu" ref={menu}>
          {groups.map((g, i) => (
            <div key={i}>
              {g.label && <h4>{g.label}</h4>}
              {g.columns.map((c) => (
                <label key={c.id}>
                  <input type="checkbox" checked={chosen.includes(c.id)} onChange={() => toggle(c.id)} />
                  {c.name}
                  {chosen.includes(c.id) && !visible.includes(c.id) && <em>no room</em>}
                </label>
              ))}
            </div>
          ))}
          <footer>
            <span>{hidden ? hint : ''}</span>
            <button onClick={() => onChange(undefined)}>Reset</button>
          </footer>
        </div>,
        document.body
      )}
    </div>
  )
}

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CHAIN_COLUMNS, isFixedColumn, type ChainColumn, type ChainColumnId } from '@shared/options'
import { setChainColumns } from '../../store/chainColumns'

const GROUPS: { id: ChainColumn['group']; label: string }[] = [
  { id: 'market', label: 'Price and volatility' },
  { id: 'greeks', label: 'Greeks' },
  { id: 'activity', label: 'Activity' }
]
/** Listed from the strike outwards, as they stand in the chain. */
const LISTED = CHAIN_COLUMNS.filter((c) => !isFixedColumn(c.id)).reverse()

/** `visible`: the columns that fit right now. */
export function ColumnPicker({ chosen, visible }: { chosen: readonly ChainColumnId[]; visible: readonly ChainColumnId[] }) {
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
  const toggle = (id: ChainColumnId) => setChainColumns(chosen.includes(id) ? chosen.filter((c) => c !== id) : [...chosen, id])
  const hidden = chosen.filter((c) => !visible.includes(c)).length
  return (
    <div className="col-picker" ref={ref}>
      <button onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        Columns
      </button>
      {open && createPortal(
        <div className="col-menu" ref={menu}>
          {GROUPS.map((g) => (
            <div key={g.id}>
              <h4>{g.label}</h4>
              {LISTED.filter((c) => c.group === g.id).map((c) => (
                <label key={c.id}>
                  <input type="checkbox" checked={chosen.includes(c.id)} onChange={() => toggle(c.id)} />
                  {c.name}
                  {chosen.includes(c.id) && !visible.includes(c.id) && <em>no room</em>}
                </label>
              ))}
            </div>
          ))}
          <footer>
            <span>{hidden ? 'Widen the panel to see them all' : ''}</span>
            <button onClick={() => setChainColumns(undefined)}>Reset</button>
          </footer>
        </div>,
        document.body
      )}
    </div>
  )
}

// Column picker. Bid and ask always show; of the rest, the chain shows the
// chosen ones that fit, those chosen last first, and this says which.
import { CHAIN_COLUMNS, DEFAULT_CHAIN_COLUMNS, isFixedColumn, type ChainColumn, type ChainColumnId } from '@tasty-desk/core/options'
import { chosenColumns, toggleColumn } from '../../lib/chain'
import { haptic } from '../../lib/haptics'
import { settings } from '../../lib/state'
import { useStore } from '../../lib/store'
import { pt } from '../../lib/textScale'
import { TallSheet } from '../SheetBody'

const GROUPS: { id: ChainColumn['group']; label: string }[] = [
  { id: 'market', label: 'Prices and volatility' },
  { id: 'greeks', label: 'Greeks' },
  { id: 'activity', label: 'Activity' }
]

export function ColumnPicker({ open, onOpenChange, shown }: { open: boolean; onOpenChange: (v: boolean) => void; shown: readonly ChainColumnId[] }) {
  const chosen = chosenColumns(useStore(settings, (s) => s.chainColumns))
  const waits = chosen.some((id) => !shown.includes(id))
  const set = (ids: readonly ChainColumnId[]) => {
    haptic.select()
    settings.set((s) => ({ ...s, chainColumns: ids }))
  }
  return (
    <TallSheet
      open={open}
      title="Chain columns"
      share={0.62}
      onClose={() => onOpenChange(false)}
      testID="column-picker"
      closeID="columns-close"
      actions={
        <button type="button" className="iconBtn" onClick={() => set(DEFAULT_CHAIN_COLUMNS)} data-testid="columns-reset">
          RESET
        </button>
      }
      top={
        <span className="muted" style={{ fontSize: pt(12), padding: '0 14px 8px' }} data-testid="columns-shown">
          Bid and ask always show{shown.length > 2 ? ', now with the filled ones' : ''}.{waits ? ' The outlined ones wait for a wider chain; the one you choose last shows first.' : ''}
        </span>
      }
    >
      {GROUPS.map((g) => (
        <div key={g.id} className="col" style={{ padding: '8px 14px', gap: 8 }}>
          <span className="lbl">{g.label}</span>
          <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
            {CHAIN_COLUMNS.filter((c) => c.group === g.id && !isFixedColumn(c.id)).map((c) => {
              const on = chosen.includes(c.id)
              const shows = shown.includes(c.id)
              return (
                <button
                  key={c.id}
                  type="button"
                  className={on ? (shows ? 'chip chipFull' : 'chip chipWait') : 'chip'}
                  style={{ minHeight: 36, height: 'auto' }}
                  data-testid={`column-${c.id}`}
                  aria-pressed={on}
                  aria-label={on && !shows ? `${c.name}, no room now` : c.name}
                  onClick={() => set(toggleColumn(chosen, c.id))}
                >
                  {c.name}
                </button>
              )
            })}
          </div>
        </div>
      ))}
    </TallSheet>
  )
}

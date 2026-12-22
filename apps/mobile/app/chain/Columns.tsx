// Column picker. Bid and ask always show; of the rest, the chain shows the
// chosen ones that fit and drops the least important first when it gets narrow.
import { CHAIN_COLUMNS, DEFAULT_CHAIN_COLUMNS, isFixedColumn, normalizeChainColumns, type ChainColumn, type ChainColumnId } from '@tasty-desk/core/options'
import * as UI from 'one/ui'
import { haptic } from '../../lib/haptics'
import { settings } from '../../lib/state'
import { useStore } from '../../lib/store'
import { pt } from '../../lib/textScale'

const GROUPS: { id: ChainColumn['group']; label: string }[] = [
  { id: 'market', label: 'Prices and volatility' },
  { id: 'greeks', label: 'Greeks' },
  { id: 'activity', label: 'Activity' }
]

export function ColumnPicker({ open, onOpenChange, shown }: { open: boolean; onOpenChange: (v: boolean) => void; shown: readonly ChainColumnId[] }) {
  const chosen = normalizeChainColumns(useStore(settings, (s) => s.chainColumns))
  const set = (ids: readonly ChainColumnId[]) => {
    haptic.select()
    settings.set((s) => ({ ...s, chainColumns: normalizeChainColumns(ids) }))
  }
  return (
    <UI.Sheet.Root open={open} onOpenChange={onOpenChange} snapPoints={[0.62]}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <div className="td sheetBody" style={{ height: 420 }} data-testid="column-picker">
            <div className="row" style={{ padding: '8px 8px 4px 14px', gap: 8 }}>
              <span className="strong" style={{ fontSize: pt(15) }}>
                Chain columns
              </span>
              <span className="grow" />
              <button type="button" className="iconBtn" onClick={() => set(DEFAULT_CHAIN_COLUMNS)} data-testid="columns-reset">
                RESET
              </button>
              <button type="button" className="iconBtn accent" onClick={() => onOpenChange(false)} data-testid="columns-close">
                DONE
              </button>
            </div>
            <span className="muted" style={{ fontSize: pt(12), padding: '0 14px 6px' }}>
              Bid and ask always show. The rest show when there is room; a dash marks one that does not fit now.
            </span>
            {GROUPS.map((g) => (
              <div key={g.id} className="col" style={{ padding: '8px 14px', gap: 8 }}>
                <span className="lbl">{g.label}</span>
                <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                  {CHAIN_COLUMNS.filter((c) => c.group === g.id && !isFixedColumn(c.id)).map((c) => {
                    const on = chosen.includes(c.id)
                    return (
                      <button
                        key={c.id}
                        type="button"
                        className={on ? 'chip chipOn' : 'chip'}
                        style={{ height: 36 }}
                        data-testid={`column-${c.id}`}
                        aria-pressed={on}
                        onClick={() => set(on ? chosen.filter((x) => x !== c.id) : [...chosen, c.id])}
                      >
                        {c.name}
                        {on && !shown.includes(c.id) ? ' –' : ''}
                      </button>
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

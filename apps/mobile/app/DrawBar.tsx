// The bar while drawing: the tools, and once something is drawn or tapped, what
// can be done with it. It stands where the symbol and Trade are otherwise
// (lib/barTakes.ts), as wide and as high as they were.
import type { DrawingType } from '@tasty-desk/charts'
import * as UI from 'one/ui'
import { TOOL_LABEL } from '../lib/chartWords'
import { TOOL_GROUPS, TOOL_ICON } from '../lib/drawTools'
import { Sign, type SignName } from './Sign'

interface Undo {
  canUndo: boolean
  onUndo: () => void
}

const Tool = ({ icon, label, on, disabled, testID, onClick }: { icon: SignName; label: string; on?: boolean; disabled?: boolean; testID: string; onClick: () => void }) => (
  <button type="button" className="drawTool" aria-label={label} aria-pressed={on} disabled={disabled} data-testid={testID} onClick={onClick}>
    <span className={on ? 'drawDisc drawDiscOn' : 'drawDisc'}>
      <Sign name={icon} size={17} tone={on ? 'ink' : 'text'} />
    </span>
  </button>
)

const UndoButton = ({ canUndo, onUndo }: Undo) => <Tool icon="arrow.uturn.backward" label="Undo" disabled={!canUndo} testID="draw-undo" onClick={onUndo} />

/** `onClear`: there is something to clear. */
export function DrawTools({ slots, tool, onTool, onClear, ...undo }: Undo & { slots: readonly DrawingType[]; tool: DrawingType | null; onTool: (t: DrawingType) => void; onClear?: () => void }) {
  return (
    <div className="barRow drawRow" data-testid="draw-tools">
      {slots.map((t) => (
        <Tool key={t} icon={TOOL_ICON[t]} label={TOOL_LABEL[t]} on={t === tool} testID={`draw-${t}`} onClick={() => onTool(t)} />
      ))}
      <UI.Menu.Root>
        <UI.Menu.Trigger className="drawTool" aria-label="All drawing tools" data-testid="draw-more">
          <span className="drawDisc">
            <Sign name="ellipsis" size={17} />
          </span>
        </UI.Menu.Trigger>
        <UI.Menu.Popup>
          {TOOL_GROUPS.map(({ name, tools: [only, ...others] }) =>
            others.length ? (
              <UI.Menu.SubmenuRoot key={name}>
                <UI.Menu.SubmenuTrigger>{name}</UI.Menu.SubmenuTrigger>
                <UI.Menu.Popup>
                  {[only!, ...others].map((t) => (
                    <Choice key={t} tool={t} onTool={onTool} />
                  ))}
                </UI.Menu.Popup>
              </UI.Menu.SubmenuRoot>
            ) : (
              <Choice key={name} tool={only!} onTool={onTool} />
            )
          )}
          {onClear ? (
            <UI.Menu.Item destructive onClick={onClear} data-testid="draw-clear">
              <UI.Menu.ItemIcon ios={{ name: 'trash' }} />
              Clear all
            </UI.Menu.Item>
          ) : null}
        </UI.Menu.Popup>
      </UI.Menu.Root>
      <UndoButton {...undo} />
    </div>
  )
}

const Choice = ({ tool, onTool }: { tool: DrawingType; onTool: (t: DrawingType) => void }) => (
  <UI.Menu.Item onClick={() => onTool(tool)}>
    <UI.Menu.ItemIcon ios={{ name: TOOL_ICON[tool] }} />
    {TOOL_LABEL[tool]}
  </UI.Menu.Item>
)

/** For the drawing in hand. `onEdit`: it has words. */
export function DrawingInHand({ type, onEdit, onDelete, onDone, ...undo }: Undo & { type: DrawingType; onEdit?: () => void; onDelete: () => void; onDone: () => void }) {
  return (
    <div className="barRow drawRow" data-testid="drawing-selected">
      <UndoButton {...undo} />
      <button type="button" className="drawWord" aria-label={`Delete ${TOOL_LABEL[type]}`} data-testid="drawing-remove" onClick={onDelete}>
        <span className="down">Delete</span>
      </button>
      {onEdit ? (
        <button type="button" className="drawWord" data-testid="note-edit" onClick={onEdit}>
          Edit text
        </button>
      ) : null}
      <span className="grow" />
      <button type="button" className="barTrade" style={{ width: 72 }} data-testid="drawing-done" onClick={onDone}>
        Done
      </button>
    </div>
  )
}

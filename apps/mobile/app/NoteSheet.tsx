// Write or change a note. Every letter is on the chart, and saved, as it is typed.
import type { Drawing } from '@tasty-desk/charts'
import * as UI from 'one/ui'
import { useState } from 'react'
import { SheetBody, SheetTitle } from './SheetBody'

/** what the engine writes on a note until it has words */
const NEW_NOTE = 'Note'

export function NoteSheet({ note, onText, onRemove, onClose }: { note: Drawing; onText: (text: string) => void; onRemove: () => void; onClose: () => void }) {
  // the placeholder a new note is drawn with is not text to edit
  const [text, setText] = useState(note.text === NEW_NOTE ? '' : (note.text ?? ''))
  return (
    <UI.Sheet.Root open onOpenChange={(o) => !o && onClose()}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <SheetBody testID="note-sheet" style={{ padding: 16, gap: 12 }}>
            <SheetTitle>Note</SheetTitle>
            <input
              className="input"
              data-testid="note-text"
              aria-label="Note"
              placeholder="What to remember here"
              autoFocus
              maxLength={200}
              value={text}
              onChange={(e) => {
                const t = (e.target as HTMLInputElement).value
                setText(t)
                onText(t.trim() || NEW_NOTE)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') onClose()
              }}
            />
            <div className="row" style={{ gap: 10 }}>
              <button type="button" className="btn btnDanger" style={{ flex: 1, minHeight: 48 }} data-testid="note-remove" onClick={onRemove}>
                Remove
              </button>
              <button type="button" className="btn btnPrimary" style={{ flex: 2, minHeight: 48 }} data-testid="note-done" onClick={onClose}>
                Done
              </button>
            </div>
          </SheetBody>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

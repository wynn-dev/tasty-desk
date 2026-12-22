// Editing a watchlist: one state, and what the pane shows for it. Where the
// rows are edited, in the pane or in a sheet, follows from the width alone.

/** `rows`: the rows are being edited; `lists`: only the lists' own buttons are out. */
export type EditMode = 'off' | 'lists' | 'rows'

/** `edit`: EDIT, "Edit rows" or a long press; `list`: another list was chosen; `sheetDone` and `done`: DONE in the sheet and in the pane; `locked`: the server is away. */
export type EditAction = 'edit' | 'list' | 'sheetDone' | 'done' | 'locked'

export function editNext(mode: EditMode, action: EditAction): EditMode {
  if (action === 'edit') return 'rows'
  if (action === 'list') return mode === 'off' ? 'off' : 'rows'
  if (action === 'sheetDone') return mode === 'rows' ? 'lists' : mode
  return 'off'
}

export interface EditView {
  /** where the rows are edited; nowhere while the list has none */
  editor: 'pane' | 'sheet' | null
  /** what the button in the pane's head does */
  head: 'edit' | 'done'
  /** New list, Rename and Delete list */
  lists: boolean
  /** "Edit rows", beside them; an empty list has none */
  again: boolean
}

/** `rows`: how many the list has; `fits`: their names stand whole in the pane; `covered`: another sheet is open, and none opens over it. */
export function editView(mode: EditMode, rows: number, fits: boolean, covered: boolean): EditView {
  return {
    editor: mode !== 'rows' || !rows ? null : fits ? 'pane' : covered ? null : 'sheet',
    head: mode === 'off' ? 'edit' : 'done',
    lists: mode !== 'off',
    again: mode === 'lists' && rows > 0
  }
}

/** Follows edits being saved: a refused one says why, and only an edit made after that takes it back. */
export function followEdits(refused: (why: string) => void, saved: () => void): (edit: Promise<void>) => void {
  let refusals = 0
  return (edit) => {
    const before = refusals
    edit.then(
      () => {
        if (before === refusals) saved()
      },
      (e: Error) => {
        refusals++
        refused(e.message)
      }
    )
  }
}

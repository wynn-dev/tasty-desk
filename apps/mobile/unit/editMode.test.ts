import { describe, expect, it } from 'vitest'
import { editNext, editView, followEdits, type EditAction, type EditMode } from '../lib/editMode'

const NEXT: Record<EditMode, Record<EditAction, EditMode>> = {
  off: { edit: 'rows', list: 'off', sheetDone: 'off', done: 'off', locked: 'off' },
  lists: { edit: 'rows', list: 'rows', sheetDone: 'lists', done: 'off', locked: 'off' },
  rows: { edit: 'rows', list: 'rows', sheetDone: 'lists', done: 'off', locked: 'off' }
}

/** What a person can tap for each state, as Watchlist.tsx draws it. */
function ways(mode: EditMode, fits: boolean): EditAction[] {
  const v = editView(mode, 2, fits, false)
  // the sheet covers the pane: only its own DONE is in reach
  if (v.editor === 'sheet') return ['sheetDone']
  return [v.head, ...(v.again ? (['edit'] as const) : [])]
}

describe('editing a watchlist', () => {
  for (const mode of Object.keys(NEXT) as EditMode[])
    for (const action of Object.keys(NEXT[mode]) as EditAction[])
      for (const fits of [true, false])
        it(`${mode}, ${action}, ${fits ? 'wide' : 'narrow'}: there is a way on, and back to the rows`, () => {
          const to = editNext(mode, action)
          expect(to).toBe(NEXT[mode][action])
          // the rows are always drawn when they are being edited
          expect(editView(to, 2, fits, false).editor).toBe(to !== 'rows' ? null : fits ? 'pane' : 'sheet')
          // every button leads somewhere else
          expect(ways(to, fits).length).toBeGreaterThan(0)
          for (const way of ways(to, fits)) expect(editNext(to, way)).not.toBe(to)
          // and from anywhere the rows and the way out are in reach by what is on the screen
          const reach = new Set([to])
          for (const m of reach) for (const way of ways(m, fits)) reach.add(editNext(m, way))
          expect([...reach].sort()).toEqual(expect.arrayContaining(['off', 'rows']))
        })

  it('opens no sheet over another, and the rows once that is closed', () => {
    expect(editView('rows', 2, false, true)).toEqual({ editor: null, head: 'done', lists: true, again: false })
    expect(editView('rows', 2, false, false).editor).toBe('sheet')
    expect(editView('rows', 2, true, true).editor).toBe('pane')
  })

  it('offers no rows to edit where the list has none', () => {
    expect(editView('lists', 1, false, false).again).toBe(true)
    // EDIT on an empty list, or its last symbol just removed: no "Drag to reorder", in the pane or in a sheet
    for (const mode of ['lists', 'rows'] as const)
      for (const fits of [true, false]) expect(editView(mode, 0, fits, false)).toEqual({ editor: null, head: 'done', lists: true, again: false })
  })
})

describe('why an edit was not saved', () => {
  const later = () => {
    let done!: () => void
    let fail!: (e: Error) => void
    return { edit: new Promise<void>((a, b) => ((done = a), (fail = b))), done: () => done(), fail: (why: string) => fail(new Error(why)) }
  }
  const settle = () => new Promise((r) => setTimeout(r))
  it('stays when an edit made before it is saved, and goes with one made after', async () => {
    let why: string | null = null
    const follow = followEdits((w) => (why = w), () => (why = null))
    const [a, b, c] = [later(), later(), later()]
    follow(a.edit)
    follow(b.edit)
    a.fail('disk full')
    await settle()
    expect(why).toBe('disk full')
    b.done()
    await settle()
    expect(why).toBe('disk full')
    follow(c.edit)
    c.done()
    await settle()
    expect(why).toBe(null)
  })
})

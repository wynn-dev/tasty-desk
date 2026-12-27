import type { Watchlist } from '@tasty-desk/core/types'
import { iOS } from 'one/ios'
import * as UI from 'one/ui'
import { useState } from 'react'
import { haptic } from '../lib/haptics'
import { createList, deleteList, listNameError, renameList } from '../lib/lists'
import { conn } from '../lib/conn'
import { useStore } from '../lib/store'
import { EnvTag } from './bits'
import { useDark } from './theme'
import { ui } from '../lib/state'
import { pt } from '../lib/textScale'
import { SheetBody, SheetTitle } from './SheetBody'

const follow = (watchlist: string) => ui.set((s) => ({ ...s, watchlist }))

/** The sheet that is open, on the list it was opened for. */
export type ListSheetOf = { kind: 'new' } | { kind: 'rename' | 'delete'; list: Watchlist }

export function ManageLists({ lists, current, locked, onOpen, onSwitch }: {
  lists: Watchlist[]
  current?: Watchlist
  locked: boolean
  onOpen: (sheet: ListSheetOf) => void
  onSwitch: () => void
}) {
  const dark = useDark()
  const env = useStore(conn, c => c.status?.env)
  const title = current?.name ?? 'Lists'
  return (
    <div className={dark ? 'td bare listTitle' : 'td td-light bare listTitle'}>
      <UI.Menu.Root>
        <UI.Menu.Trigger className="listMenu" aria-label={title} data-testid="list-menu">
          <span className="title">{title}</span>
          <iOS.Image systemName="chevron.down" swiftStyle={{ width: 14, height: 14, fontSize: 13, foregroundStyle: dark ? '#9a9a9e' : '#66666a' }} />
        </UI.Menu.Trigger>
        <UI.Menu.Popup>
          <UI.Menu.RadioGroup value={current?.name ?? ''} onValueChange={(name: string) => {
            if (name !== current?.name) {
              onSwitch()
              follow(name)
              haptic.select()
            }
          }}>
            {lists.map(({ name }) => <UI.Menu.RadioItem key={name} value={name}>{name}</UI.Menu.RadioItem>)}
          </UI.Menu.RadioGroup>
          <UI.Menu.Separator />
          <UI.Menu.Item disabled={locked} onClick={() => onOpen({ kind: 'new' })}>
            <UI.Menu.ItemIcon ios={{ name: 'plus' }} />New list
          </UI.Menu.Item>
          <UI.Menu.Item disabled={locked || !current} onClick={() => current && onOpen({ kind: 'rename', list: current })}>
            <UI.Menu.ItemIcon ios={{ name: 'pencil' }} />Rename
          </UI.Menu.Item>
          <UI.Menu.Item destructive disabled={locked || !current} onClick={() => current && onOpen({ kind: 'delete', list: current })}>
            <UI.Menu.ItemIcon ios={{ name: 'trash' }} />Delete
          </UI.Menu.Item>
        </UI.Menu.Popup>
      </UI.Menu.Root>
      {env && env !== 'production' ? <EnvTag env={env} /> : null}
    </div>
  )
}

export function ListSheet({ sheet, lists, onClose }: { sheet: ListSheetOf | null; lists: Watchlist[]; onClose: () => void }) {
  if (!sheet) return null
  if (sheet.kind === 'delete') return <DeleteSheet list={sheet.list} onClose={onClose} />
  return <NameSheet lists={lists} from={sheet.kind === 'rename' ? sheet.list.name : undefined} onClose={onClose} />
}

/** Runs one edit from a sheet: closes when saved, else stays open with the reason. */
function useEdit(onClose: () => void) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = async (edit: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await edit()
      haptic.success()
      onClose()
    } catch (e) {
      haptic.error()
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return { busy, error, setError, run }
}

function NameSheet({ lists, from, onClose }: { lists: Watchlist[]; from?: string; onClose: () => void }) {
  const [name, setName] = useState(from ?? '')
  const { busy, error, setError, run } = useEdit(onClose)
  const save = () => {
    const to = name.trim()
    if (to === from) return onClose()
    const why = listNameError(lists, to, from)
    if (why) return setError(why)
    void run(async () => {
      const before = ui.get().watchlist
      const saved = from === undefined ? createList(to) : renameList(from, to)
      // the list is shown under its new name at once: stay on it
      follow(to)
      await saved.catch((e: unknown) => {
        if (ui.get().watchlist === to) follow(before)
        throw e
      })
    })
  }
  return (
    <UI.Sheet.Root open onOpenChange={(o) => !o && !busy && onClose()}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <SheetBody testID="list-name-sheet" style={{ padding: 16, gap: 12 }}>
            <SheetTitle>{from === undefined ? 'New list' : `Rename ${from}`}</SheetTitle>
            <input
              className="input"
              data-testid="list-name"
              aria-label="List name"
              placeholder="Name"
              autoCorrect="off"
              autoFocus
              maxLength={64}
              value={name}
              onChange={(e) => {
                setName((e.target as HTMLInputElement).value)
                setError(null)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !busy) save()
              }}
            />
            {error ? <span className="down" data-testid="list-error">{error}</span> : null}
            <div className="row" style={{ gap: 10 }}>
              <button type="button" className="btn" style={{ flex: 1, minHeight: 48 }} disabled={busy} onClick={onClose}>
                Cancel
              </button>
              <button type="button" className="btn btnPrimary" style={{ flex: 2, minHeight: 48 }} disabled={busy || !name.trim()} data-testid="list-save" onClick={save}>
                {busy ? 'Saving…' : from === undefined ? 'Create' : 'Rename'}
              </button>
            </div>
          </SheetBody>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

function DeleteSheet({ list, onClose }: { list: Watchlist; onClose: () => void }) {
  const { busy, error, run } = useEdit(onClose)
  const n = list.items.length
  return (
    <UI.Sheet.Root open onOpenChange={(o) => !o && !busy && onClose()}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <SheetBody testID="list-delete-sheet" style={{ padding: 16, gap: 12 }}>
            <SheetTitle>Delete list</SheetTitle>
            <span className="strong">
              Delete {list.name}
              {n ? ` and its ${n} ${n === 1 ? 'symbol' : 'symbols'}` : ''}?
            </span>
            <span className="muted" style={{ fontSize: pt(12) }}>
              It goes from every device on this server. Positions and orders stay as they are.
            </span>
            {error ? <span className="down" data-testid="list-error">{error}</span> : null}
            <div className="row" style={{ gap: 10 }}>
              <button type="button" className="btn" style={{ flex: 1, minHeight: 48 }} disabled={busy} onClick={onClose}>
                Keep it
              </button>
              <button
                type="button"
                className="btn btnDanger"
                style={{ flex: 1, minHeight: 48 }}
                disabled={busy}
                data-testid="list-delete-confirm"
                onClick={() => void run(() => deleteList(list.name))}
              >
                {busy ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          </SheetBody>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

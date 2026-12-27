// Drawing on one chart: the tools in the bar, the drawing in hand, notes, undo
// and clearing. The drawings are kept per symbol on the server (lib/drawings.ts).
import type { ChartEngine, Drawing, DrawingType } from '@tasty-desk/charts'
import { iOS } from 'one/ios'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useBarTake } from '../lib/barTakes'
import { bindDrawings } from '../lib/drawings'
import { lastTool, toolSlots, usedTool } from '../lib/drawTools'
import { haptic } from '../lib/haptics'
import { DrawingInHand, DrawTools } from './DrawBar'
import { NoteSheet } from './NoteSheet'

/** `title`: what the symbol is called. `refuse`: says why something did not happen. */
export function useDrawing(engine: ChartEngine, symbol: string, title: string, shown: boolean, refuse: (why: string) => void) {
  const [on, setOn] = useState(false)
  const [tool, setTool] = useState<DrawingType | null>(null)
  const [slots, setSlots] = useState<readonly DrawingType[]>(() => toolSlots(lastTool()))
  const [selected, setSelected] = useState<Drawing | null>(null)
  const [note, setNote] = useState<{ drawing: Drawing; fresh: boolean } | null>(null)
  const [canUndo, setCanUndo] = useState(false)
  const [some, setSome] = useState(false)

  const find = (id: string | null) => engine.getDrawings().find((d) => d.id === id) ?? null
  const look = () => {
    setCanUndo(engine.canUndo)
    setSome(engine.getDrawings().length > 0)
  }
  const write = (id: string | null, fresh = false) => {
    const drawing = find(id)
    if (drawing?.type === 'text') setNote({ drawing, fresh })
  }

  const saved = useRef<ReturnType<typeof bindDrawings> | null>(null)
  useEffect(() => {
    const bound = bindDrawings(engine, symbol, (why) => {
      haptic.error()
      refuse(why)
    })
    saved.current = bound
    setSelected(null)
    look()
    return () => {
      bound.stop()
      saved.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, symbol])

  // nothing is armed while a drawing is in hand: a tap beside it lets go of it first
  const armed = on && !selected ? tool : null
  useEffect(() => engine.setDrawingTool(armed, false), [engine, armed])

  const pick = (t: DrawingType) => {
    haptic.select()
    // the one in hand again: put away, to move the chart
    if (t === tool) return setTool(null)
    setTool(t)
    usedTool(t)
    if (!slots.includes(t)) setSlots(toolSlots(t))
  }
  const undo = () => {
    if (engine.undo()) haptic.warn()
    look()
  }
  const end = () => {
    engine.select(null)
    setSelected(null)
    setOn(false)
  }
  const remove = (id: string) => {
    haptic.tap()
    engine.removeDrawing(id)
    setSelected(null)
  }
  /** They go from every device. The tap that opened it, made twice, answers nothing. */
  async function clear() {
    const asked = engine.getDrawings().map((d) => d.id)
    const since = Date.now()
    const [answer] = await iOS.presentAlert({
      title: asked.length === 1 ? `Remove the drawing on ${title}?` : `Remove all ${asked.length} drawings on ${title}?`,
      message: 'This also removes them from every other device on this server.',
      actions: [
        { id: 'keep', label: 'Keep', role: 'cancel' },
        { id: 'remove', label: 'Remove', role: 'destructive' }
      ]
    })
    if (answer !== 'remove' || Date.now() - since <= 500) return
    haptic.tap()
    // one that came from another device meanwhile was not asked about
    engine.clearDrawings(asked)
    setSelected(null)
  }

  useBarTake(
    'drawing',
    useMemo(
      () =>
        !shown ? null : selected ? (
          <DrawingInHand type={selected.type} canUndo={canUndo} onUndo={undo} onEdit={selected.type === 'text' ? () => write(selected.id) : undefined} onDelete={() => remove(selected.id)} onDone={end} />
        ) : on ? (
          <DrawTools slots={slots} tool={tool} canUndo={canUndo} onTool={pick} onUndo={undo} onClear={some ? () => void clear() : undefined} />
        ) : null,
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [engine, title, shown, on, tool, slots, selected, canUndo, some]
    )
  )

  return {
    on: on || !!selected,
    armed,
    selected,
    /** the toolbar's button: the tools, or done with them */
    toggle() {
      haptic.select()
      if (on || selected) return end()
      const first = lastTool()
      setSlots(toolSlots(first))
      setTool(first)
      setOn(true)
    },
    remove,
    look,
    changed() {
      saved.current?.save()
      look()
    },
    select(id: string | null) {
      setSelected(find(id))
      look()
    },
    write,
    /** drawn: a new note asks for its words */
    done(type: DrawingType) {
      haptic.tap('light')
      if (type === 'text') write(engine.selectedDrawing, true)
    },
    sheet: note ? (
      <NoteSheet
        note={note.drawing}
        onText={(text) => engine.updateDrawing(note.drawing.id, { text }, { sameStep: note.fresh })}
        onRemove={() => {
          remove(note.drawing.id)
          setNote(null)
        }}
        onClose={() => setNote(null)}
      />
    ) : null
  }
}

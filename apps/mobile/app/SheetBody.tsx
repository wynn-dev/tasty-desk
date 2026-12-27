// Sheets. The content is in the app's own light or dark: a sheet stands
// outside the desk, so it takes nothing from it. Its first lines go beside
// the housing or clock where the sheet, or the keyboard under it, reaches them.
import { One, useKeyboardValues } from 'one'
import * as UI from 'one/ui'
import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { cover, type OpenSheet } from '../lib/answers'
import { sheetFills, sheetRoom, sheetSpace } from '../lib/layout'
import { useStore } from '../lib/store'
import { auditing, inSheets, layoutOverride } from '../lib/testing'
import { pt } from '../lib/textScale'
import { windowShape } from './reserve'
import { useSize } from './size'
import { useDark } from './theme'
import { InSheet } from './visible'

/** a sheet's title is a heading, with a heading's margins */
const PLAIN = { margin: 0, padding: 0, display: 'flex', alignItems: 'center' } as const

function useKeyboardHeight(): number {
  const { height, visible } = useKeyboardValues()
  const [up, setUp] = useState(() => (visible.get() ? height.get() : 0))
  useEffect(() => {
    const show = One.Keyboard.onEvent('keyboardWillShow', (e) => setUp(Math.round(e.endCoordinates.height)))
    const hide = One.Keyboard.onEvent('keyboardWillHide', () => setUp(0))
    return () => {
      show()
      hide()
    }
  }, [])
  return up
}

/** `tall`: a TallSheet's, whose own parts take the room below; any other sheet is as tall as its content. `open`: a closed TallSheet can still have its body. `sheet`: whoever asks about it from outside made it. */
export function SheetBody({ testID, style, tall, open = true, sheet, children }: { testID?: string; style?: One.CSSProperties; tall?: boolean; open?: boolean; sheet?: OpenSheet; children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null)
  const { h } = useSize(ref)
  const from = useContext(InSheet)
  const self = useMemo<OpenSheet>(() => sheet ?? { from }, [sheet, from])
  useEffect(() => (open ? cover(self) : undefined), [open, self])
  const shape = useStore(windowShape)
  const keyboard = useKeyboardHeight()
  const clear = shape && h ? sheetSpace(shape, h, keyboard) : { left: 0, right: 0, deep: 0, foot: 0 }
  const fills = shape && sheetFills(shape)
  // a test reads a forced pose at that pose's width, as a page is (app/reserve.ts): the sheet itself is no wider than the simulator
  const posed = useStore(layoutOverride)
  const wide = useStore(auditing) && !!posed
  const pad = typeof style?.padding === 'number' ? style.padding : 0
  const own = fills
    ? {
        height: shape.height,
        maxHeight: 'none',
        ...(wide ? { width: shape.width, flex: 'none' } : {}),
        paddingLeft: pad + clear.left,
        paddingRight: pad + clear.right,
        ...(tall ? { '--end': `${Math.max(clear.foot, keyboard)}px` } : { overflowY: 'auto' as const, paddingBottom: pad + Math.max(clear.foot, keyboard) })
      }
    : tall
      ? { '--left': `${clear.left}px`, '--right': `${clear.right}px`, '--deep': `${clear.deep}px`, '--end': `${Math.max(clear.foot, keyboard)}px` }
      : { paddingLeft: pad + clear.left, paddingRight: pad + clear.right, paddingBottom: pad + clear.foot }
  return (
    <div ref={ref} className={useDark() ? 'td sheetBody' : 'td td-light sheetBody'} style={{ ...style, ...own }} data-testid={testID} data-audit={open ? undefined : 'skip'}>
      <InSheet.Provider value={self}>{children}</InSheet.Provider>
      {inSheets.controls ? <inSheets.controls sheet={self} /> : null}
    </div>
  )
}

/** The name of a sheet that is as tall as its content. */
export function SheetTitle({ children }: { children: ReactNode }) {
  return (
    <UI.Sheet.Title style={PLAIN}>
      <span className="lbl">{children}</span>
    </UI.Sheet.Title>
  )
}

/**
 * A sheet with more in it than it shows: `share` of the window's height, but
 * never up into the clock or housing. Name and Done stay, `top` with them, the
 * rest scrolls.
 */
export function TallSheet({
  open,
  title,
  share,
  onClose,
  actions,
  top,
  testID,
  closeID,
  children
}: {
  open: boolean
  title: string
  share: number
  onClose: () => void
  actions?: ReactNode
  top?: ReactNode
  testID?: string
  closeID?: string
  children: ReactNode
}) {
  const shape = useStore(windowShape)
  const height = !shape ? 460 : sheetFills(shape) ? shape.height : Math.round(Math.min(760, shape.height * share, sheetRoom(shape)))
  return (
    <UI.Sheet.Root open={open} onOpenChange={(o) => !o && onClose()} snapPoints={[height]}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <SheetBody tall open={open} testID={testID} style={{ flex: 'none', height: `calc(${height}px + env(safe-area-inset-bottom, 0px))` }}>
            <div className="sheetTop">
              <div className="sheetHead">
                <UI.Sheet.Title style={PLAIN}>
                  <span className="strong" style={{ fontSize: pt(15) }}>
                    {title}
                  </span>
                </UI.Sheet.Title>
                <span className="grow" />
                {actions}
                <button type="button" className="iconBtn accent" onClick={onClose} data-testid={closeID}>
                  Done
                </button>
              </div>
              {top}
            </div>
            <div className="col scroll" style={{ flex: 1 }}>
              {children}
              <div className="sheetEnd" />
            </div>
          </SheetBody>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

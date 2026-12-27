// How much of the window the on-screen keyboard covers, in points.
import { One, useKeyboardValues } from 'one'
import { useEffect, useState } from 'react'

/**
 * Tells `set` as the keyboard starts to move, and again where it ended: a start
 * that was missed must not leave a field under it. An end that is told late, when
 * it is not `up` any more, counts for nothing: no sheet is raised over no keyboard.
 */
export function onKeyboard(set: (height: number) => void, up: () => boolean): () => void {
  // a hardware keyboard, or an iPad's that floats, may tell of none
  const tell = (e: { endCoordinates: { height: number } }) => set(Math.round(e.endCoordinates.height) || 0)
  const offs = [
    One.Keyboard.onEvent('keyboardWillShow', tell),
    One.Keyboard.onEvent('keyboardDidShow', (e) => up() && tell(e)),
    One.Keyboard.onEvent('keyboardWillHide', () => set(0)),
    One.Keyboard.onEvent('keyboardDidHide', () => set(0))
  ]
  return () => offs.forEach((off) => off())
}

export function useKeyboardHeight(): number {
  const { height, visible } = useKeyboardValues()
  const [covers, setCovers] = useState(() => (visible.get() ? Math.round(height.get()) : 0))
  useEffect(() => onKeyboard(setCovers, () => !!visible.get()), [visible])
  return covers
}

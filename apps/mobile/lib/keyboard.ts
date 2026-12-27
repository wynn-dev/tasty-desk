// How much of the window the on-screen keyboard covers, in points.
import { One } from 'one'
import { useEffect, useState } from 'react'

/**
 * Tells `set` as the keyboard starts to move, and again where it ended: a start
 * that was missed, or came after the next one, must not leave a field under it.
 */
export function onKeyboard(set: (height: number) => void): () => void {
  const offs = [
    ...(['keyboardWillShow', 'keyboardDidShow'] as const).map((name) => One.Keyboard.onEvent(name, (e) => set(Math.round(e.endCoordinates.height)))),
    ...(['keyboardWillHide', 'keyboardDidHide'] as const).map((name) => One.Keyboard.onEvent(name, () => set(0)))
  ]
  return () => offs.forEach((off) => off())
}

export function useKeyboardHeight(): number {
  const [height, setHeight] = useState(0)
  useEffect(() => onKeyboard(setHeight), [])
  return height
}

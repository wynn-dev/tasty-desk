// How much of the window the on-screen keyboard covers, in points.
import { One } from 'one'
import { useEffect, useState } from 'react'

export function useKeyboardHeight(): number {
  const [height, setHeight] = useState(0)
  useEffect(() => {
    const offs = [
      One.Keyboard.onEvent('keyboardWillShow', (e) => setHeight(e.endCoordinates.height)),
      One.Keyboard.onEvent('keyboardWillHide', () => setHeight(0))
    ]
    return () => offs.forEach((off) => off())
  }, [])
  return height
}

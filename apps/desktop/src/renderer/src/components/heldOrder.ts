import { useEffect, useLayoutEffect, useReducer, useRef, type RefObject } from 'react'

// A list whose rows have buttons does not move them under a hand: while the
// pointer or the keyboard is in it, the rows on screen stay where they are.

/**
 * The rows on screen (`was`) in their order, with those that are gone. One that
 * took the place of another (`replaces`) stands where that one stood, and any
 * other new one comes last, where it pushes nothing away.
 */
export function holdOrder(was: readonly string[], now: readonly string[], replaces: (key: string) => string | undefined = () => undefined): string[] {
  const left = new Set(now)
  const inPlaceOf = new Map<string, string>()
  for (const key of now) {
    const old = was.includes(key) ? undefined : replaces(key)
    if (old !== undefined && !left.has(old)) inPlaceOf.set(old, key)
  }
  const kept = was.map((key) => inPlaceOf.get(key) ?? key)
  return [...new Set([...kept, ...now])]
}

export const inUse = (box: HTMLElement | null) => !!box && (box.matches(':hover') || box.contains(document.activeElement))
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i])

/**
 * The keys of a list in the order to draw them: `now`, or while the list is in
 * use the rows it has. Draw a key that is not in `now` faded and with nothing to
 * press: it goes once the list is left. A change of `view` (what the person sorts
 * by, filters or finds) applies at once.
 */
export function useHeldOrder(box: RefObject<HTMLElement | null>, now: readonly string[], view: string, replaces?: (key: string) => string | undefined): readonly string[] {
  const drawn = useRef<{ view: string; keys: readonly string[] }>(undefined)
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  const was = drawn.current
  const keys = was?.view === view && inUse(box.current) ? holdOrder(was.keys, now, replaces) : now
  const waits = !same(keys, now)
  useLayoutEffect(() => {
    drawn.current = { view, keys }
  })
  useEffect(() => {
    if (!waits) return
    // Also what takes the pointer or the focus away without an event here: a dialog, a removed row.
    const timer = setInterval(() => !inUse(box.current) && redraw(), 400)
    return () => clearInterval(timer)
  }, [waits])
  return keys
}

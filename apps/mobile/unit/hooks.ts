// Runs one component's own hooks without a DOM, for tests of what a tap or a
// close does. The parts it shows stay elements: a test finds one and calls its
// handler. Use with vi.mock('react', async (real) => ({ ...(await real()), ...hooks })).
import type { ReactElement } from 'react'

interface Cell {
  value?: unknown
  deps?: readonly unknown[]
  stop?: (() => void) | void
}
let cells: Cell[] = []
let at = 0
let effects: (() => void)[] = []

const cell = () => (cells[at++] ??= {})
const same = (a?: readonly unknown[], b?: readonly unknown[]) => !!a && !!b && a.every((x, i) => Object.is(x, b[i]))

function useState(first: unknown) {
  const c = cell()
  if (!('value' in c)) c.value = typeof first === 'function' ? first() : first
  return [c.value, (next: unknown) => void (c.value = typeof next === 'function' ? next(c.value) : next)]
}
function useMemo(make: () => unknown, deps?: readonly unknown[]) {
  const c = cell()
  if (!same(c.deps, deps)) Object.assign(c, { value: make(), deps })
  return c.value
}
function useEffect(run: () => (() => void) | void, deps?: readonly unknown[]) {
  const c = cell()
  if (same(c.deps, deps)) return
  c.deps = deps
  effects.push(() => {
    c.stop?.()
    c.stop = run()
  })
}
export const hooks = {
  useState,
  useMemo,
  useEffect,
  useLayoutEffect: useEffect,
  useCallback: (f: unknown, deps: readonly unknown[]) => useMemo(() => f, deps),
  useRef: (first: unknown) => useMemo(() => ({ current: first }), [])
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type El = ReactElement<any>

/** Every element in what a component returned, also those handed over in other props. */
export function elements(x: unknown): El[] {
  if (Array.isArray(x)) return x.flatMap(elements)
  if (!x || typeof x !== 'object' || !('props' in x)) return []
  const e = x as El
  return [e, ...Object.values(e.props).flatMap(elements)]
}

export function mount<P>(component: (p: P) => unknown, props: P) {
  const own: Cell[] = []
  const screen = {
    shown: [] as El[],
    /** `refs`: gives the new elements' refs what a phone would, before the effects run */
    render(next: P = props, refs?: (shown: El[]) => void) {
      cells = own
      at = 0
      effects = []
      screen.shown = elements(component((props = next)))
      refs?.(screen.shown)
      effects.forEach((run) => run())
    },
    find: (match: (e: El) => boolean) => screen.shown.find(match),
    unmount: () => own.forEach((c) => c.stop?.())
  }
  return screen
}

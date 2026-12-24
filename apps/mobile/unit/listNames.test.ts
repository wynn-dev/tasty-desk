import { afterEach, expect, it, vi } from 'vitest'
import { ListNames } from '../app/Watchlist'
import { mount, type El } from './hooks'

vi.mock('react', async (real) => ({ ...(await real<object>()), ...(await import('./hooks')).hooks }))
vi.mock('one', () => ({ One: { Storage: {} } }))
vi.mock('one/ui', () => ({ Scroll: 'nav' }))
vi.mock('one/values', () => ({}))
vi.mock('../lib/persist', () => ({ readJson: () => undefined, writeJson: () => {}, stored: (k: string) => k }))
vi.mock('../lib/conn', () => ({ conn: {}, onServer() {} }))
vi.mock('../lib/quotes', () => ({}))
vi.mock('../lib/subs', () => ({}))
vi.mock('../lib/sparks', () => ({}))
vi.mock('../lib/haptics', () => ({}))
vi.mock('../lib/textScale', () => ({}))
vi.mock('../app/FixedList', () => ({}))
vi.mock('../app/grid/CanvasGrid', () => ({}))
vi.mock('../app/theme', () => ({}))
vi.mock('../app/ManageLists', () => ({}))
vi.mock('../app/SheetBody', () => ({}))
vi.mock('../app/reserve', () => ({}))
vi.mock('../app/WatchEditor', () => ({}))
vi.mock('../app/SymbolSearch', () => ({}))
// the room for the names, and each of them, in points
vi.mock('../app/size', () => ({ useSize: () => ({ w: 300, h: 38 }) }))
vi.stubGlobal('requestAnimationFrame', (f: () => void) => (f(), 0))
vi.stubGlobal('cancelAnimationFrame', () => {})
afterEach(() => vi.unstubAllGlobals())

it('the open list is scrolled into view, also one that was only just made', () => {
  const scrollTo = vi.fn()
  // names of 100 points, side by side
  const phone = (shown: El[]) => {
    const names = shown.filter((e) => e.type === 'button')
    const put = (e: El | undefined, x: object) => e?.props.ref && (e.props.ref.current = x)
    put(shown.find((e) => e.type === 'nav'), { scrollTo })
    put(shown.find((e) => e.props.className === 'row'), { getBoundingClientRect: () => ({ left: 0, width: names.length * 100 }) })
    names.forEach((e, i) => put(e, { getBoundingClientRect: () => ({ left: i * 100, width: 100 }) }))
  }
  const names = Array.from({ length: 8 }, (_, i) => `List ${i}`)
  const onOpen = vi.fn()
  const row = mount(ListNames, { names, open: 'List 0', onOpen })
  row.render(undefined, phone)
  expect(scrollTo).toHaveBeenLastCalledWith({ x: 0, y: 0, animated: false })
  row.render({ names, open: 'List 5', onOpen }, phone)
  expect(scrollTo).toHaveBeenLastCalledWith({ x: 400, y: 0, animated: false })
  row.render({ names: [...names, 'New'], open: 'New', onOpen }, phone)
  expect(scrollTo).toHaveBeenLastCalledWith({ x: 600, y: 0, animated: false })
  // the person scrolls the names: a sync that changes nothing leaves them there
  row.render({ names: [...names, 'New'], open: 'New', onOpen }, phone)
  expect(scrollTo).toHaveBeenCalledTimes(3)
})

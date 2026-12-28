import { beforeEach, expect, it, vi } from 'vitest'
import { SearchResults, SymbolSearch } from '../app/SymbolSearch'
import { mount } from './hooks'

const { call, addSymbol, selectSymbol } = vi.hoisted(() => ({ call: vi.fn(), addSymbol: vi.fn(async () => {}), selectSymbol: vi.fn() }))
vi.mock('react', async (real) => ({ ...(await real<object>()), ...(await import('./hooks')).hooks }))
vi.mock('../lib/conn', () => ({ call, conn: { get: () => ({ state: 'ready' }) }, onServer() {} }))
vi.mock('one/ios', () => ({ iOS: { NavigationStack: 'nav', Toolbar: 'header', ToolbarItem: 'button', Button: 'button' } }))
vi.mock('one/ui', () => ({ Sheet: { Root: 'section', Viewport: 'div', Popup: 'div' } }))
vi.mock('../lib/store', () => ({ createStore: (v: unknown) => ({ get: () => v }), useStore: (s: { get(): unknown }, select?: (x: unknown) => unknown) => select ? select(s.get()) : s.get() }))
vi.mock('../lib/data', () => ({ watchlists: { get: () => ({ lists: [] }) } }))
vi.mock('../lib/recentSymbols', () => ({ recentSymbols: { get: () => [] } }))
vi.mock('../lib/quotes', () => ({}))
vi.mock('../lib/subs', () => ({ useQuoteSubs() {} }))
vi.mock('../app/theme', () => ({}))
vi.mock('../lib/keyboard', () => ({ useKeyboardHeight: () => 0 }))
vi.mock('../lib/haptics', () => ({ haptic: { success() {}, error() {} } }))
vi.mock('../lib/lists', () => ({ addSymbol }))
vi.mock('../lib/state', () => ({ selectSymbol, ui: { get: () => ({ watchlist: 'Main' }) } }))
vi.mock('../lib/textScale', () => ({ useTextScale: () => 1 }))
vi.mock('../app/SheetBody', () => ({ SheetBody: 'section' }))

const GME = { symbol: 'GME', streamerSymbol: 'GME', instrumentType: 'Equity' }
const props = { open: true, list: 'Main', onClose: vi.fn() }
let answer: (x: unknown) => void
let refuse: (e: Error) => void

/** The search with GME typed and its exact look-up tapped, the server not having answered yet. */
function looking() {
  const sheet = mount(SymbolSearch, props)
  sheet.render()
  sheet.find(e => e.props.autoFocus)!.props.onChange('gme')
  sheet.render()
  const results = () => mount(SearchResults, sheet.find(e => e.type === SearchResults)!.props)
  let child = results()
  child.render()
  // The keyboard submits the exact spelling even if suggestions are still coming.
  child.render({ ...sheet.find(e => e.type === SearchResults)!.props, submit: 1 })
  const search = {
    unmount() { child.unmount(); sheet.unmount() },
    render(next = props) {
      sheet.render(next)
      if (!next.open) {
        expect(sheet.find(e => e.type === SearchResults)).toBeUndefined()
        child.unmount()
      } else {
        child = results()
        child.render()
      }
    },
    get shown() { return child.shown }
  }
  return { search, done: new Promise(resolve => setTimeout(resolve, 0)) }
}

beforeEach(() => {
  vi.clearAllMocks()
  call.mockImplementation(() => new Promise((ok, no) => ([answer, refuse] = [ok, no])))
})

it('adds what was looked up and shows it', async () => {
  const { done } = looking()
  answer(GME)
  await done
  expect(addSymbol).toHaveBeenCalledWith('Main', GME)
  expect(selectSymbol).toHaveBeenCalledWith(GME)
  expect(props.onClose).toHaveBeenCalled()
})

it.each(['closed', 'gone from the screen', 'closed and opened again'])('a search that is %s during a look-up adds nothing and switches nothing', async (how) => {
  const { search, done } = looking()
  if (how === 'gone from the screen') search.unmount()
  else search.render({ ...props, open: false })
  if (how === 'closed and opened again') search.render(props)
  answer(GME)
  await done
  expect(addSymbol).not.toHaveBeenCalled()
  expect(selectSymbol).not.toHaveBeenCalled()
  expect(props.onClose).not.toHaveBeenCalled()
})

it('a look-up that fails after closing leaves no error for the next search', async () => {
  const { search, done } = looking()
  search.render({ ...props, open: false })
  refuse(new Error('No such symbol'))
  await done
  search.render(props)
  search.render(props)
  expect(JSON.stringify(search.shown.map((e) => e.props.children))).not.toContain('No such symbol')
  expect(search.shown.some((e) => e.props.busy)).toBe(false)
})

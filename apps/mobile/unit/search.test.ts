import { afterEach, expect, it, vi } from 'vitest'
import { mount } from './hooks'
import { SearchResults } from '../app/SymbolSearch'
import { recentSymbols, withRecent } from '../lib/recentSymbols'
import { coverSearch, focusSearch, search, searchBar, searchLeft, searchShown } from '../lib/search'
import { selectSymbol } from '../lib/state'

const mock = vi.hoisted(() => ({ call: vi.fn(), add: vi.fn(), rest: vi.fn(), left: [] as (() => void)[] }))
vi.mock('react', async real => ({ ...(await real<object>()), ...(await import('./hooks')).hooks }))
vi.mock('one/ios', () => ({ iOS: {} }))
vi.mock('one/ui', () => ({ Spinner: 'spinner' }))
vi.mock('../app/SheetBody', () => ({}))
vi.mock('../app/theme', () => ({}))
vi.mock('../lib/store', async real => ({ ...(await real<object>()), useStore: (s: { get(): unknown }, select?: (v: unknown) => unknown) => select ? select(s.get()) : s.get() }))
vi.mock('../lib/persist', () => ({ readJson() {}, writeJson() {} }))
vi.mock('../lib/conn', () => ({
  call: mock.call,
  conn: { get: () => ({ state: 'ready' }) },
  onServer: (name: string, cb: () => void) => { if (name === 'left') mock.left.push(cb) }
}))
vi.mock('../lib/searchRest', () => ({ SearchRest: { update: mock.rest } }))
vi.mock('../lib/lists', () => ({ listsLocked: () => null, addSymbol: mock.add }))
vi.mock('../lib/keyboard', () => ({ useKeyboardHeight: () => 0 }))
vi.mock('../lib/haptics', () => ({ haptic: { error() {}, success() {} } }))
vi.mock('../lib/quotes', () => ({}))
vi.mock('../lib/subs', () => ({ useQuoteSubs() {} }))
vi.mock('../lib/textScale', () => ({ useTextScale: () => 1 }))

afterEach(() => {
  vi.useRealTimers()
  for (const cb of mock.left) cb()
  vi.clearAllMocks()
})

const stock = (symbol: string) => ({ symbol, streamerSymbol: symbol, instrumentType: 'Equity' as const })

it('keeps eight unique recent symbols across screens and drops them when leaving the server', async () => {
  for (const name of 'ABCDEFGHI') {
    selectSymbol(stock(name))
    await Promise.resolve()
  }
  expect(recentSymbols.get().map(r => r.symbol).join('')).toBe('IHGFEDCB')
  selectSymbol(stock('D'))
  await Promise.resolve()
  expect(recentSymbols.get().map(r => r.symbol).join('')).toBe('DIHGFECB')
  expect(withRecent([{ ...stock('D'), description: 'Name' }], stock('D'))[0]?.description).toBe('Name')
  for (const cb of mock.left) cb()
  expect(recentSymbols.get()).toEqual([])
})

it('discarded suggestions and a late resolve cannot replace a newer query or select a chart', async () => {
  vi.useFakeTimers()
  const onSelect = vi.fn()
  const screen = mount(SearchResults, { query: 'A', onSelect })
  let finish!: (x: unknown) => void
  mock.call.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  screen.render()
  await vi.advanceTimersByTimeAsync(150)
  mock.call.mockResolvedValueOnce([stock('MSFT')])
  screen.render({ query: 'MS', onSelect })
  await vi.advanceTimersByTimeAsync(150)
  finish([stock('AAPL')])
  await vi.advanceTimersByTimeAsync(1)
  screen.render()
  expect(screen.find(e => e.props.item)?.props.item.symbol).toBe('MSFT')
  mock.call.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  screen.find(e => e.props.item)!.props.onPick()
  screen.render({ query: '', onSelect })
  finish(stock('MSFT'))
  await vi.advanceTimersByTimeAsync(1)
  expect(onSelect).not.toHaveBeenCalled()
  screen.unmount()
})

it('adding uses the resolved contract and leaves search open, including after a refusal', async () => {
  vi.useFakeTimers()
  const onSelect = vi.fn()
  const screen = mount(SearchResults, { query: '/ES', onSelect, showAdd: true })
  const contract = { symbol: '/ESH7', streamerSymbol: '/ESH27:XCME', instrumentType: 'Future' }
  mock.call.mockResolvedValueOnce([{ symbol: '/ES' }]).mockResolvedValue(contract)
  mock.add.mockRejectedValueOnce(new Error('Not saved'))
  screen.render()
  await vi.advanceTimersByTimeAsync(200)
  screen.render()
  screen.find(e => e.props.item)!.props.add.onAdd()
  await vi.advanceTimersByTimeAsync(1)
  screen.render()
  expect(mock.add).toHaveBeenCalledWith('Main', contract)
  expect(screen.find(e => e.props.children === 'Not saved')).toBeDefined()
  expect(onSelect).not.toHaveBeenCalled()
  screen.unmount()
})

it('results stand there at once on return, asked for once, and go when the server does', async () => {
  vi.useFakeTimers()
  const onSelect = vi.fn()
  mock.call.mockResolvedValueOnce([stock('SPY'), stock('SPX')])
  const names = (screen: { shown: { props: Record<string, any> }[] }) => screen.shown.filter(e => e.props.item).map(e => e.props.item.symbol)
  const first = mount(SearchResults, { query: 'SP', onSelect })
  first.render()
  await vi.advanceTimersByTimeAsync(200)
  first.render()
  expect(names(first)).toEqual(['SPY', 'SPX'])
  first.unmount()
  const back = mount(SearchResults, { query: 'SP', onSelect })
  back.render()
  expect(names(back)).toEqual(['SPY', 'SPX'])
  await vi.advanceTimersByTimeAsync(500)
  back.render()
  expect(names(back)).toEqual(['SPY', 'SPX'])
  expect(mock.call).toHaveBeenCalledTimes(1)
  back.unmount()
  for (const cb of mock.left) cb()
  const elsewhere = mount(SearchResults, { query: 'SP', onSelect })
  elsewhere.render()
  expect(names(elsewhere)).toEqual([])
  elsewhere.unmount()
})

it('no recent symbol moves under the finger: the one picked goes to the top next time, and a refusal stands beneath', async () => {
  for (const name of 'AB') {
    selectSymbol(stock(name))
    await Promise.resolve()
  }
  const screen = mount(SearchResults, { query: '', onSelect: selectSymbol })
  const order = () => screen.shown.filter(e => e.props.item || e.props.children === 'No such symbol').map(e => e.props.item?.symbol ?? 'refused')
  screen.render()
  mock.call.mockResolvedValueOnce(stock('A'))
  screen.shown.filter(e => e.props.item)[1]!.props.onPick()
  await Promise.resolve()
  await Promise.resolve()
  screen.render()
  expect(recentSymbols.get()[0]?.symbol).toBe('A')
  expect(order()).toEqual(['B', 'A'])
  mock.call.mockRejectedValueOnce(new Error('No such symbol'))
  screen.find(e => e.props.item)!.props.onPick()
  await new Promise(resolve => setTimeout(resolve, 0))
  screen.render()
  expect(order()).toEqual(['B', 'A', 'refused'])
  screen.unmount()
})

it('only a search with something typed keeps the keyboard down on return, and leaving the server empties it', () => {
  searchLeft()
  expect(mock.rest).toHaveBeenLastCalledWith(false)
  search.set({ query: 'SP', submit: 0 })
  searchLeft()
  expect(mock.rest).toHaveBeenLastCalledWith(true)
  for (const cb of mock.left) cb()
  expect(search.get().query).toBe('')
})

it('an empty Search waits for the ticket to leave, only while still up and empty', () => {
  const focus = vi.fn()
  searchBar.current = { focus, blur() {}, clearText() {}, cancelSearch() {}, setText() {}, toggleCancelButton() {} }
  for (const end of ['left', 'typed', 'empty']) {
    search.set({ query: '', submit: 0 })
    coverSearch(true)
    searchShown()
    expect(mock.rest).toHaveBeenLastCalledWith(true)
    focusSearch()
    expect(focus).not.toHaveBeenCalled()
    if (end === 'left') searchLeft()
    if (end === 'typed') search.set({ query: 'SP', submit: 0 })
    coverSearch(false)
    focusSearch() // the tab's transition can end after the dismissal
    expect(focus).toHaveBeenCalledTimes(end === 'empty' ? 1 : 0)
    searchLeft()
  }
  searchBar.current = null
})

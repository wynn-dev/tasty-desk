import { afterEach, expect, it, vi } from 'vitest'
import { mount } from './hooks'
import { SearchResults } from '../app/SymbolSearch'
import { recentSymbols, withRecent } from '../lib/recentSymbols'
import { search, searchLeft } from '../lib/search'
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

it('only a search with something typed keeps the keyboard down on return, and leaving the server empties it', () => {
  searchLeft()
  expect(mock.rest).toHaveBeenLastCalledWith(false)
  search.set({ query: 'SP', submit: 0 })
  searchLeft()
  expect(mock.rest).toHaveBeenLastCalledWith(true)
  for (const cb of mock.left) cb()
  expect(search.get().query).toBe('')
})

import { beforeEach, expect, it, vi } from 'vitest'
import { SymbolSearch } from '../app/SymbolSearch'
import { mount } from './hooks'

const { call, addSymbol, selectSymbol } = vi.hoisted(() => ({ call: vi.fn(), addSymbol: vi.fn(async () => {}), selectSymbol: vi.fn() }))
vi.mock('react', async (real) => ({ ...(await real<object>()), ...(await import('./hooks')).hooks }))
vi.mock('../lib/conn', () => ({ call, conn: { get: () => ({ state: 'ready' }) } }))
vi.mock('../lib/store', () => ({ useStore: (s: { get(): unknown }, select: (x: unknown) => unknown) => select(s.get()) }))
vi.mock('../lib/haptics', () => ({ haptic: { success() {}, error() {} } }))
vi.mock('../lib/lists', () => ({ addSymbol }))
vi.mock('../lib/state', () => ({ selectSymbol }))
vi.mock('../lib/textScale', () => ({ pt: (n: number) => n }))
vi.mock('../app/SheetBody', () => ({ TallSheet: 'section' }))

const GME = { symbol: 'GME', streamerSymbol: 'GME', instrumentType: 'Equity' }
const props = { open: true, list: 'Main', onClose: vi.fn() }
let answer: (x: unknown) => void
let refuse: (e: Error) => void

/** The search with GME typed and its exact look-up tapped, the server not having answered yet. */
function looking() {
  const search = mount(SymbolSearch, props)
  search.render()
  search.find((e) => e.type === 'input')!.props.onChange({ target: { value: 'gme' } })
  search.render()
  const done: Promise<void> = search.find((e) => e.props.symbol === 'GME')!.props.onPick('GME')
  return { search, done }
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

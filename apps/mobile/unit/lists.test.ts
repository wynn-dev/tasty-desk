import type { SyncedWatchlists } from '@tasty-desk/core/types'
import { ERR, RpcError } from '@tasty-desk/protocol'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { addSymbol, createList, deleteList, editLists, listNameError, moveSymbol, removeSymbol, renameList } from '../lib/lists'

const { call, state, link } = vi.hoisted(() => ({ call: vi.fn(), state: {} as { value: SyncedWatchlists }, link: { state: 'ready', features: ['watchlists'] } }))
vi.mock('../lib/conn', () => ({ call, conn: { get: () => link } }))
vi.mock('../lib/data', async (real) => ({ itemOf: (await real<typeof import('../lib/data')>()).itemOf, watchlists: { get: () => state.value, set: (value: SyncedWatchlists) => { state.value = value } } }))

function main(rev: number, ...symbols: string[]): SyncedWatchlists {
  const items = symbols.map(symbol => ({ symbol, streamerSymbol: symbol, instrumentType: 'Equity' as const }))
  return { rev, lists: [{ name: 'Main', items }, { name: 'Other', items: items.slice(0, 1) }] }
}

beforeEach(() => {
  Object.assign(link, { state: 'ready', features: ['watchlists'] })
  state.value = main(3, 'SPY', 'QQQ', 'IWM', 'AMD')
  call.mockReset().mockImplementation((_method, { lists, baseRev }) => Promise.resolve({ lists, rev: baseRev + 1 }))
})

it('inserts across multiple rows both ways and sends only the drop', async () => {
  const other = state.value.lists[1]
  const drop = moveSymbol('Main', 'SPY', 'AMD', true)
  expect(state.value.lists[0]).toEqual(main(3, 'QQQ', 'IWM', 'AMD', 'SPY').lists[0])
  expect(state.value.lists[1]).toBe(other)
  await drop
  expect(call).toHaveBeenCalledExactlyOnceWith('watchlists.set', { lists: state.value.lists, baseRev: 3 })
  await moveSymbol('Main', 'SPY', 'QQQ', false)
  expect(state.value).toEqual(main(5, 'SPY', 'QQQ', 'IWM', 'AMD'))
})

it('replays the drop next to its symbol when another device inserts a row', async () => {
  call.mockRejectedValueOnce(new RpcError(ERR.conflict, 'changed')).mockResolvedValueOnce(main(4, 'SPY', 'AAPL', 'QQQ', 'IWM', 'AMD'))
  await moveSymbol('Main', 'AMD', 'QQQ', false)
  expect(call).toHaveBeenNthCalledWith(2, 'watchlists.get')
  expect(state.value).toEqual(main(5, 'SPY', 'AAPL', 'AMD', 'QQQ', 'IWM'))
})

it('does not resurrect a removed symbol or move an unrelated row after a conflict', async () => {
  call.mockRejectedValueOnce(new RpcError(ERR.conflict, 'changed')).mockResolvedValueOnce(main(4, 'QQQ', 'IWM', 'AMD'))
  await moveSymbol('Main', 'SPY', 'AMD', true)
  expect(state.value).toEqual(main(5, 'QQQ', 'IWM', 'AMD'))
})

const AAPL = { symbol: 'AAPL', streamerSymbol: 'AAPL', instrumentType: 'Equity' as const }
const edits: [string, () => Promise<void>][] = [
  ['add a symbol', () => addSymbol('Main', AAPL)],
  ['remove a symbol', () => removeSymbol('Main', 'SPY')],
  ['move a symbol', () => moveSymbol('Main', 'SPY', 'AMD', true)],
  ['create a list', () => createList('Tech')],
  ['rename a list', () => renameList('Main', 'Core')],
  ['delete a list', () => deleteList('Other')]
]
const names = () => state.value.lists.map((l) => l.name)

describe('an edit is saved, or refused with a reason', () => {
  it.each(edits)('%s: refused while the server is away, with nothing shown as changed', async (_name, edit) => {
    const before = state.value
    link.state = 'connecting'
    await expect(edit()).rejects.toThrow('Offline: lists can be changed once the server is back.')
    link.state = 'ready'
    state.value = main(-1, 'SPY')
    await expect(edit()).rejects.toThrow('Loading the lists')
    state.value = before
    link.features = []
    await expect(edit()).rejects.toThrow('does not keep watchlists')
    expect(state.value).toBe(before)
    expect(call).not.toHaveBeenCalled()
  })
  it.each(edits)('%s: taken back with the reason when the server is lost on the way', async (_name, edit) => {
    const before = state.value
    call.mockRejectedValueOnce(new RpcError(ERR.connectionLost, 'the connection dropped'))
    const done = edit()
    expect(state.value.lists).not.toEqual(before.lists)
    await expect(done).rejects.toThrow('Not saved: the connection dropped')
    expect(state.value).toEqual(before)
  })
  it('two edits in a row are both kept, and one refused does not undo the other', async () => {
    const both = [createList('Tech'), removeSymbol('Main', 'SPY')]
    await Promise.all(both)
    expect(names()).toEqual(['Main', 'Other', 'Tech'])
    expect(state.value.lists[0]!.items.map((i) => i.symbol)).toEqual(['QQQ', 'IWM', 'AMD'])
    call.mockRejectedValueOnce(new RpcError(ERR.badRequest, 'no'))
    const [bad, good] = await Promise.allSettled([createList('Bad'), removeSymbol('Main', 'QQQ')])
    expect([bad!.status, good!.status]).toEqual(['rejected', 'fulfilled'])
    expect(names()).toEqual(['Main', 'Other', 'Tech'])
    expect(state.value.lists[0]!.items.map((i) => i.symbol)).toEqual(['IWM', 'AMD'])
  })
  it('gives up, with the server’s lists, when they keep changing elsewhere', async () => {
    call.mockImplementation((method) => (method === 'watchlists.get' ? Promise.resolve(main(9, 'TLT')) : Promise.reject(new RpcError(ERR.conflict, 'changed'))))
    await expect(editLists((ls) => ls.slice(1))).rejects.toThrow('kept changing on another device')
    expect(state.value).toEqual(main(9, 'TLT'))
  })
})

it('creates, renames and deletes lists with the call the desktop uses', async () => {
  await createList('Tech')
  await renameList('Tech', 'Chips')
  expect(names()).toEqual(['Main', 'Other', 'Chips'])
  await deleteList('Main')
  expect(names()).toEqual(['Other', 'Chips'])
  expect(call.mock.calls.map(([method, p]) => [method, p.baseRev])).toEqual([3, 4, 5].map((rev) => ['watchlists.set', rev]))
})

it.each([
  ['', undefined, 'Name the list.'],
  ['  ', 'Main', 'Name the list.'],
  ['other', undefined, 'There is already a list called other.'],
  ['Other', 'Main', 'There is already a list called Other.'],
  ['MAIN', 'Main', null],
  ['x'.repeat(65), undefined, 'Use a name of 64 characters or fewer.'],
  ['Tech', undefined, null]
])('names a list %j (renaming %s): %s', (name, from, why) => {
  expect(listNameError(state.value.lists, name, from)).toBe(why)
})

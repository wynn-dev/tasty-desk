import type { SyncedWatchlists } from '@tasty-desk/core/types'
import { ERR, RpcError } from '@tasty-desk/protocol'
import { beforeEach, expect, it, vi } from 'vitest'
import { moveSymbol } from '../lib/lists'

const { call, state } = vi.hoisted(() => ({ call: vi.fn(), state: {} as { value: SyncedWatchlists } }))
vi.mock('../lib/conn', () => ({ call, conn: { get: () => ({ state: 'ready', features: ['watchlists'] }) } }))
vi.mock('../lib/data', () => ({ watchlists: { get: () => state.value, set: (value: SyncedWatchlists) => { state.value = value } } }))
vi.mock('../lib/persist', () => ({ writeJson: vi.fn() }))

function main(rev: number, ...symbols: string[]): SyncedWatchlists {
  const items = symbols.map(symbol => ({ symbol, streamerSymbol: symbol, instrumentType: 'Equity' as const }))
  return { rev, lists: [{ name: 'Main', items }, { name: 'Other', items: items.slice(0, 1) }] }
}

beforeEach(() => {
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

import { ERR, RpcError } from '@tasty-desk/protocol'
import { describe, expect, it, vi } from 'vitest'
import { AlertSync } from '../src/main/alerts'
import type { AlertsView } from '../src/shared/alerts'
import { fullText, inOrder, lookForAlerts, newBook, noticeOf, ofFirst, readBook, type NewsBook, type NewsItem } from '../src/shared/orderNews'
import type { PriceAlert } from '../src/shared/types'
import { typedPrice } from '../src/renderer/src/components/Alerts'

vi.hoisted(() => vi.stubGlobal('window', { addEventListener: () => {}, tasty: { on: () => {} } }))

const T0 = Date.parse('2026-12-28T19:32:00Z')
const alert = (id: string, patch: Partial<PriceAlert> = {}): PriceAlert => ({ id, symbol: 'MSFT', instrumentType: 'Equity', streamerSymbol: 'MSFT', price: 480, side: 'above', from: { price: 478, at: T0 - 60_000 }, createdAt: T0 - 60_000, ...patch })
const reached = (id: string, price = 480, patch: Partial<PriceAlert> = {}) => alert(id, { reached: { price, at: T0 }, ...patch })

describe('news of price alerts', () => {
  const look = (book: NewsBook, list: PriceAlert[], now = T0 + 10) => lookForAlerts(book, list, now).calls.map(fullText)

  it('says each once, also after a restart', () => {
    let book = newBook('s')
    expect(look(book, [alert('a')])).toEqual([])
    expect(look(book, [reached('a')])).toEqual(['MSFT reached 480.00'])
    expect(look(book, [reached('a')])).toEqual([])
    book = readBook(JSON.parse(JSON.stringify(book)))!
    expect(look(book, [reached('a'), alert('b')])).toEqual([])
    expect(book.line.map(fullText)).toEqual(['MSFT reached 480.00'])
  })

  it('says one that was set and reached while this app was closed, but none from before it first knew the server', () => {
    const book = newBook('s')
    expect(look(book, [reached('old'), alert('a')])).toEqual([])
    expect(look(book, [reached('old'), reached('a'), reached('new')])).toEqual(['MSFT reached 480.00', 'MSFT reached 480.00'])
  })

  it('names the contract, the exact price, and where it traded when that was beyond', () => {
    const book = newBook('s')
    look(book, [])
    expect(look(book, [reached('a', 481.255)])).toEqual(['MSFT reached 480.00 · last 481.255'])
    expect(look(book, [reached('b', 3.05, { symbol: 'AAPL  261224C00267500', instrumentType: 'Equity Option', price: 3.05 })])).toEqual(['AAPL 12/24/26 267.5C reached 3.05'])
    expect(look(book, [reached('c', -0.25, { symbol: '/CLF7', instrumentType: 'Future', price: -0.25 })])).toEqual(['/CLF7 reached -0.25'])
  })

  it('leaves the line when the alert is removed, on any computer', () => {
    const book = newBook('s')
    look(book, [])
    look(book, [reached('a'), reached('b')])
    expect(lookForAlerts(book, [reached('b')], T0)).toEqual({ calls: [], changed: true })
    expect(book.line.map((n) => n.id)).toEqual(['alert:b'])
    expect(lookForAlerts(book, [reached('b')], T0)).toEqual({ calls: [], changed: false })
  })

  it('has the time in a notification when it is told late', () => {
    const book = newBook('s')
    look(book, [])
    expect(noticeOf(lookForAlerts(book, [reached('a')], T0 + 1000).calls)).toEqual({ title: 'MSFT reached 480.00', body: '' })
    expect(noticeOf(lookForAlerts(book, [reached('b', 481)], T0 + 3600_000).calls)).toEqual({ title: 'MSFT reached 480.00', body: 'Last 481.00 · 14:32 ET' })
    expect(noticeOf(lookForAlerts(book, [reached('c')], T0 + 86_400_000).calls).body).toBe('Dec 28 14:32 ET')
  })

  it('stays when the order news beside it is clicked, and the other way round', () => {
    const order: NewsItem = { id: '5WT00001:1', accountNumber: '5WT00001', orderId: '1', kind: 'fill', words: 'Bought 1 MSFT', at: T0, told: T0 }
    const book = { ...newBook('s'), alerts: [], line: [order] }
    lookForAlerts(book, [reached('a')], T0)
    expect(inOrder(book.line).map((n) => n.kind)).toEqual(['fill', 'alert'])
    expect(ofFirst(book.line)).toEqual([order])
    lookForAlerts(book, [reached('b'), reached('a')], T0 + 1)
    expect(ofFirst(book.line).map((n) => n.id)).toEqual(['alert:b', 'alert:a'])
  })
})

describe('AlertSync', () => {
  function start(features = ['alerts']) {
    const on = new Map<string, (p?: unknown) => void>()
    const server = { list: [alert('a')], answer: (_method: string): unknown => ({ alerts: server.list }) }
    const c = {
      state: 'idle', features,
      on: (e: string, cb: (p?: unknown) => void) => (on.set(e, cb), () => void on.delete(e)),
      call: vi.fn(async (method: string, _p?: unknown) => {
        const a = server.answer(method)
        if (a instanceof Error) throw a
        return a
      })
    }
    const views: AlertsView[] = []
    const heard: string[][] = []
    const sync = new AlertSync({ notify: (v) => views.push(v), heard: (l) => heard.push(l.map((a) => a.id)), retryMs: 5 })
    const to = async (state: string) => {
      c.state = state
      on.get('state')?.()
      if (state === 'ready') on.get('ready')?.()
      await new Promise((r) => setTimeout(r, 12))
    }
    sync.attach(c as never)
    return { sync, c, server, views, heard, to, emit: (l: PriceAlert[]) => on.get('alerts')!({ alerts: l }) }
  }

  it('reads the list on every connect and keeps it, unchangeable, while offline', async () => {
    const { sync, server, heard, to, emit, c } = start()
    expect(sync.view()).toEqual({ alerts: [], locked: expect.stringContaining('Offline') })
    await to('ready')
    expect(sync.view()).toEqual({ alerts: [alert('a')], locked: undefined })
    emit([alert('a'), alert('b')])
    await to('offline')
    expect(sync.view().alerts).toHaveLength(2)
    await expect(sync.add(alert('x'))).rejects.toThrow('Offline')
    server.list = [reached('a')]
    await to('ready')
    expect(heard).toEqual([['a'], ['a', 'b'], ['a']])
    expect(c.call.mock.calls.map(([m]) => m)).toEqual(['alerts.list', 'alerts.list'])
  })

  it('asks an older server nothing and says what is missing', async () => {
    const { sync, c, to, heard } = start(['watchlists'])
    await to('ready')
    expect(sync.view().locked).toContain('Update it')
    await expect(sync.move('a', 1)).rejects.toThrow('Update it')
    expect(c.call).not.toHaveBeenCalled()
    expect(heard).toEqual([])
  })

  it('reads again after a failed read, and after an answer that was lost', async () => {
    const { sync, c, server, to } = start()
    const answer = server.answer
    server.answer = () => ((server.answer = answer), new RpcError(ERR.internal, 'busy'))
    vi.spyOn(console, 'warn').mockImplementationOnce(() => {})
    await to('ready')
    expect(sync.view().alerts).toHaveLength(1)
    server.answer = (m) => (m === 'alerts.add' ? new RpcError(ERR.timeout, 'late') : answer(m))
    server.list = [alert('a'), alert('b')]
    await expect(sync.add(alert('b'))).rejects.toThrow('did not answer')
    await to('ready')
    expect(sync.view().alerts).toHaveLength(2)
    server.answer = () => new RpcError(ERR.badRequest, 'The last trade is at 480.00 already.')
    await expect(sync.add(alert('b'))).rejects.toThrow('The last trade is at 480.00 already.')
    expect(c.call).toHaveBeenLastCalledWith('alerts.add', alert('b'))
  })
})

it('reads a typed price strictly, and one below zero only of a future', () => {
  expect(typedPrice('480,5', 'Equity')).toBe(480.5)
  expect(typedPrice('', 'Equity')).toBeUndefined()
  for (const bad of ['-1', '0', '1,234', '4e2', 'x']) expect(typedPrice(bad, 'Equity')).toBeNaN()
  expect(typedPrice('-1.25', 'Future')).toBe(-1.25)
  expect(typedPrice('0', 'Future')).toBe(0)
})

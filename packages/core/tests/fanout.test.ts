import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { QF_ASK, QF_BID, QF_LAST, QF_OLD_LAST, QF_TS, applyQuoteMask } from '../src/quoteCodec'
import { QuoteFanout } from '../src/stream/fanout'
import { MarketDataHub } from '../src/stream/marketData'
import type { Quote, QuoteBatch } from '../src/types'

/** Decode batches like a client would: per-sink id table, reset on `reset`. */
function decoder() {
  let ids = new Map<number, string>()
  const quotes = new Map<string, Quote>()
  const apply = (b: QuoteBatch) => {
    if (b.reset) ids = new Map()
    for (const [id, sym] of b.defs ?? []) ids.set(id, sym)
    let i = 0
    while (i < b.data.length) {
      const id = b.data[i++]
      const mask = b.data[i++]
      const sym = ids.get(id)!
      const q = quotes.get(sym) ?? {}
      i = applyQuoteMask(q, b.data, i, mask, b.ts)
      quotes.set(sym, q)
    }
  }
  return { apply, quotes }
}

describe('QuoteFanout', () => {
  it('refcounts interest per sink and across sinks', () => {
    const f = new QuoteFanout()
    const a = { send() {} }
    const b = { send() {} }
    expect(f.subscribe('a', a, ['SPY', 'AAPL']).added).toEqual(['SPY', 'AAPL'])
    expect(f.subscribe('a', a, ['SPY']).added).toEqual([])
    expect(f.subscribe('b', b, ['SPY']).added).toEqual([])
    expect(f.unsubscribe('a', ['SPY']).removed).toEqual([])
    expect(f.unsubscribe('a', ['SPY']).removed).toEqual([])
    expect(f.unsubscribe('b', ['SPY']).removed).toEqual(['SPY'])
    expect(f.drop('a').removed).toEqual(['AAPL'])
    expect(f.watched()).toEqual([])
  })

  it('sends only changed fields for watched symbols, with id defs once', () => {
    const f = new QuoteFanout()
    const got: QuoteBatch[] = []
    const d = decoder()
    f.subscribe('w', { send: (b) => (got.push(b), d.apply(b)) }, ['SPY'])
    const q = f.snapshot('SPY')
    q.bid = 1
    q.ask = 2
    f.touch('SPY', QF_BID | QF_ASK | QF_TS)
    f.snapshot('QQQ').bid = 9
    f.touch('QQQ', QF_BID)
    f.flush(1000)
    expect(got).toHaveLength(1)
    expect(got[0].reset).toBe(true)
    expect(got[0].defs).toEqual([[0, 'SPY']])
    expect(d.quotes.get('SPY')).toEqual({ bid: 1, ask: 2, ts: 1000 })
    q.last = 1.5
    f.touch('SPY', QF_LAST)
    f.flush(2000)
    expect(got[1].defs).toBeUndefined()
    expect(got[1].reset).toBeUndefined()
    expect(got[1].data).toHaveLength(3)
    expect(d.quotes.get('SPY')?.last).toBe(1.5)
  })

  it('coalesces per symbol while a sink is congested and catches up after', () => {
    const f = new QuoteFanout()
    let congested = false
    const got: QuoteBatch[] = []
    const d = decoder()
    f.subscribe('slow', { send: (b) => (got.push(b), d.apply(b)), congested: () => congested }, ['SPY', 'AAPL'])
    congested = true
    for (let i = 0; i < 1000; i++) {
      f.snapshot('SPY').bid = i
      f.touch('SPY', QF_BID)
      if (i % 2) {
        f.snapshot('AAPL').ask = i
        f.touch('AAPL', QF_ASK)
      }
      expect(f.flush(i)).toBe(true) // held
    }
    expect(got).toHaveLength(0)
    congested = false
    expect(f.flush(5000)).toBe(false)
    expect(got).toHaveLength(1)
    // One entry per symbol, latest values only.
    expect(d.quotes.get('SPY')?.bid).toBe(999)
    expect(d.quotes.get('AAPL')?.ask).toBe(999)
    expect(got[0].data.length).toBe(2 * 3)
  })

  it('resetSink makes the next batch re-define ids', () => {
    const f = new QuoteFanout()
    const got: QuoteBatch[] = []
    f.subscribe('w', { send: (b) => got.push(b) }, ['SPY'])
    f.snapshot('SPY').bid = 1
    f.touch('SPY', QF_BID)
    f.flush()
    f.resetSink('w')
    f.snapshot('SPY').bid = 2
    f.touch('SPY', QF_BID)
    f.flush()
    expect(got[1].reset).toBe(true)
    expect(got[1].defs).toEqual([[0, 'SPY']])
  })
})

const trade = { eventSymbol: 0, price: 1, change: 2, size: 3, dayVolume: 4 }
const quote = { eventSymbol: 0, bidPrice: 1, askPrice: 2, bidSize: 3, askSize: 4 }
function feed() {
  const hub = new MarketDataHub(async () => ({ token: 't', url: 'ws://127.0.0.1:1', level: 'api' }), () => {}, 10) as any
  hub.onConnState('connected', { level: 'api' })
  const masks: number[] = []
  const sink = { quotes: (b: QuoteBatch) => masks.push(b.data[1]!), candles() {}, timesales() {} }
  /** whether the last batch had the last trade, and whether it called it old */
  const said = () => {
    hub.fan.flush()
    const mask = masks.splice(0).at(-1) ?? 0
    return { last: !!(mask & QF_LAST), old: !!(mask & QF_OLD_LAST) }
  }
  return { hub, sink, said, trade: (sym: string, p: number) => hub.onRow('Trade', [sym, p, 1, 1, 1], 0, trade), quote: (sym: string, b: number, a: number) => hub.onRow('Quote', [sym, b, a, 1, 1], 0, quote) }
}

describe('a last trade from before the feed was lost', () => {
  it('is marked old when the feed drops, also without a quote, and current once the feed says it again at the same price', () => {
    const f = feed()
    f.hub.subscribeQuotes(f.sink, ['AAPL'])
    f.trade('AAPL', 105)
    expect(f.said()).toEqual({ last: true, old: false })
    f.hub.onConnState('disconnected')
    expect(f.said()).toEqual({ last: false, old: true })
    f.hub.onConnState('connected', { level: 'api' })
    f.trade('AAPL', 105)
    expect(f.said()).toEqual({ last: true, old: false })
  })

  it('stays current when only the quote goes away, as after the close', () => {
    const f = feed()
    f.hub.subscribeQuotes(f.sink, ['AAPL'])
    f.trade('AAPL', 105)
    f.quote('AAPL', 109, 111)
    f.said()
    f.quote('AAPL', NaN, NaN)
    expect(f.said().old).toBe(false)
  })

  it('is sent as old to who asks for the symbol again, also where the server kept only its quote for a surface', () => {
    for (const headless of [false, true]) {
      const f = feed()
      const sym = '.AAPL261230C200'
      if (headless) f.hub.retainHeadless([sym])
      f.hub.subscribeQuotes(f.sink, [sym])
      f.trade(sym, 5)
      f.said()
      f.hub.unsubscribeQuotes(f.sink, [sym])
      f.hub.subscribeQuotes(f.sink, [sym])
      expect(f.said().old).toBe(true)
      f.trade(sym, 5)
      expect(f.said()).toEqual({ last: true, old: false })
    }
  })
})

describe('a price from before nobody streamed the symbol', () => {
  it('is not sent as current when a surface or a snapshot started the symbol first', () => {
    for (const first of ['retainHeadless', 'snapshotQuotes']) {
      const f = feed()
      f.hub.subscribeQuotes(f.sink, ['AAPL'])
      f.trade('AAPL', 105)
      f.quote('AAPL', 109, 111)
      f.said()
      f.hub.unsubscribeQuotes(f.sink, ['AAPL'])
      f.hub[first](['AAPL'], 1)
      const got = decoder()
      f.hub.subscribeQuotes({ ...f.sink, quotes: (b: QuoteBatch) => (f.sink.quotes(b), got.apply(b)) }, ['AAPL'])
      expect(f.said().old).toBe(true)
      expect(got.quotes.get('AAPL')).toMatchObject({ bid: undefined, ask: undefined, last: 105 })
    }
  })
})

describe('core stays platform-agnostic', () => {
  it('imports no Node, Bun, Electron or ws modules', () => {
    const files: string[] = []
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = join(d, f)
        if (statSync(p).isDirectory()) walk(p)
        else if (p.endsWith('.ts')) files.push(p)
      }
    }
    walk(join(import.meta.dirname, '../src'))
    for (const f of files) {
      const src = readFileSync(f, 'utf8')
      expect(src, f).not.toMatch(/from ['"](node:|bun:|electron|ws['"])/)
      expect(src, f).not.toMatch(/\bprocess\.|\bBuffer\b|require\(/)
    }
  })
})

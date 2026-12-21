import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { QF_ASK, QF_BID, QF_LAST, QF_TS, applyQuoteMask } from '../src/quoteCodec'
import { QuoteFanout } from '../src/stream/fanout'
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

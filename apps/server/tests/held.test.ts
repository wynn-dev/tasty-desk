import { describe, expect, it } from 'bun:test'
import { Conn } from '../src/server'

// Events held back while a connection is congested must go out once it is not,
// even when the socket never hit Bun's backpressure limit (no drain callback).

describe('held events', () => {
  it('are delivered when the buffer empties without a drain callback', async () => {
    let buffered = 300 * 1024
    const sent: string[] = []
    const ws = { send: (m: string) => sent.push(m), getBufferedAmount: () => buffered, close() {}, data: {} }
    const c = new Conn(ws as never, '127.0.0.1', () => undefined)
    c.push('account', { accountNumber: 'A1', accounts: [], positions: [], orders: [], seq: 7 })
    expect(sent).toHaveLength(0)
    buffered = 0
    await new Promise((r) => setTimeout(r, 150))
    expect(sent.map((m) => JSON.parse(m).name)).toEqual(['account'])
    c.kick(4001, 'done')
  })
})

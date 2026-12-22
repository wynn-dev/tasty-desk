import { ERR, RpcError, type PreviewParams } from '@tasty-desk/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OrderIntent } from '@tasty-desk/core/types'
import { createOrderFlow, isLostAnswer } from '../lib/orderFlow'
import { intentOf } from './intents'

const params: PreviewParams = { accountNumber: 'SIM0001', operation: 'place', clientRequestId: 'r1' }
const label = () => 'BUY 1 AAPL · LMT 1 · DAY · SIM'

function setup(submit: (i: OrderIntent, prompt: string) => Promise<OrderIntent>, get: (id: string) => Promise<OrderIntent> = async () => intentOf()) {
  const api = { preview: vi.fn(async () => intentOf()), submit: vi.fn(submit), get: vi.fn(get) }
  const sink = { put: vi.fn(), lost: vi.fn() }
  return { api, sink, flow: createOrderFlow(api, sink) }
}

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

describe('order flow', () => {
  it('sends exactly the stored intent, once, with its words and account in the prompt', async () => {
    let answer!: (i: OrderIntent) => void
    const { api, sink, flow } = setup(() => new Promise((r) => (answer = r)))
    await flow.review(params, label)
    expect(flow.phase.get().kind).toBe('reviewed')
    const first = flow.send()
    void flow.send() // a double tap
    expect(api.submit).toHaveBeenCalledTimes(1)
    expect(api.submit).toHaveBeenCalledWith(intentOf(), 'BUY 1 AAPL · LMT 1 · DAY · SIM · account …0001')
    // a new review cannot start under a send
    await flow.review(params, label)
    expect(api.preview).toHaveBeenCalledTimes(1)
    const done = intentOf({ outcome: 'accepted', updatedAt: 2000 })
    answer(done)
    await first
    expect(flow.phase.get()).toMatchObject({ kind: 'sent', intent: done })
    expect(sink.put).toHaveBeenCalledWith(done)
    await flow.send()
    expect(api.submit).toHaveBeenCalledTimes(1)
  })

  it('refuses a review the server made for another account', async () => {
    const { api, flow } = setup(async (i) => i)
    api.preview.mockResolvedValue(intentOf({ accountNumber: 'SIM0002' }))
    await flow.review(params, label)
    expect(flow.phase.get()).toMatchObject({ kind: 'failed', messages: [expect.stringMatching(/another account/)] })
    await flow.send()
    expect(api.submit).not.toHaveBeenCalled()
  })

  it('keeps the review when Face ID was cancelled or the server refused before sending', async () => {
    for (const e of [new Error('Cancelled. Nothing was sent.'), new RpcError(ERR.notConnected, 'Not connected'), new RpcError(ERR.confirmRequired, 'signature'), new RpcError(ERR.readOnly, 'Read-only')]) {
      const { api, sink, flow } = setup(() => Promise.reject(e))
      await flow.review(params, label)
      await flow.send()
      expect(flow.phase.get()).toMatchObject({ kind: 'reviewed', note: e.message })
      expect(sink.lost).not.toHaveBeenCalled()
      expect(api.get).not.toHaveBeenCalled()
    }
  })

  it('never resends after a lost answer: it asks until the server knows', async () => {
    for (const code of [ERR.connectionLost, ERR.timeout, ERR.internal]) {
      const answers: (() => Promise<OrderIntent>)[] = [
        () => Promise.reject(new RpcError(ERR.notConnected, 'offline')),
        () => Promise.resolve(intentOf()), // the server has the review, and has not seen the send
        () => Promise.resolve(intentOf({ outcome: 'accepted', updatedAt: 3000 }))
      ]
      const { api, sink, flow } = setup(
        () => Promise.reject(new RpcError(code, 'lost')),
        () => answers.shift()!()
      )
      await flow.review(params, label)
      await flow.send()
      expect(sink.lost).toHaveBeenCalledTimes(1)
      expect(flow.phase.get()).toMatchObject({ kind: 'sent', intent: { outcome: 'reviewed' }, note: 'lost' })
      await flow.send()
      await vi.advanceTimersByTimeAsync(5000)
      expect(flow.phase.get()).toMatchObject({ kind: 'sent', intent: { outcome: 'reviewed' } })
      await vi.advanceTimersByTimeAsync(5000)
      expect(flow.phase.get()).toMatchObject({ kind: 'sent', intent: { outcome: 'accepted' } })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(api.get).toHaveBeenCalledTimes(3)
      expect(api.submit).toHaveBeenCalledTimes(1)
    }
  })

  it('goes on asking about a lost send after the user started a new order', async () => {
    const answers = [intentOf(), intentOf({ outcome: 'expired', updatedAt: 3000 })]
    const { api, sink, flow } = setup(
      () => Promise.reject(new RpcError(ERR.connectionLost, 'lost')),
      async () => answers.shift()!
    )
    await flow.review(params, label)
    await flow.send()
    flow.edit()
    await vi.advanceTimersByTimeAsync(5000)
    expect(flow.phase.get()).toEqual({ kind: 'editing' })
    expect(sink.put).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'expired' }))
    expect(api.get).toHaveBeenCalledTimes(2)
  })

  it('expires a review on the phone when it expires on the server', async () => {
    const { flow } = setup(async (i) => i)
    await flow.review(params, label)
    await vi.advanceTimersByTimeAsync(119_999)
    expect(flow.phase.get().kind).toBe('reviewed')
    await vi.advanceTimersByTimeAsync(1)
    expect(flow.phase.get()).toMatchObject({ kind: 'failed', messages: [expect.stringMatching(/expired/)] })
  })

  it('expires a review that ran out while iOS had the app suspended', async () => {
    const { flow } = setup(async (i) => i)
    await flow.review(params, label)
    vi.setSystemTime(Date.now() + 120_000) // time passed, no timer ran
    await vi.advanceTimersByTimeAsync(1000)
    expect(flow.phase.get()).toMatchObject({ kind: 'failed', messages: [expect.stringMatching(/expired/)] })
  })

  it('tells a lost answer from a refusal', () => {
    expect(isLostAnswer(new RpcError(ERR.connectionLost, ''))).toBe(true)
    expect(isLostAnswer(new RpcError(ERR.notConnected, ''))).toBe(false)
    expect(isLostAnswer(new RpcError(ERR.forbidden, ''))).toBe(false)
    expect(isLostAnswer(new Error(''))).toBe(false)
  })
})

import { describe, expect, it } from 'vitest'
import type { VolSurface } from '@shared/types'
import type { TastyDeskClient } from '@tasty-desk/protocol'
import { DesktopAnalytics } from '../src/main/analytics'

const surface = (seq: number, state: VolSurface['state'] = 'live') => ({ symbol: 'AAPL', state, seq, asOf: seq, subscribed: 0, gridDeltas: [], grid: [], gridFlags: [], expiries: [] }) as VolSurface

function setup() {
  const on = new Map<string, (e: any) => void>()
  const client = { on: (e: string, cb: (e: any) => void) => (on.set(e, cb), () => on.delete(e)), subscribeSurface() {}, unsubscribeSurface() {} }
  const a = new DesktopAnalytics()
  a.attach(client as unknown as TastyDeskClient)
  const window = (id: number) => {
    const got: string[] = []
    a.subscribeSurface({ id, once() {}, send: (_: string, s: VolSurface) => got.push(`${s.seq} ${s.state}`) } as any, 'AAPL')
    return got
  }
  return { emit: (e: string, d: unknown) => on.get(e)!(d), window }
}

describe('surfaces while the server is away', () => {
  it('go stale in every window, also one opened later, until the server sends a new one', () => {
    const { emit, window } = setup()
    const first = window(1)
    emit('surface', surface(1))
    emit('state', { state: 'offline' })
    emit('state', { state: 'connecting' })
    const late = window(2)
    emit('state', { state: 'ready' })
    expect(first).toEqual(['1 live', '1 stale'])
    expect(late).toEqual(['1 stale'])
    emit('surface', surface(2))
    expect(first.at(-1)).toBe('2 live')
    expect(late.at(-1)).toBe('2 live')
  })
})

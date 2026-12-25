import { describe, expect, it } from 'vitest'
import { mapBalances } from '../src/api/tasty'

describe('balances', () => {
  const report = {
    'net-liquidating-value': '1000.5',
    'cash-balance': '0.0',
    'equity-buying-power': 2000,
    'derivative-buying-power': '1000.0',
    'day-trading-buying-power': '0',
    'maintenance-requirement': '300.0',
    'maintenance-excess': '-20.5',
    'pending-cash': '12.5',
    'pending-cash-effect': 'Debit',
    'updated-at': '2026-12-24T15:00:00Z'
  }

  it('reads what is reported, and a zero as a zero', () => {
    expect(mapBalances(report)).toEqual({
      netLiq: 1000.5, cash: 0, equityBp: 2000, derivativeBp: 1000, dayTradingBp: 0,
      maintenanceReq: 300, maintenanceExcess: -20.5, pendingCash: -12.5, updatedAt: '2026-12-24T15:00:00Z'
    })
  })

  it('leaves a missing or unreadable one unknown, never 0', () => {
    for (const bad of [undefined, null, '', ' ', 'n/a', 'NaN', {}]) {
      const all = Object.fromEntries(Object.keys(report).map((k) => [k, bad]))
      const { updatedAt: _, ...values } = mapBalances({ ...all, 'net-liquidating-value': '1000.5' })
      expect(values).toEqual({ netLiq: 1000.5 })
      expect(Object.values(values).filter((v) => v === 0)).toEqual([])
    }
  })
})

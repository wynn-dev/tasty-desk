// A stored order intent as the server reports it, for the unit tests.
import type { OrderIntent } from '@tasty-desk/core/types'

export function intentOf(x: Partial<OrderIntent> = {}): OrderIntent {
  return {
    id: 'i1',
    accountNumber: 'SIM0001',
    env: 'mock',
    operation: 'place',
    principal: { kind: 'device', id: 'dev_1' },
    createdAt: 1000,
    expiresAt: 121_000,
    request: {},
    summary: ['BUY 1 AAPL'],
    dryRun: { ok: true, errors: [], warnings: [], buyingPowerChange: -100, fees: 1 },
    warnings: [],
    review: 'reviewed',
    outcome: 'reviewed',
    updatedAt: 1000,
    ...x
  }
}

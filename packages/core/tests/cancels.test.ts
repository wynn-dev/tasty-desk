import { describe, expect, it } from 'vitest'
import { acknowledgement } from '../src/cancels'
import { INTENT_OUTCOMES, type IntentOutcome, type OrderIntent } from '../src/types'

/** An intent as it is now, and the acknowledgement this device ("me") gave of what it showed then. */
const covered = (now: { outcome: IntentOutcome; version?: number }, seen: { outcome?: IntentOutcome; version?: number; by?: string }) =>
  !!acknowledgement(
    { outcome: now.outcome, broker: now.version ? { orders: [], updatedAt: now.version } : undefined, acknowledgements: [{ by: seen.by ?? 'me', at: 9999, seen: seen.version ?? 0, outcome: seen.outcome }] } as unknown as OrderIntent,
    'me'
  )

describe('an acknowledgement covers exactly the outcome that was shown', () => {
  // nothing else changed: an intent that never went out has no broker state, and so no newer version
  for (const seen of INTENT_OUTCOMES)
    it.each(INTENT_OUTCOMES.map((now) => [now, now === seen] as const))(`"${seen}" seen, now "%s": hidden is %s`, (now, hidden) => {
      expect(covered({ outcome: now }, { outcome: seen })).toBe(hidden)
      expect(covered({ outcome: now, version: 100 }, { outcome: seen, version: 100 })).toBe(hidden)
      // the same outcome, but its orders went on, or somebody else saw it
      expect(covered({ outcome: now, version: 101 }, { outcome: seen, version: 100 })).toBe(false)
      expect(covered({ outcome: now }, { outcome: seen, by: 'another' })).toBe(false)
    })

  it('one that does not say the outcome (an older app) covers what its version does', () => {
    expect(covered({ outcome: 'settled', version: 100 }, { version: 100 })).toBe(true)
    expect(covered({ outcome: 'settled', version: 101 }, { version: 100 })).toBe(false)
  })
})

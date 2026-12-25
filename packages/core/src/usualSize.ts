// The size a new order starts with: that of the last order of its kind that
// opened something. Every kind has its own; a mix of kinds has none.
import { partsOf } from './orderWords'
import { spreadUnits } from './pricing'
import type { InstrumentType, OrderIntent } from './types'

const KINDS: Partial<Record<InstrumentType, SizeKind>> = { Equity: 'stock', 'Equity Option': 'option', 'Future Option': 'option', Future: 'future' }
export type SizeKind = 'stock' | 'option' | 'future'
export type UsualSizes = Partial<Record<SizeKind, number>>

function kindOf(legs: { instrumentType: InstrumentType }[]): SizeKind | undefined {
  const [kind, ...others] = new Set(legs.map((l) => KINDS[l.instrumentType]))
  return others.length ? undefined : kind
}

/**
 * What a sent order says about the usual size: shares, contracts or spreads.
 * Only one that was accepted, and only when all of it opened or added to a
 * position: a close is as big as its position was. One that was refused,
 * rejected or stopped says nothing, nor does one whose outcome is unknown.
 */
export function sentSize(i: OrderIntent): UsualSizes | undefined {
  if (i.outcome !== 'accepted' || !i.request || /^rejected/i.test(i.broker?.status ?? '')) return undefined
  if (i.operation !== 'place' && i.operation !== 'bracket') return undefined
  if (!i.effects?.length || !i.effects.every((e) => e.effect === 'opens' || e.effect === 'adds')) return undefined
  const { legs } = partsOf(i).order
  const kind = kindOf(legs)
  const units = spreadUnits(legs)
  return kind && !('error' in units) ? { [kind]: units.units } : undefined
}

/**
 * The size a new order starts with, and where it is from. `held`: how much of
 * the leg's contract the account holds that this leg would close, 0 when it
 * opens. Never more than that is offered for closing.
 */
export function startSize(legs: { instrumentType: InstrumentType; ratio: number; held: number }[], usual: UsualSizes): { size: number; from?: 'last' | 'held' } {
  const kind = kindOf(legs)
  const last = kind && usual[kind]
  if (!last) return { size: 1 }
  const room = Math.min(...legs.filter((l) => l.held > 0).map((l) => (legs.length > 1 ? Math.max(1, Math.floor(l.held / (l.ratio || 1))) : l.held)))
  return room < last ? { size: room, from: 'held' } : { size: last, from: 'last' }
}

/** Sizes as they were stored, by whichever device and version: only what can be one. */
export function readSizes(stored: unknown): UsualSizes {
  const sizes: UsualSizes = {}
  if (!stored || typeof stored !== 'object') return sizes
  for (const kind of new Set(Object.values(KINDS))) {
    const v = (stored as Record<string, unknown>)[kind]
    if (typeof v === 'number' && Number.isFinite(v) && v > 0 && (kind === 'stock' || Number.isInteger(v))) sizes[kind] = v
  }
  return sizes
}

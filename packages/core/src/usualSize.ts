// The size a new order starts with: that of the last order of its kind that
// opened something. Every kind has its own; a mix of kinds has none. Shares are
// one kind and stock options another. Every futures product is its own, and so
// are the options on it: 10 /MES are the money of one /ES.
import { partsOf } from './orderWords'
import { spreadUnits } from './pricing'
import { parseFutureContract } from './symbols'
import type { InstrumentType, OrderIntent } from './types'

/** `/MES`: that future in any month. `./MES`: the options on it. */
export type SizeKind = 'stock' | 'option' | `/${string}` | `./${string}`
export type UsualSizes = Partial<Record<SizeKind, number>>

type Contract = { symbol: string; instrumentType: InstrumentType }

function legKind({ symbol, instrumentType }: Contract): SizeKind | undefined {
  if (instrumentType === 'Equity') return 'stock'
  if (instrumentType === 'Equity Option') return 'option'
  // a future option starts with its future: `./ESZ2 E1AZ2 221205P3720`
  const option = instrumentType === 'Future Option'
  if (!option && instrumentType !== 'Future') return undefined
  const future = parseFutureContract(option ? symbol.slice(1).split(' ')[0] : symbol)
  return future ? `${option ? './' : '/'}${future.product}` : undefined
}

function kindOf(legs: Contract[]): SizeKind | undefined {
  const [kind, ...others] = new Set(legs.map(legKind))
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
 * opens. Never more than that is offered for closing, one spread aside. From
 * `held` only when that closes exactly all that is held.
 */
export function startSize(legs: (Contract & { ratio: number; held: number })[], usual: UsualSizes): { size: number; from?: 'last' | 'held' } {
  const kind = kindOf(legs)
  const last = kind && usual[kind]
  if (!last) return { size: 1 }
  const closing = legs.filter((l) => l.held > 0)
  const spreads = legs.length > 1
  const room = Math.min(...closing.map((l) => (spreads ? Math.max(1, Math.floor(l.held / (l.ratio || 1))) : l.held)))
  if (room >= last) return { size: last, from: 'last' }
  return { size: room, from: closing.every((l) => (spreads ? room * l.ratio : room) === l.held) ? 'held' : undefined }
}

/** Sizes as they were stored, by whichever device and version: only what can be one. */
export function readSizes(stored: unknown): UsualSizes {
  const sizes: UsualSizes = {}
  if (!stored || typeof stored !== 'object') return sizes
  for (const [kind, v] of Object.entries(stored)) {
    if (!/^(stock|option|\.?\/[A-Z0-9]+)$/.test(kind)) continue
    if (typeof v === 'number' && Number.isFinite(v) && v > 0 && (kind === 'stock' || Number.isInteger(v))) sizes[kind as SizeKind] = v
  }
  return sizes
}

// Tapping an option that is held: every panel follows its underlying, the
// chain opens on that contract, and the ticket offers to trade exactly it.
import { expirationKey } from '@tasty-desk/core/options'
import { isOption, occToStreamer, parseOcc, underlyingSymbol } from '@tasty-desk/core/symbols'
import type { Instrument, Position } from '@tasty-desk/core/types'
import { select } from './analytics'
import { optionTerms } from './options'
import { ui } from './state'

/** Where the chain finds a contract: its underlying, the expiration as the chain names it, and the strike. Undefined for anything that is no option. */
export function contractAt(symbol: string): { underlying: string; expiry: string; strike: number } | undefined {
  const terms = optionTerms(symbol)
  if (!terms) return undefined
  // ./ESH7 ESWH7 270108P6325: the expiration's root, less the month and year of its own
  const root = parseOcc(symbol)?.root ?? symbol.split(/\s+/)[1]?.replace(/[FGHJKMNQUVXZ]\d{1,2}$/, '')
  return { underlying: underlyingSymbol(symbol), expiry: expirationKey({ date: terms.expiration, root }), strike: terms.strike }
}

/** The tapped contract as it can be traded: with the name of its quotes once the position has it. Undefined until then: never its underlying in its place. */
export function tradable(contract: Instrument, positions: readonly Position[] | undefined): Instrument | undefined {
  const streamerSymbol = contract.streamerSymbol || positions?.find((p) => p.symbol === contract.symbol)?.streamerSymbol
  return streamerSymbol ? { ...contract, streamerSymbol } : undefined
}

let taps = 0

/**
 * `resolve`: asks the server for an instrument; a future's quotes go by a name only it knows. False: this is no option.
 * `stay`: the tab that is up stays, as the ticket opens over it.
 */
export function openContract(p: Position, resolve: (symbol: string) => Promise<Instrument>, stay = false): boolean {
  const at = isOption(p.instrumentType) ? contractAt(p.symbol) : undefined
  if (!at) return false
  const future = p.instrumentType === 'Future Option'
  const underlying: Instrument = { symbol: at.underlying, instrumentType: future ? 'Future' : 'Equity', streamerSymbol: at.underlying }
  const contract: Instrument = { symbol: p.symbol, instrumentType: p.instrumentType, streamerSymbol: p.streamerSymbol ?? occToStreamer(p.symbol) ?? '', underlying: at.underlying, multiplier: p.multiplier }
  select(at.underlying, { expiry: at.expiry, strike: undefined, delta: undefined, open: { strike: at.strike, n: ++taps } })
  ui.set((s) => ({ ...s, symbol: underlying, contract, ...(!stay && { tab: 'options' as const, chainMode: 'chain' as const }) }))
  if (future)
    void resolve(at.underlying).then(
      (inst) => ui.set((s) => (s.symbol === underlying ? { ...s, symbol: inst } : s)),
      () => {}
    )
  return true
}

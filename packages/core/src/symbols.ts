import type { InstrumentType } from './types'

export interface OccParts {
  root: string
  expiration: string // yyyy-mm-dd
  type: 'C' | 'P'
  strike: number
}

const OCC_RE = /^([A-Z0-9.]{1,6})\s*(\d{6})([CP])(\d{8})$/

/** Parse an OCC option symbol such as `AAPL  230818C00197500`. */
export function parseOcc(symbol: string): OccParts | null {
  const m = OCC_RE.exec(symbol.trim().toUpperCase())
  if (!m) return null
  const [, root, ymd, type, strike] = m
  return {
    root,
    expiration: `20${ymd.slice(0, 2)}-${ymd.slice(2, 4)}-${ymd.slice(4, 6)}`,
    type: type as 'C' | 'P',
    strike: Number(strike) / 1000
  }
}

/** Build an OCC symbol (root padded to 6 chars). */
export function buildOcc(p: OccParts): string {
  const ymd = p.expiration.slice(2).replaceAll('-', '')
  const strike = String(Math.round(p.strike * 1000)).padStart(8, '0')
  return `${p.root.padEnd(6, ' ')}${ymd}${p.type}${strike}`
}

/**
 * THE spelling of a symbol here. Anything that enters goes through it, a report
 * as well as a request, so that symbols can be compared: an equity option has
 * its root padded, as tastytrade writes it, however it was sent. Any other
 * symbol is always tastytrade's own spelling and stays as it is.
 */
export function spell(symbol: string): string {
  const occ = typeof symbol === 'string' && parseOcc(symbol)
  return occ ? buildOcc(occ) : symbol
}

/** Strike rendered the way dxFeed does: no trailing zeros. 150 -> "150", 1050.55 -> "1050.55" */
export function formatStrike(strike: number): string {
  return String(Number(strike.toFixed(3)))
}

/** OCC -> dxFeed streamer symbol: `AAPL  230818C00197500` -> `.AAPL230818C197.5` */
export function occToStreamer(symbol: string): string | null {
  const p = parseOcc(symbol)
  if (!p) return null
  const ymd = p.expiration.slice(2).replaceAll('-', '')
  return `.${p.root}${ymd}${p.type}${formatStrike(p.strike)}`
}

const FUTURE_CONTRACT_RE = /^\/([A-Z0-9]{1,4}?)([FGHJKMNQUVXZ])(\d{1,2})$/

/** `/ESZ6` -> { product: 'ES', month: 'Z', year: '6' }; `/ES` -> null */
export function parseFutureContract(symbol: string) {
  const m = FUTURE_CONTRACT_RE.exec(symbol.toUpperCase())
  if (!m) return null
  return { product: m[1], month: m[2], year: m[3] }
}

export type InputKind =
  | { kind: 'equity'; symbol: string }
  | { kind: 'equity-option'; symbol: string }
  | { kind: 'future'; symbol: string }
  | { kind: 'future-product'; product: string }
  | { kind: 'future-option'; symbol: string }
  | { kind: 'crypto'; symbol: string }

/** tastytrade writes a share class with a slash: BRK.B is BRK/B. Anything else is left alone. */
const slashShareClass = (symbol: string) => symbol.replace(/^([A-Z]{1,5})\.([A-Z])$/, '$1/$2')

/** Classify free-form user input into a lookup strategy. */
export function classifyInput(raw: string): InputKind {
  const input = raw.trim().toUpperCase()
  if (input.startsWith('./')) return { kind: 'future-option', symbol: input }
  if (input.startsWith('/')) {
    if (parseFutureContract(input)) return { kind: 'future', symbol: input }
    return { kind: 'future-product', product: input.slice(1) }
  }
  if (parseOcc(input)) return { kind: 'equity-option', symbol: spell(input) }
  if (/^[A-Z]{2,6}\/USD$/.test(input)) return { kind: 'crypto', symbol: input }
  return { kind: 'equity', symbol: slashShareClass(input) }
}

/** The shared chart key uses tastytrade symbols and the desktop's state-key escaping. */
export function chartStateKey(raw: string): string {
  const input = classifyInput(raw.trim())
  const symbol = input.kind === 'future-product' ? `/${input.product}` : input.kind === 'equity-option' ? buildOcc(parseOcc(input.symbol)!) : input.symbol
  return `chart/${symbol.replace(/[^A-Za-z0-9._:/-]/g, '_')}`.slice(0, 128)
}

export function instrumentTypeOfSymbol(symbol: string): InstrumentType {
  const k = classifyInput(symbol).kind
  switch (k) {
    case 'equity-option':
      return 'Equity Option'
    case 'future':
    case 'future-product':
      return 'Future'
    case 'future-option':
      return 'Future Option'
    case 'crypto':
      return 'Cryptocurrency'
    default:
      return 'Equity'
  }
}

/** Option roots that are not the underlying's own symbol: index series (`SPXW` is on SPX) and share classes. */
export const ROOT_UNDERLYING: Readonly<Record<string, string>> = { SPXW: 'SPX', SPXO: 'SPX', NDXP: 'NDX', RUTW: 'RUT', VIXW: 'VIX', BRKA: 'BRK/A', BRKB: 'BRK/B', BFA: 'BF/A', BFB: 'BF/B' }

/** The underlying an option root is written on. A digit marks a contract adjusted for a corporate action: AAPL1 is on AAPL. */
export function rootUnderlying(root: string): string {
  const base = root.replace(/\d$/, '')
  return ROOT_UNDERLYING[base] ?? slashShareClass(base)
}

/** What a symbol's options are written on: an option's underlying, anything else itself. */
export function underlyingSymbol(symbol: string): string {
  const root = parseOcc(symbol)?.root
  if (root) return rootUnderlying(root)
  const future = /^\.(\/\S+)/.exec(symbol)
  return future ? future[1] : slashShareClass(symbol)
}

export function isOption(t: InstrumentType): boolean {
  return t === 'Equity Option' || t === 'Future Option'
}

/** Short human label for an option symbol: `AAPL 08/18 197.5C` */
export function optionLabel(symbol: string): string {
  const p = parseOcc(symbol)
  if (p) return `${p.root} ${p.expiration.slice(5, 7)}/${p.expiration.slice(8)} ${formatStrike(p.strike)}${p.type}`
  // future option: ./ESZ2 E1AZ2 221205P3720
  const m = /^\.\/(\S+)\s+(\S+)\s+(\d{6})([CP])(\S+)$/.exec(symbol)
  if (m) return `${m[1]} ${m[3].slice(2, 4)}/${m[3].slice(4)} ${m[5]}${m[4]} (${m[2]})`
  return symbol
}

/** The day an option expires, yyyy-mm-dd, as its symbol says it: `AAPL  261218C00270000` and `./ESZ6 E3AZ6 261218C6000` alike. Nothing else says one: `/ESZ6` names a month. */
export function optionExpiration(symbol: string): string | undefined {
  const [, yy, mm, dd] = /(\d\d)(\d\d)(\d\d)[CP][\d.]+$/.exec(symbol) ?? []
  return yy && `20${yy}-${mm}-${dd}`
}

/** The exact contract: how an instrument is named wherever something can be done with it. The year is always said: the same month and day exist in several years. */
export function nameOf(symbol: string, type: string): string {
  if (!isOption(type as InstrumentType)) return symbol
  const [yyyy, mm, dd] = optionExpiration(symbol)?.split('-') ?? []
  return yyyy ? optionLabel(symbol).replace(`${mm}/${dd}`, `${mm}/${dd}/${yyyy.slice(2)}`) : symbol
}

/** The same where only the symbol is known: it says itself whether it is an option. */
export const nameOfSymbol = (symbol: string): string => nameOf(symbol, instrumentTypeOfSymbol(symbol))

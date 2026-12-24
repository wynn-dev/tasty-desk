import { classifyInput, isOption, occToStreamer, spell, underlyingSymbol } from './symbols'
import { readNumber } from './unread'
import type { Instrument, InstrumentType } from './types'
import { parseTickSizes } from './orders'
import type { TickSize } from './types'
import { futureOptionMultiplier, type TastyApi } from './api/tasty'

const n = (v: unknown) => {
  const x = Number(v)
  return Number.isFinite(x) ? x : undefined
}

function futureInstrument(f: any): Instrument {
  return {
    symbol: f.symbol,
    instrumentType: 'Future',
    streamerSymbol: f['streamer-symbol'] ?? f.symbol,
    description: f['future-product']?.description ?? f['product-code'],
    underlying: `/${f['product-code']}`,
    multiplier: readNumber(f['notional-multiplier']),
    tickSize: n(f['tick-size']),
    tickSizes: parseTickSizes(f['tick-sizes'])
  }
}

/**
 * The futures trading date (US/Eastern): a CME session that opens at 18:00 ET
 * belongs to the next calendar day, so add six hours before taking the date.
 */
export function futuresTradingDate(at = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(at + 6 * 3600_000)
}

/** A product alias (/ES) is re-resolved at least this often, and on every new trading date. */
const ALIAS_TTL_MS = 3600_000

/** Resolves user input and position symbols to instruments with DXLink streamer symbols. */
export class SymbolResolver {
  private cache = new Map<string, Promise<Instrument>>()
  private aliasAt = new Map<string, number>()
  /** underlying → option tick table / raw future, fetched once per session */
  private optionTicks = new Map<string, Promise<TickSize[] | undefined>>()
  private futureRaw = new Map<string, Promise<any>>()

  constructor(
    private api: TastyApi,
    private now: () => number = Date.now
  ) {}

  resolve(input: string): Promise<Instrument> {
    const upper = input.trim().toUpperCase()
    // A product alias (/ES → front month) depends on the date: key it by the
    // futures trading date and let it expire, so it rolls.
    const alias = classifyInput(input).kind === 'future-product'
    const key = alias ? `${upper}@${futuresTradingDate(this.now())}` : upper
    if (alias && this.now() - (this.aliasAt.get(key) ?? 0) > ALIAS_TTL_MS) this.cache.delete(key)
    let p = this.cache.get(key)
    if (!p) {
      p = this.lookup(input).then(
        (i) => {
          // an option whose tick could not be read is asked again next time
          if (isOption(i.instrumentType) && !i.tickSizes) this.cache.delete(key)
          return i
        },
        (e) => {
          this.cache.delete(key)
          throw e
        }
      )
      this.cache.set(key, p)
      if (alias) {
        this.aliasAt.set(key, this.now())
        // drop aliases of earlier trading dates
        for (const k of [...this.cache.keys()]) if (k.startsWith(`${upper}@`) && k !== key) this.cache.delete(k)
      }
    }
    return p
  }

  /** Resolve a known symbol + type (e.g. from a position) without guessing. */
  resolveTyped(symbol: string, type: InstrumentType): Promise<Instrument> {
    if (type === 'Equity Option') {
      const streamer = occToStreamer(symbol)
      if (streamer) return this.equityOption(spell(symbol), streamer)
    }
    return this.resolve(symbol)
  }

  /** The underlying's option tick table, else its chain's; undefined when neither says. */
  private equityOptionTicks(root: string): Promise<TickSize[] | undefined> {
    let p = this.optionTicks.get(root)
    if (!p) {
      p = this.api
        .equities([root])
        .then(async (items) => parseTickSizes((items.find((i) => i.symbol === root) ?? items[0])?.['option-tick-sizes']) ?? (await this.api.equityChain(root)).tickSizes)
        .catch(() => {
          this.optionTicks.delete(root)
          return undefined
        })
      this.optionTicks.set(root, p)
    }
    return p
  }

  /** The tick table of the expiration that lists this contract. */
  private async futureOptionTicks(symbol: string, product: string | undefined): Promise<TickSize[] | undefined> {
    if (!product) return undefined
    const chain = await this.api.futuresChain(product).catch(() => undefined)
    return chain?.expirations.find((e) => e.strikes.some((s) => s.call === symbol || s.put === symbol))?.tickSizes
  }

  private future(symbol: string): Promise<any> {
    let p = this.futureRaw.get(symbol)
    if (!p) {
      p = this.api
        .futures({ symbol: [symbol] })
        .then((items) => items[0])
        .catch(() => {
          this.futureRaw.delete(symbol)
          return undefined
        })
      this.futureRaw.set(symbol, p)
    }
    return p
  }

  private async equityOption(symbol: string, streamerSymbol: string): Promise<Instrument> {
    // The contract keeps its own symbol (BRKB, SPXW); only its underlying is looked up (BRK/B, SPX).
    const underlying = underlyingSymbol(symbol)
    return {
      symbol,
      instrumentType: 'Equity Option',
      streamerSymbol,
      underlying,
      multiplier: 100,
      tickSizes: await this.equityOptionTicks(underlying)
    }
  }

  private async lookup(raw: string): Promise<Instrument> {
    const c = classifyInput(raw)
    switch (c.kind) {
      case 'equity': {
        const items = await this.api.equities([c.symbol])
        const e = items.find((i) => i.symbol === c.symbol) ?? items[0]
        if (!e) throw new Error(`Unknown symbol ${c.symbol}`)
        return {
          symbol: e.symbol,
          instrumentType: 'Equity',
          streamerSymbol: e['streamer-symbol'] || e.symbol,
          description: e.description,
          multiplier: 1,
          tickSizes: parseTickSizes(e['tick-sizes'])
        }
      }
      case 'equity-option': {
        const streamer = occToStreamer(c.symbol)!
        return this.equityOption(c.symbol, streamer)
      }
      case 'future': {
        const items = await this.api.futures({ symbol: [c.symbol] })
        if (!items[0]) throw new Error(`Unknown future ${c.symbol}`)
        return futureInstrument(items[0])
      }
      case 'future-product': {
        const items = await this.api.futures({ 'product-code': [c.product] })
        if (!items.length) throw new Error(`Unknown futures product /${c.product}`)
        const today = futuresTradingDate(this.now())
        const live = items.filter((f) => f['is-tradeable'] !== false && (f['expiration-date'] ?? '9999') >= today)
        const front =
          live.find((f) => f['active-month']) ??
          live.sort((a, b) => String(a['expiration-date']).localeCompare(String(b['expiration-date'])))[0] ??
          items[0]
        return futureInstrument(front)
      }
      case 'future-option': {
        const fo = await this.api.futureOption(c.symbol)
        const fut = fo['underlying-symbol'] ? await this.future(fo['underlying-symbol']) : undefined
        return {
          symbol: fo.symbol,
          instrumentType: 'Future Option',
          streamerSymbol: fo['streamer-symbol'] ?? fo.symbol,
          underlying: fo['underlying-symbol'],
          multiplier: futureOptionMultiplier(fo, fut),
          tickSizes: parseTickSizes(fut?.['option-tick-sizes']) ?? (await this.futureOptionTicks(fo.symbol, fut?.['product-code']))
        }
      }
      case 'crypto': {
        const items = await this.api.cryptos([c.symbol])
        const x = items[0]
        if (!x) throw new Error(`Unknown crypto ${c.symbol}`)
        return {
          symbol: x.symbol,
          instrumentType: 'Cryptocurrency',
          streamerSymbol: x['streamer-symbol'] ?? x.symbol,
          description: x.description,
          multiplier: 1,
          tickSize: n(x['tick-size'])
        }
      }
    }
  }
}

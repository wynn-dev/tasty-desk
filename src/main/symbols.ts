import { classifyInput, occToStreamer, parseOcc } from '@shared/symbols'
import type { Instrument, InstrumentType } from '@shared/types'
import type { TastyApi } from './api/tasty'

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
    multiplier: n(f['notional-multiplier']),
    tickSize: n(f['tick-size'])
  }
}

/** Resolves user input and position symbols to instruments with DXLink streamer symbols. */
export class SymbolResolver {
  private cache = new Map<string, Promise<Instrument>>()

  constructor(private api: TastyApi) {}

  resolve(input: string): Promise<Instrument> {
    const key = input.trim().toUpperCase()
    let p = this.cache.get(key)
    if (!p) {
      p = this.lookup(input).catch((e) => {
        this.cache.delete(key)
        throw e
      })
      this.cache.set(key, p)
    }
    return p
  }

  /** Resolve a known symbol + type (e.g. from a position) without guessing. */
  resolveTyped(symbol: string, type: InstrumentType): Promise<Instrument> {
    if (type === 'Equity Option') {
      const streamer = occToStreamer(symbol)
      const occ = parseOcc(symbol)
      if (streamer) return Promise.resolve({ symbol, instrumentType: type, streamerSymbol: streamer, underlying: occ?.root, multiplier: 100 })
    }
    return this.resolve(symbol)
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
          multiplier: 1
        }
      }
      case 'equity-option': {
        const streamer = occToStreamer(c.symbol)!
        const occ = parseOcc(c.symbol)!
        return { symbol: c.symbol, instrumentType: 'Equity Option', streamerSymbol: streamer, underlying: occ.root, multiplier: 100 }
      }
      case 'future': {
        const items = await this.api.futures({ symbol: [c.symbol] })
        if (!items[0]) throw new Error(`Unknown future ${c.symbol}`)
        return futureInstrument(items[0])
      }
      case 'future-product': {
        const items = await this.api.futures({ 'product-code': [c.product] })
        if (!items.length) throw new Error(`Unknown futures product /${c.product}`)
        const today = new Date().toISOString().slice(0, 10)
        const live = items.filter((f) => f['is-tradeable'] !== false && (f['expiration-date'] ?? '9999') >= today)
        const front =
          live.find((f) => f['active-month']) ??
          live.sort((a, b) => String(a['expiration-date']).localeCompare(String(b['expiration-date'])))[0] ??
          items[0]
        return futureInstrument(front)
      }
      case 'future-option': {
        const fo = await this.api.futureOption(c.symbol)
        return {
          symbol: fo.symbol,
          instrumentType: 'Future Option',
          streamerSymbol: fo['streamer-symbol'] ?? fo.symbol,
          underlying: fo['underlying-symbol'],
          multiplier: n(fo['notional-value']) ?? n(fo.multiplier)
        }
      }
      case 'crypto': {
        const items = await this.api.cryptos([c.symbol])
        const x = items[0]
        if (!x) throw new Error(`Unknown crypto ${c.symbol}`)
        return { symbol: x.symbol, instrumentType: 'Cryptocurrency', streamerSymbol: x['streamer-symbol'] ?? x.symbol, description: x.description, multiplier: 1 }
      }
    }
  }
}

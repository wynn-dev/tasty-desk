// DXLink COMPACT FEED_DATA parsing. Kept allocation-free on the hot path:
// handlers receive the flat row array and an offset instead of objects.

export type FieldMap = Record<string, string[]>

export const EVENT_FIELDS: FieldMap = {
  Quote: ['eventType', 'eventSymbol', 'bidPrice', 'askPrice', 'bidSize', 'askSize', 'bidTime', 'askTime'],
  Trade: ['eventType', 'eventSymbol', 'price', 'change', 'size', 'dayVolume', 'time'],
  TradeETH: ['eventType', 'eventSymbol', 'price', 'change', 'size', 'dayVolume'],
  Summary: ['eventType', 'eventSymbol', 'dayOpenPrice', 'dayHighPrice', 'dayLowPrice', 'prevDayClosePrice', 'dayClosePrice', 'openInterest'],
  Greeks: ['eventType', 'eventSymbol', 'volatility', 'delta', 'gamma', 'theta', 'rho', 'vega', 'price'],
  Candle: ['eventType', 'eventSymbol', 'eventFlags', 'time', 'open', 'high', 'low', 'close', 'volume', 'impVolatility'],
  TimeAndSale: ['eventType', 'eventSymbol', 'eventFlags', 'time', 'price', 'size', 'bidPrice', 'askPrice', 'aggressorSide', 'exchangeCode']
}

/** Column index lookup per event type, rebuilt when FEED_CONFIG changes the field order. */
export class FieldIndex {
  private idx = new Map<string, { stride: number; col: Record<string, number> }>()

  constructor(fields: FieldMap = EVENT_FIELDS) {
    this.set(fields)
  }

  set(fields: FieldMap) {
    for (const [type, names] of Object.entries(fields)) {
      const col: Record<string, number> = {}
      names.forEach((n, i) => (col[n] = i))
      this.idx.set(type, { stride: names.length, col })
    }
  }

  get(type: string) {
    return this.idx.get(type)
  }
}

/** DXLink sends numbers, and "NaN"/"Infinity" as strings. */
export function num(v: unknown): number {
  if (typeof v === 'number') return v
  if (v === null || v === undefined) return NaN
  if (v === 'NaN') return NaN
  if (v === 'Infinity') return Infinity
  if (v === '-Infinity') return -Infinity
  const x = Number(v)
  return x
}

export type RowHandler = (
  type: string,
  row: unknown[],
  offset: number,
  col: Record<string, number>
) => void

/**
 * Walk a COMPACT payload: `[type, [v0, v1, ...], type, [...], ...]`.
 * Returns number of events seen.
 */
export function walkCompact(data: unknown, index: FieldIndex, onRow: RowHandler): number {
  if (!Array.isArray(data)) return 0
  let count = 0
  for (let i = 0; i + 1 < data.length; i += 2) {
    const type = data[i]
    const rows = data[i + 1]
    if (typeof type !== 'string' || !Array.isArray(rows)) continue
    const meta = index.get(type)
    if (!meta) continue
    const { stride, col } = meta
    for (let off = 0; off + stride <= rows.length; off += stride) {
      onRow(type, rows, off, col)
      count++
    }
  }
  return count
}

/** FULL format fallback: data is an array of event objects. */
export function walkFull(data: unknown, onRow: RowHandler): number {
  if (!Array.isArray(data)) return 0
  let count = 0
  for (const ev of data) {
    if (!ev || typeof ev !== 'object') continue
    const keys = Object.keys(ev)
    const col: Record<string, number> = {}
    const row = keys.map((k, i) => {
      col[k] = i
      return (ev as Record<string, unknown>)[k]
    })
    onRow(String((ev as Record<string, unknown>).eventType), row, 0, col)
    count++
  }
  return count
}

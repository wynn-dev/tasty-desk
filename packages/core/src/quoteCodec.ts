// Packed quote codec shared by the server (per-connection batches), the wire
// protocol and every client. A batch is a flat Float64Array of repeated
// `[symId, mask, ...values]` with one float64 per set bit in `mask`.
import type { Quote } from './types'

/** Candle stream key used to route candle updates back to the right chart. */
export function candleKey(streamerSymbol: string, period: string, rth: boolean): string {
  return `${streamerSymbol}{=${period}${rth ? ',tho=true' : ''}}`
}

// ------------------------------------------------------------ packed quote codec
export const QF_BID = 1 << 0
export const QF_ASK = 1 << 1
export const QF_BID_SIZE = 1 << 2
export const QF_ASK_SIZE = 1 << 3
export const QF_LAST = 1 << 4
export const QF_LAST_SIZE = 1 << 5
export const QF_CHANGE = 1 << 6
export const QF_VOLUME = 1 << 7
export const QF_OPEN = 1 << 8
export const QF_HIGH = 1 << 9
export const QF_LOW = 1 << 10
export const QF_PREV_CLOSE = 1 << 11
export const QF_DAY_CLOSE = 1 << 12
export const QF_OPEN_INTEREST = 1 << 13
export const QF_IV = 1 << 14
export const QF_DELTA = 1 << 15
export const QF_GAMMA = 1 << 16
export const QF_THETA = 1 << 17
export const QF_VEGA = 1 << 18
export const QF_RHO = 1 << 19
export const QF_THEO = 1 << 20
export const QF_TS = 1 << 21
/** Has no value of its own: the last trade is one from before its stream was lost or started again. Clients that don't know it skip it. */
export const QF_OLD_LAST = 1 << 22
export const QF_MAX_FLOATS_PER_QUOTE = 23 // id + mask + up to 21 data fields

/** Compute the bitmask of all defined fields on a Quote snapshot. */
export function quoteFieldMask(q: Quote): number {
  let m = 0
  if (q.bid !== undefined) m |= QF_BID
  if (q.ask !== undefined) m |= QF_ASK
  if (q.bidSize !== undefined) m |= QF_BID_SIZE
  if (q.askSize !== undefined) m |= QF_ASK_SIZE
  if (q.last !== undefined) m |= QF_LAST
  if (q.lastSize !== undefined) m |= QF_LAST_SIZE
  if (q.change !== undefined) m |= QF_CHANGE
  if (q.volume !== undefined) m |= QF_VOLUME
  if (q.open !== undefined) m |= QF_OPEN
  if (q.high !== undefined) m |= QF_HIGH
  if (q.low !== undefined) m |= QF_LOW
  if (q.prevClose !== undefined) m |= QF_PREV_CLOSE
  if (q.dayClose !== undefined) m |= QF_DAY_CLOSE
  if (q.openInterest !== undefined) m |= QF_OPEN_INTEREST
  if (q.iv !== undefined) m |= QF_IV
  if (q.delta !== undefined) m |= QF_DELTA
  if (q.gamma !== undefined) m |= QF_GAMMA
  if (q.theta !== undefined) m |= QF_THETA
  if (q.vega !== undefined) m |= QF_VEGA
  if (q.rho !== undefined) m |= QF_RHO
  if (q.theo !== undefined) m |= QF_THEO
  if (q.ts !== undefined) m |= QF_TS
  return m
}

/** Write `[id, mask, ...values]` into `buf` at `i`, returning the next offset. Undefined fields in `mask` encode as NaN (= cleared). */
export function encodeQuote(buf: Float64Array, i: number, id: number, mask: number, q: Quote): number {
  buf[i++] = id
  buf[i++] = mask
  if (mask & QF_BID) buf[i++] = q.bid!
  if (mask & QF_ASK) buf[i++] = q.ask!
  if (mask & QF_BID_SIZE) buf[i++] = q.bidSize!
  if (mask & QF_ASK_SIZE) buf[i++] = q.askSize!
  if (mask & QF_LAST) buf[i++] = q.last!
  if (mask & QF_LAST_SIZE) buf[i++] = q.lastSize!
  if (mask & QF_CHANGE) buf[i++] = q.change!
  if (mask & QF_VOLUME) buf[i++] = q.volume!
  if (mask & QF_OPEN) buf[i++] = q.open!
  if (mask & QF_HIGH) buf[i++] = q.high!
  if (mask & QF_LOW) buf[i++] = q.low!
  if (mask & QF_PREV_CLOSE) buf[i++] = q.prevClose!
  if (mask & QF_DAY_CLOSE) buf[i++] = q.dayClose!
  if (mask & QF_OPEN_INTEREST) buf[i++] = q.openInterest!
  if (mask & QF_IV) buf[i++] = q.iv!
  if (mask & QF_DELTA) buf[i++] = q.delta!
  if (mask & QF_GAMMA) buf[i++] = q.gamma!
  if (mask & QF_THETA) buf[i++] = q.theta!
  if (mask & QF_VEGA) buf[i++] = q.vega!
  if (mask & QF_RHO) buf[i++] = q.rho!
  if (mask & QF_THEO) buf[i++] = q.theo!
  return i
}

/**
 * Apply masked values from `data` starting at `i` onto `dst`, returning the next offset.
 * A NaN value clears the field: the server sends it when a side disappears
 * (DXLink sent NaN) or every executable quote was invalidated by a disconnect.
 */
export function applyQuoteMask(dst: Quote, data: Float64Array, i: number, mask: number, ts: number): number {
  let v: number
  if (mask & QF_BID) dst.bid = (v = data[i++]) === v ? v : undefined
  if (mask & QF_ASK) dst.ask = (v = data[i++]) === v ? v : undefined
  if (mask & QF_BID_SIZE) dst.bidSize = (v = data[i++]) === v ? v : undefined
  if (mask & QF_ASK_SIZE) dst.askSize = (v = data[i++]) === v ? v : undefined
  if (mask & QF_LAST) dst.last = (v = data[i++]) === v ? v : undefined
  if (mask & QF_LAST_SIZE) dst.lastSize = (v = data[i++]) === v ? v : undefined
  if (mask & QF_CHANGE) dst.change = (v = data[i++]) === v ? v : undefined
  if (mask & QF_VOLUME) dst.volume = (v = data[i++]) === v ? v : undefined
  if (mask & QF_OPEN) dst.open = (v = data[i++]) === v ? v : undefined
  if (mask & QF_HIGH) dst.high = (v = data[i++]) === v ? v : undefined
  if (mask & QF_LOW) dst.low = (v = data[i++]) === v ? v : undefined
  if (mask & QF_PREV_CLOSE) dst.prevClose = (v = data[i++]) === v ? v : undefined
  if (mask & QF_DAY_CLOSE) dst.dayClose = (v = data[i++]) === v ? v : undefined
  if (mask & QF_OPEN_INTEREST) dst.openInterest = (v = data[i++]) === v ? v : undefined
  if (mask & QF_IV) dst.iv = (v = data[i++]) === v ? v : undefined
  if (mask & QF_DELTA) dst.delta = (v = data[i++]) === v ? v : undefined
  if (mask & QF_GAMMA) dst.gamma = (v = data[i++]) === v ? v : undefined
  if (mask & QF_THETA) dst.theta = (v = data[i++]) === v ? v : undefined
  if (mask & QF_VEGA) dst.vega = (v = data[i++]) === v ? v : undefined
  if (mask & QF_RHO) dst.rho = (v = data[i++]) === v ? v : undefined
  if (mask & QF_THEO) dst.theo = (v = data[i++]) === v ? v : undefined
  if (mask & QF_TS) dst.ts = ts
  return i
}

/** Advance `i` past the data fields encoded for `mask` (excluding `QF_TS`). */
export function skipQuoteMask(i: number, mask: number): number {
  let m = mask & (QF_TS - 1)
  while (m) {
    m &= m - 1
    i++
  }
  return i
}

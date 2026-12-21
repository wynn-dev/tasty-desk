import type { QuoteBatch } from '@tasty-desk/core/types'

// Binary frames (server -> client). Only quote batches use them today.
//
//   offset  size  field
//   0       1     kind (1 = quote batch)
//   1       1     flags (bit 0 = reset: drop the symbol-id table first)
//   2       2     reserved (0)
//   4       4     defs byte length N (uint32 LE)
//   8       8     batch timestamp, ms epoch (float64 LE)
//   16      N     defs: UTF-8 JSON [[id, streamerSymbol], ...] (absent when N = 0)
//   16+N    pad   zero bytes up to the next multiple of 8
//   ...           data: float64 LE values, repeated [symId, mask, ...one value per set bit]
//
// The data block is exactly the in-process QuoteBatch.data, so clients can
// hand it to applyQuoteMask() without copying on little-endian hosts.

export const FRAME_QUOTES = 1
const HEADER = 16
const FLAG_RESET = 1

const enc = new TextEncoder()
const dec = new TextDecoder()
const LITTLE_ENDIAN = new Uint8Array(new Float64Array([1]).buffer)[7] === 0x3f

const pad8 = (n: number) => (n + 7) & ~7

export function encodeQuoteFrame(b: QuoteBatch): Uint8Array {
  const defs = b.defs?.length ? enc.encode(JSON.stringify(b.defs)) : new Uint8Array(0)
  const dataOff = pad8(HEADER + defs.length)
  const out = new Uint8Array(dataOff + b.data.length * 8)
  const view = new DataView(out.buffer)
  view.setUint8(0, FRAME_QUOTES)
  view.setUint8(1, b.reset ? FLAG_RESET : 0)
  view.setUint32(4, defs.length, true)
  view.setFloat64(8, b.ts, true)
  out.set(defs, HEADER)
  if (LITTLE_ENDIAN) out.set(new Uint8Array(b.data.buffer, b.data.byteOffset, b.data.length * 8), dataOff)
  else for (let i = 0; i < b.data.length; i++) view.setFloat64(dataOff + i * 8, b.data[i], true)
  return out
}

/** Decode a binary frame. Returns null for unknown kinds (forward compatibility). */
export function decodeFrame(input: ArrayBuffer | ArrayBufferView): { kind: 'quotes'; batch: QuoteBatch } | null {
  let bytes = input instanceof ArrayBuffer ? new Uint8Array(input) : new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  if (bytes.byteLength < HEADER) throw new Error('frame too short')
  if (bytes.byteOffset % 8 !== 0) bytes = bytes.slice() // Float64Array views need 8-byte alignment
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const kind = view.getUint8(0)
  if (kind !== FRAME_QUOTES) return null
  const flags = view.getUint8(1)
  const defsLen = view.getUint32(4, true)
  const ts = view.getFloat64(8, true)
  if (HEADER + defsLen > bytes.byteLength) throw new Error('frame defs overflow')
  const dataOff = pad8(HEADER + defsLen)
  const rest = bytes.byteLength - dataOff
  if (rest < 0 || rest % 8 !== 0) throw new Error('frame data misaligned')
  const n = rest / 8
  let data: Float64Array
  if (LITTLE_ENDIAN) data = new Float64Array(bytes.buffer, bytes.byteOffset + dataOff, n)
  else {
    data = new Float64Array(n)
    for (let i = 0; i < n; i++) data[i] = view.getFloat64(dataOff + i * 8, true)
  }
  const batch: QuoteBatch = { ts, data }
  if (flags & FLAG_RESET) batch.reset = true
  if (defsLen) {
    const defs = JSON.parse(dec.decode(bytes.subarray(HEADER, HEADER + defsLen)))
    if (!Array.isArray(defs)) throw new Error('frame defs malformed')
    batch.defs = defs as [number, string][]
  }
  return { kind: 'quotes', batch }
}

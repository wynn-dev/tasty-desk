import { renderUnicodeCompact } from 'uqr'

/** A QR code drawn with half-block characters, readable by phone cameras. */
export function terminalQr(text: string): string {
  return renderUnicodeCompact(text, { ecc: 'M', border: 2 })
}

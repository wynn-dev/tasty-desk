const cache = new Map<number, Intl.NumberFormat>()
function nf(decimals: number) {
  let f = cache.get(decimals)
  if (!f) cache.set(decimals, (f = new Intl.NumberFormat('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })))
  return f
}

export function decimalsFor(tick?: number, price?: number): number {
  if (tick && tick > 0) {
    const s = String(tick)
    const d = s.includes('.') ? s.split('.')[1].length : 0
    return Math.min(Math.max(d, 2), 5)
  }
  if (price !== undefined && Math.abs(price) > 0 && Math.abs(price) < 1) return 4
  return 2
}

export function fmtPrice(v: number | undefined, decimals = 2): string {
  if (v === undefined || !Number.isFinite(v)) return '—'
  return nf(decimals).format(v)
}

/**
 * A price exactly as it will be sent: 2 to 8 decimals, never rounded, no
 * grouping. For everything a trader authorizes (H14).
 */
export function fmtExact(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return '—'
  return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 8, useGrouping: false })
}

export function fmtSigned(v: number | undefined, decimals = 2): string {
  if (v === undefined || !Number.isFinite(v)) return '—'
  return (v > 0 ? '+' : '') + nf(decimals).format(v)
}

export function fmtPct(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return '—'
  return (v > 0 ? '+' : '') + nf(2).format(v * 100) + '%'
}

export function fmtMoney(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return '—'
  return (v < 0 ? '-$' : '$') + nf(2).format(Math.abs(v))
}

export function fmtInt(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return '—'
  if (Math.abs(v) >= 1e9) return nf(2).format(v / 1e9) + 'B'
  if (Math.abs(v) >= 1e6) return nf(2).format(v / 1e6) + 'M'
  if (Math.abs(v) >= 1e4) return nf(1).format(v / 1e3) + 'K'
  return nf(0).format(v)
}

export function fmtQty(v: number): string {
  return Number.isInteger(v) ? String(v) : nf(4).format(v)
}

export const signClass = (v: number | undefined) => (v === undefined || !Number.isFinite(v) || v === 0 ? '' : v > 0 ? 'up' : 'down')

const etTime = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
export const fmtTimeET = (ms: number) => etTime.format(ms)
const localTime = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
export const fmtTime = (ms: number) => localTime.format(ms)

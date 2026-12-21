export const px = (v: number | undefined, d = 2) => (v === undefined || !Number.isFinite(v) ? '' : v.toFixed(d))
export const signed = (v: number, d = 2) => (v > 0 ? '+' : '') + v.toFixed(d)
export const pct = (v: number) => (v > 0 ? '+' : '') + v.toFixed(2) + '%'
export const dir = (v: number) => (v > 0 ? 'up' : v < 0 ? 'down' : '')
export const money = (v: number) => (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
export function vol(v: number | undefined) {
  if (v === undefined) return ''
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M'
  if (v >= 1e3) return (v / 1e3).toFixed(1) + 'K'
  return String(v)
}
export function clock(ms: number) {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`
}

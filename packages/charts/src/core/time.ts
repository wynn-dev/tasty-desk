/**
 * Time, intervals, time zones and sessions. Pure arithmetic: no Date objects in the
 * per-bar paths (Intl is only consulted to learn a zone's UTC offset, then cached).
 * All times are UTC seconds.
 */

export type IntervalUnit = 's' | 'm' | 'h' | 'd' | 'w' | 'M'
export interface Interval {
  readonly count: number
  readonly unit: IntervalUnit
}

const UNIT_SECONDS: Record<IntervalUnit, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800, M: 2629746 }

/** Parse "1s", "15s", "1m", "5m", "1h", "4h", "1d", "1w", "1M" (capital M = month). */
export function parseInterval(text: string): Interval {
  const m = /^(\d+)?\s*(s|m|h|d|w|M|D|W)$/.exec(text.trim())
  if (!m) throw new Error(`Bad interval: ${text}`)
  const count = m[1] ? Number(m[1]) : 1
  const unit = (m[2] === 'D' ? 'd' : m[2] === 'W' ? 'w' : m[2]) as IntervalUnit
  if (!(count > 0)) throw new Error(`Bad interval: ${text}`)
  return { count, unit }
}

/** Nominal length of an interval in seconds (a month is 1/12 of a Gregorian year). */
export function intervalSeconds(iv: Interval | string): number {
  const i = typeof iv === 'string' ? parseInterval(iv) : iv
  return i.count * UNIT_SECONDS[i.unit]
}

export function isIntraday(iv: Interval): boolean {
  return iv.unit === 's' || iv.unit === 'm' || iv.unit === 'h'
}

// ---------------------------------------------------------------------------
// Civil calendar (Howard Hinnant's days_from_civil / civil_from_days)

/** Writes [year, month(1-12), day(1-31)] for a count of days since 1970-01-01. */
export function civilFromDays(z: number, out: Int32Array): Int32Array {
  z += 719468
  const era = Math.floor(z / 146097)
  const doe = z - era * 146097
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365)
  const y = yoe + era * 400
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100))
  const mp = Math.floor((5 * doy + 2) / 153)
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1
  const m = mp < 10 ? mp + 3 : mp - 9
  out[0] = m <= 2 ? y + 1 : y
  out[1] = m
  out[2] = d
  return out
}

export function daysFromCivil(y: number, m: number, d: number): number {
  y -= m <= 2 ? 1 : 0
  const era = Math.floor(y / 400)
  const yoe = y - era * 400
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy
  return era * 146097 + doe - 719468
}

/** Calendar month (UTC) of a time, counted from year 0. Bars of a day or longer are stamped 00:00 UTC of their date. */
export function monthIndex(t: number): number {
  civilFromDays(Math.floor(t / 86400), tmpM)
  return tmpM[0]! * 12 + tmpM[1]! - 1
}
const tmpM = new Int32Array(3)

/** The 1st of a month from monthIndex(), 00:00 UTC. */
export function monthStart(index: number): number {
  return daysFromCivil(Math.floor(index / 12), (index % 12) + 1, 1) * 86400
}

// ---------------------------------------------------------------------------
// Time zones

/**
 * An IANA zone ("America/New_York"), "UTC", or "local". The UTC offset is looked up
 * through Intl once per hour bucket and cached, so per-bar conversions are a Map hit.
 */
export class TimeZone {
  private readonly cache = new Map<number, number>()
  private readonly fmt: Intl.DateTimeFormat | null
  readonly isUtc: boolean

  readonly name: string

  constructor(name = 'UTC') {
    this.name = name
    this.isUtc = name === 'UTC' || name === 'Etc/UTC'
    this.fmt =
      this.isUtc || name === 'local'
        ? null
        : new Intl.DateTimeFormat('en-US', {
            timeZone: name,
            hourCycle: 'h23',
            year: 'numeric',
            month: 'numeric',
            day: 'numeric',
            hour: 'numeric',
            minute: 'numeric',
            second: 'numeric'
          })
  }

  /** Offset from UTC in seconds at the given UTC time (local = utc + offset). */
  offset(utc: number): number {
    if (this.isUtc) return 0
    const bucket = Math.floor(utc / 3600)
    const hit = this.cache.get(bucket)
    if (hit !== undefined) return hit
    let off: number
    if (!this.fmt) {
      off = -new Date(bucket * 3600_000).getTimezoneOffset() * 60
    } else {
      const parts = this.fmt.formatToParts(new Date(bucket * 3600_000))
      let y = 1970, mo = 1, d = 1, h = 0, mi = 0, s = 0
      for (const p of parts) {
        switch (p.type) {
          case 'year': y = +p.value; break
          case 'month': mo = +p.value; break
          case 'day': d = +p.value; break
          case 'hour': h = +p.value; break
          case 'minute': mi = +p.value; break
          case 'second': s = +p.value; break
        }
      }
      const local = daysFromCivil(y, mo, d) * 86400 + h * 3600 + mi * 60 + s
      off = local - bucket * 3600
    }
    if (this.cache.size > 50_000) this.cache.clear()
    this.cache.set(bucket, off)
    return off
  }

  /** Local wall-clock seconds since the epoch (as if the zone were UTC). */
  local(utc: number): number {
    return utc + this.offset(utc)
  }
}

// ---------------------------------------------------------------------------
// Sessions

/**
 * Trading session definition. Minutes are local minutes after midnight in `timeZone`.
 * `rth` marks regular trading hours (bars outside it are shaded); `dayStart` is where a
 * new trading day begins (VWAP anchors there). For US equities use rth 570–960 and
 * dayStart 0; for CME futures use dayStart 1080 (18:00 ET).
 */
export interface SessionSpec {
  timeZone?: string
  rth?: { start: number; end: number } | null
  dayStart?: number
}

export const US_EQUITY_SESSION: SessionSpec = { timeZone: 'America/New_York', rth: { start: 570, end: 960 }, dayStart: 0 }
export const CME_SESSION: SessionSpec = { timeZone: 'America/New_York', rth: { start: 570, end: 960 }, dayStart: 1080 }

export const FLAG_RTH = 1
export const FLAG_SESSION_START = 2

// Boundary weights for time-axis labels, highest first.
export const W_YEAR = 13
export const W_MONTH = 12
export const W_DAY = 11
const SPANS = [43200, 21600, 10800, 3600, 1800, 900, 300, 60, 30, 15, 5, 1] // weights 10..-1
export function spanWeight(span: number): number {
  return 10 - SPANS.indexOf(span)
}

const tmpA = new Int32Array(3)
const tmpB = new Int32Array(3)

/** Weight of the boundary between two consecutive bars, in local seconds. */
export function boundaryWeight(prevLocal: number, curLocal: number): number {
  const pd = Math.floor(prevLocal / 86400)
  const cd = Math.floor(curLocal / 86400)
  if (pd !== cd) {
    civilFromDays(pd, tmpA)
    civilFromDays(cd, tmpB)
    if (tmpA[0] !== tmpB[0]) return W_YEAR
    if (tmpA[1] !== tmpB[1]) return W_MONTH
    return W_DAY
  }
  for (let k = 0; k < SPANS.length; k++) {
    const s = SPANS[k]!
    if (Math.floor(prevLocal / s) !== Math.floor(curLocal / s)) return 10 - k
  }
  return 0
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const tmpC = new Int32Array(3)

function pad2(n: number): string {
  return n < 10 ? '0' + n : String(n)
}

/** Label for a time-axis tick, chosen by boundary weight. */
export function formatTickLabel(local: number, weight: number): string {
  const days = Math.floor(local / 86400)
  civilFromDays(days, tmpC)
  if (weight >= W_YEAR) return String(tmpC[0])
  if (weight === W_MONTH) return MONTHS[tmpC[1]! - 1]!
  if (weight === W_DAY) return String(tmpC[2])
  const sod = local - days * 86400
  const h = Math.floor(sod / 3600)
  const m = Math.floor((sod % 3600) / 60)
  const s = Math.floor(sod % 60)
  return weight >= 3 ? `${pad2(h)}:${pad2(m)}` : `${pad2(h)}:${pad2(m)}:${pad2(s)}`
}

/** Full label for the crosshair time box. */
export function formatCrosshairTime(local: number, iv: Interval): string {
  const days = Math.floor(local / 86400)
  civilFromDays(days, tmpC)
  const dow = DOW[(((days + 4) % 7) + 7) % 7]
  const date = `${dow} ${tmpC[2]} ${MONTHS[tmpC[1]! - 1]} '${String(tmpC[0]).slice(2)}`
  if (!isIntraday(iv)) return date
  const sod = local - days * 86400
  const hm = `${pad2(Math.floor(sod / 3600))}:${pad2(Math.floor((sod % 3600) / 60))}`
  return iv.unit === 's' ? `${date}  ${hm}:${pad2(Math.floor(sod % 60))}` : `${date}  ${hm}`
}

/** "mm:ss" or "h:mm:ss" countdown. */
export function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  return h > 0 ? `${h}:${pad2(m)}:${pad2(r)}` : `${pad2(m)}:${pad2(r)}`
}

/**
 * UTC second at which the bar opened at `open` closes. Intraday intervals are fixed
 * length; months are calendar months in the zone.
 */
export function barCloseTime(open: number, iv: Interval, tz: TimeZone): number {
  if (iv.unit !== 'M') return open + intervalSeconds(iv)
  const off = tz.offset(open)
  civilFromDays(Math.floor((open + off) / 86400), tmpC)
  let y = tmpC[0]!
  let m = tmpC[1]! + iv.count
  while (m > 12) {
    m -= 12
    y++
  }
  return daysFromCivil(y, m, 1) * 86400 - off
}

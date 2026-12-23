// The date of a good-till-date order: which days it can be, and the one it
// starts with. An order never outlives the options it is for. Pure; unit tested.
import { easternDate } from '@tasty-desk/core/orders'
import { optionTerms } from './options'
import type { TicketDraft } from './ticket'

/** The earliest expiration of the staged options, "2026-12-24". */
const expirationOf = (d: Pick<TicketDraft, 'legs'>) =>
  d.legs
    .flatMap((l) => optionTerms(l.instrument.symbol)?.expiration ?? [])
    .sort()
    .at(0)

/** The days it can be good till: from today, to the earliest expiration when there is one. */
export function gtdRange(d: Pick<TicketDraft, 'legs'>, now = Date.now()): { min: string; max?: string } {
  const min = easternDate(now)
  const max = expirationOf(d)
  return { min, max: max && max < min ? min : max }
}

/** A week from today, or the expiration when that comes first. */
export function gtdDefault(d: Pick<TicketDraft, 'legs'>, now = Date.now()): string {
  const { max } = gtdRange(d, now)
  const week = easternDate(now, 7)
  return max && max < week ? max : week
}

/** The date a draft keeps when its legs or the day change: its own, brought back into the range. */
export function withGtd(d: TicketDraft, now = Date.now()): TicketDraft {
  if (d.tif !== 'GTD') return d.gtdDate === undefined ? d : { ...d, gtdDate: undefined }
  const { min, max } = gtdRange(d, now)
  const date = !d.gtdDate ? gtdDefault(d, now) : max && d.gtdDate > max ? max : d.gtdDate < min ? min : d.gtdDate
  return date === d.gtdDate ? d : { ...d, gtdDate: date }
}

/** A day for the date picker, at noon of the phone's own calendar, so no time zone or clock change moves it. */
export function dayToDate(day: string): Date {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(y, m - 1, d, 12)
}

/** The day picked, as its owner saw it. */
export const dateToDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

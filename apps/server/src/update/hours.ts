// When US stocks and futures both stand still. The server has no market
// calendar, so this is a rule of its own, on New York time:
// - the daily futures break, Monday to Thursday, 17:00 to 18:00
// - the weekend, from the end of Friday's after-hours trading (20:00) to
//   Sunday's futures open (18:00)
// with some minutes kept at both ends. A holiday counts as an ordinary day:
// that only waits longer. In the daily break stocks still trade after hours at
// some brokers; the regular session is over since 16:00.

const NY = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

export function marketsClosed(at: number): boolean {
  const p = Object.fromEntries(NY.formatToParts(at).map((x) => [x.type, x.value]))
  const t = Number(p.hour) * 60 + Number(p.minute)
  switch (p.weekday) {
    case 'Sat':
      return true
    case 'Sun':
      return t < 17 * 60 + 45
    case 'Fri':
      return t >= 20 * 60 + 5
    default:
      return t >= 17 * 60 + 5 && t < 17 * 60 + 45
  }
}

export const WHEN_CLOSED = 'Monday to Thursday from 17:05 to 17:45 New York time, or at the weekend'

/** A time for the user, in this computer's own time zone. */
export const when = (at: number) => new Date(at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })

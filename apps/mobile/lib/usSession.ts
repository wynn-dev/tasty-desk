// The regular session of US stocks: 9:30 to 16:00 in New York, Monday to Friday,
// less the days and the early ends below. Only Close asks for it (lib/closePosition.ts).
//
// The days are the NYSE's own table (nyse.com/trade/hours-calendars), not worked
// out by rule. Outside the years it is written and tested for nothing is known,
// and nothing is guessed. What no calendar has: a halt in one stock, and a day
// the exchange closes without notice.

/** First and last year of the table. */
export const FIRST_YEAR = 2026
export const LAST_YEAR = 2028

const CLOSED: ReadonlySet<string> = new Set([
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
  // New Year's Day 2028 is a Saturday, for which no other day is closed
  '2028-01-17', '2028-02-21', '2028-04-14', '2028-05-29', '2028-06-19', '2028-07-04', '2028-09-04', '2028-11-23', '2028-12-25'
])
/** These end at 13:00. */
const EARLY: ReadonlySet<string> = new Set(['2026-11-27', '2026-12-24', '2027-11-26', '2028-07-03', '2028-11-24'])

const NEW_YORK = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

export type Session = 'open' | 'closed' | 'unknown'

/** Whether US stocks trade in their regular session at this moment (ms since the epoch). */
export function usSession(at: number): Session {
  if (!Number.isFinite(at)) return 'unknown'
  const p = Object.fromEntries(NEW_YORK.formatToParts(at).map((x) => [x.type, x.value]))
  const year = Number(p.year)
  const minutes = Number(p.hour) * 60 + Number(p.minute)
  if (!(year >= FIRST_YEAR && year <= LAST_YEAR) || !Number.isFinite(minutes)) return 'unknown'
  const day = `${p.year}-${p.month}-${p.day}`
  if (p.weekday === 'Sat' || p.weekday === 'Sun' || CLOSED.has(day)) return 'closed'
  return minutes >= 9 * 60 + 30 && minutes < (EARLY.has(day) ? 13 : 16) * 60 ? 'open' : 'closed'
}

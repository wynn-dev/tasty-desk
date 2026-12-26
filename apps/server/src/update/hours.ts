// When US stocks and futures both stand still: the weekend, from the end of
// Friday's after-hours trading (20:00 New York time) to Sunday's futures open
// (18:00), with some minutes kept at both ends. The daily futures break doesn't
// count, as stocks trade after hours then. The server has no market calendar:
// a holiday counts as an ordinary day, which only waits longer.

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
      return false
  }
}

export const AT_THE_WEEKEND = 'It installs by itself this weekend while markets are closed (Friday 8:05 PM to Sunday 5:45 PM New York time).'

/** A time for the user, in this computer's own time zone. */
export const when = (at: number) => new Date(at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })

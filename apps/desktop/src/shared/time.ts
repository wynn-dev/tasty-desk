const ET_TIME = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const ET_DAY = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric' })

/** "14:32 ET", or "Dec 19 14:32 ET" when not today (same zone as the clock). */
export const fmtAsOf = (t: number, now = Date.now()) => {
  const day = ET_DAY.format(t)
  return `${day === ET_DAY.format(now) ? '' : `${day} `}${ET_TIME.format(t)} ET`
}

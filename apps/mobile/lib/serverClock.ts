// What time it is at the server. Only Close asks (lib/closePosition.ts): what
// else has a time limit is timed by the server, or measured from a moment on
// this phone.
//
// It is never one moment but a span, and whoever asks must be right at both its
// ends. What the server stamped says that it is at least that late there: a
// quote can have been on its way for seconds. How late it can be at most is
// known from a review alone, which was made after it was asked for (`Trip`).
// Whatever else is known can make the span wider, and never narrower.
const MINUTE = 60_000
/** As long as a review lasts. */
const KEPT_MS = 2 * MINUTE

/** Now, by both clocks of this phone: one can be set, and the other can stand still while it sleeps. */
export interface Moment {
  wall: number
  steady: number
}
export const moment = (): Moment => ({ wall: Date.now(), steady: performance.now() })
/** What passed since then, by the clock that says less and by the one that says more. */
function since(m: Moment, now: Moment) {
  const a = now.wall - m.wall
  const b = now.steady - m.steady
  return { least: Math.max(0, Math.min(a, b)), most: Math.max(a, b) }
}

/** The server's time is from the one to the other. */
export interface Span {
  from: number
  to: number
}
/** One moment of the server's, between two of this phone's. */
export interface Trip {
  server: number
  asked: Moment
  answered: Moment
}

let last: { server: number; at: Moment } | undefined

/** The server's time when it sent what is here now. */
export function noteServerTime(server: number) {
  last = Number.isFinite(server) ? { server, at: moment() } : undefined
}
/** Another server, or none. */
export const forgetServerTime = () => {
  last = undefined
}

/**
 * The server's time now. What is signed needs the `trip` of its own review.
 * Undefined when nothing came from there in the last two minutes, that review is
 * older, or all that is known, this phone's clock too, is not within a minute.
 */
export function serverNow(trip?: Trip): Span | undefined {
  if (!last) return undefined
  const now = moment()
  const passed = since(last.at, now)
  if (passed.most > KEPT_MS) return undefined
  const at = [now.wall, last.server + passed.least, last.server + passed.most]
  if (trip) {
    const kept = since(trip.asked, now).most
    if (kept > KEPT_MS) return undefined
    at.push(trip.server + since(trip.answered, now).least, trip.server + kept)
  }
  const from = Math.min(...at)
  const to = Math.max(...at)
  return to - from <= MINUTE ? { from, to } : undefined
}

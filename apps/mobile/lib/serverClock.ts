// Whether this phone's clock can be believed, by the server's own time: every
// quote batch carries it, and so does every review. Only Close asks
// (lib/closePosition.ts): what else has a time limit is timed by the server, or
// measured from a moment on this phone.
const MINUTE = 60_000
/** As long as a review lasts. Older, and the phone's clock can have been changed since. */
const KEPT_MS = 2 * MINUTE

let last: { server: number; phone: number } | undefined

/** The server's time, just received. */
export function noteServerTime(server: number, phone = Date.now()) {
  last = Number.isFinite(server) ? { server, phone } : undefined
}
/** Another server, or none. */
export const forgetServerTime = () => {
  last = undefined
}

/** The server's time now; undefined when nothing came from there in the last two minutes, or this phone's is more than a minute off. */
export function serverNow(now = Date.now()): number | undefined {
  if (!last) return undefined
  const age = now - last.phone
  const off = last.server - last.phone
  return age >= 0 && age <= KEPT_MS && Math.abs(off) <= MINUTE ? now + off : undefined
}

/** One moment of the server's between two of this phone's, to the same minute: a review is made after it was asked for, and before its answer is here. */
export const madeBetween = (server: number, asked: number, answered: number) => server >= asked - MINUTE && server <= answered + MINUTE

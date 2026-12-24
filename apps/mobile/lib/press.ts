// When a press on a button that sends, approves or confirms means it: only once
// what the button stands for has been in view long enough to be seen. So the
// second tap of a double tap never answers what the first one brought up, and
// one press answers one thing. Pure; unit tested.
import { SEEN_MS } from './answers'

export interface PressRule {
  /** what it stands for came into view and can be pressed, or changed: seen from here on */
  shown(): void
  /** out of view, or off */
  hidden(): void
  /** Does this press count? Asked once per press. `began`: when it did, if that was earlier (a swipe) */
  counts(began?: number): boolean
}

export function pressRule(now: () => number): PressRule {
  let since = Infinity
  return {
    shown: () => void (since = now()),
    hidden: () => void (since = Infinity),
    counts(began = now()) {
      if (began - since < SEEN_MS) return false
      // answered: whatever is next is seen first
      since = now()
      return true
    }
  }
}

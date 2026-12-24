// When a press on a button that sends, approves or confirms means it: only one
// that began after what the button stands for had been in view long enough to
// be seen. So the second tap of a double tap never answers what the first one
// brought up, and one press answers one thing. Pure; unit tested.
import { SEEN_MS } from './answers'

export interface PressRule {
  /** what it stands for came into view and can be pressed, or changed: seen from here on */
  shown(): void
  /** out of view, or off */
  hidden(): void
  /** a finger went down on it */
  down(): void
  /** ... and was taken over by a scroll */
  cancelled(): void
  /** Does this click count? Asked once per click. One without a finger (VoiceOver) begins now. */
  counts(): boolean
}

export function pressRule(now: () => number): PressRule {
  let since = Infinity
  let began: number | undefined
  return {
    shown: () => void (since = now()),
    hidden: () => void (since = Infinity),
    down: () => void (began = now()),
    cancelled: () => void (began = undefined),
    counts() {
      const at = began ?? now()
      began = undefined
      if (at - since < SEEN_MS) return false
      // answered: whatever is next is seen first
      since = now()
      return true
    }
  }
}

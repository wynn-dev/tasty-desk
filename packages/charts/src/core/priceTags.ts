/** A price tag on the axis: the y its price stands at, and its height. */
export interface PriceTag {
  y: number
  h: number
}

/** From a tag's top to its price: half of one line of text. A taller tag grows downwards. */
const HALF = 9

/**
 * The top of each tag, placed so that none covers another. `pin` (the last price) keeps its place;
 * the rest stay in price order and move up or down only as far as they must. Near an edge of the
 * pane they all move in, `pin` too. In a pane too low for them all `pin` comes first, then the
 * tags in the order given; one that no longer fits is null.
 */
export function placeTags(tags: readonly PriceTag[], pin: number, top: number, bottom: number): (number | null)[] {
  let room = Math.floor(bottom) - Math.ceil(top)
  const fits = (i: number) => tags[i]!.h <= room && ((room -= tags[i]!.h), true)
  const pinned = pin >= 0 && fits(pin)
  const kept = tags.map((_, i) => (i === pin ? pinned : fits(i)))
  const tops = tags.map((t) => Math.round(t.y - HALF))
  // at the same price, the pinned one stands under the others: its tag grows downwards
  const order = tags.map((_, i) => i).filter((i) => kept[i]).sort((a, b) => tags[a]!.y - tags[b]!.y || Number(a === pin) - Number(b === pin) || a - b)
  const down = (from: number) => {
    for (let k = from + 1; k < order.length; k++) {
      const above = order[k - 1]!
      tops[order[k]!] = Math.max(tops[order[k]!]!, tops[above]! + tags[above]!.h)
    }
  }
  const up = (from: number) => {
    for (let k = from - 1; k >= 0; k--) {
      const i = order[k]!
      tops[i] = Math.min(tops[i]!, tops[order[k + 1]!]! - tags[i]!.h)
    }
  }
  const at = Math.max(0, order.indexOf(pin))
  up(at)
  down(at)
  const last = order.length - 1
  if (last < 0) return tags.map(() => null)
  const low = order[last]!, high = order[0]!
  const lowest = Math.floor(bottom) - tags[low]!.h
  if (tops[low]! > lowest) {
    tops[low] = lowest
    up(last)
  }
  if (tops[high]! < Math.ceil(top)) {
    tops[high] = Math.ceil(top)
    down(0)
  }
  return tops.map((t, i) => (kept[i] ? t : null))
}

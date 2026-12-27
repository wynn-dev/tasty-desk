// One price scale for the strikes and the chart beside them. The rows make the
// scale: every row is equally high and stands at its strike's price, dearest at
// the top, and a price between two strikes stands between their rows. Where the
// strikes get further apart the same height is more money. Pure; unit tested.

/** Strikes from the top row down. */
export type Strikes = readonly number[]

/** Where a price stands, in rows from the top; a row's own middle is its number and a half. The end steps go on past the ends. */
export function rowOf(strikes: Strikes, price: number | undefined): number | undefined {
  const n = strikes.length
  if (price === undefined || !Number.isFinite(price) || n < 2) return undefined
  // the first strike at or under the price
  let lo = 1
  let hi = n - 1
  while (lo < hi) {
    const m = (lo + hi) >> 1
    if (strikes[m] <= price) hi = m
    else lo = m + 1
  }
  return lo - 0.5 + (strikes[lo - 1] - price) / (strikes[lo - 1] - strikes[lo])
}

/** The price at a place in the rows: `rowOf` the other way round. */
export function priceAt(strikes: Strikes, row: number): number | undefined {
  const n = strikes.length
  if (n < 2) return undefined
  const i = Math.max(0, Math.min(n - 2, Math.floor(row - 0.5)))
  return strikes[i] - (row - 0.5 - i) * (strikes[i] - strikes[i + 1])
}

/**
 * How far a strike's text moves so that the price's tag does not cover it.
 * `d`: from the middle of the tag to the middle of the row; `need`: the least
 * the two may be apart. `was`: where it moved last time, which it keeps while
 * the price is about on the strike, so it does not jump from side to side.
 */
export function dodge(d: number, need: number, was = 0): number {
  if (Math.abs(d) >= need) return 0
  const down = Math.abs(d) < 3 && was ? was > 0 : d > 0
  return (down ? need : -need) - d
}


/** The name of a line across the rows. */
export interface Named {
  y: number
  text: string
  /** the side of its line the name stands on */
  up: boolean
}

/** The names that find room, those given first first; one that would cover another goes to the other side of its line, or is left out. */
export function placeNames(names: readonly Named[], height: number): Named[] {
  const out: Named[] = []
  const at = (n: Named) => (n.up ? n.y - height : n.y)
  for (const n of names) {
    const free = [n, { ...n, up: !n.up }].find((x) => out.every((o) => Math.abs(at(x) - at(o)) >= height))
    if (free) out.push(free)
  }
  return out
}

import type { TimeSale } from '@shared/types'

const MAX = 300

export interface Print extends TimeSale {
  /** the buyer's side, else against the trade before it, also one too small to be listed */
  dir: 1 | -1 | 0
}

/** The newest trades of one symbol, newest first, and the list as it was when someone began to read it. */
export class Tape {
  /** Trades of `min` and up. The small ones never push them out. */
  private rows: Print[] = []
  /** Every trade, for when `min` is lowered. */
  private recent: Print[] = []
  private held: Print[] | undefined
  private last: number | undefined
  /** listed since `hold` */
  fresh = 0

  constructor(private min = 0) {}

  /** What to show: it stays the same list from `hold` until `release`. */
  get shown(): readonly Print[] {
    return this.held ?? this.rows
  }
  get reading() {
    return !!this.held
  }

  /** `items` oldest first, as they come. */
  add(items: readonly TimeSale[]) {
    const all: Print[] = []
    for (const t of items) {
      const move = this.last === undefined ? 0 : Math.sign(t.price - this.last)
      all.push({ ...t, dir: t.side === 'BUY' ? 1 : t.side === 'SELL' ? -1 : (move as Print['dir']) })
      this.last = t.price
    }
    all.reverse()
    const big = this.passing(all)
    this.recent = all.concat(this.recent).slice(0, MAX)
    if (!big.length) return
    this.rows = big.concat(this.rows).slice(0, MAX)
    if (this.held) this.fresh += big.length
  }

  hold() {
    this.held ??= this.rows
  }

  release() {
    this.held = undefined
    this.fresh = 0
  }

  /** Goes back to the newest: it is another list now. */
  setMin(min: number) {
    if (min === this.min) return
    const more = min < this.min
    this.min = min
    // Listed ones no longer among the recent are all older than those.
    const recent = new Set(this.recent)
    this.rows = more ? this.passing(this.recent).concat(this.rows.filter((t) => !recent.has(t))).slice(0, MAX) : this.passing(this.rows)
    this.release()
  }

  private passing(list: Print[]) {
    return this.min > 0 ? list.filter((t) => t.size >= this.min) : list
  }
}

import type { Quote, WatchItem, Watchlist } from '@shared/types'
import { applyEdit, type WatchlistEdit } from '@shared/watchlists'
import type { Sort, SortValue } from '../components/sort'
import type { WatchlistColumnId } from './watchlistLayout'

export type WatchSort = Sort<WatchlistColumnId | 'sym'>

/** What a row shows of a quote: the last price (without one, the middle of the market) and its change since the close. */
export function pricesOf(q: Quote | undefined) {
  const last = q?.last ?? (q?.bid !== undefined && q?.ask !== undefined ? (q.bid + q.ask) / 2 : undefined)
  const chg = last !== undefined && q?.prevClose ? last - q.prevClose : q?.change
  return { last, chg, pct: chg !== undefined && q?.prevClose ? chg / q.prevClose : undefined }
}

export function sortValue(item: WatchItem, q: Quote | undefined, by: WatchSort['by']): SortValue {
  switch (by) {
    case 'sym':
      return item.symbol
    case 'last':
    case 'chg':
    case 'pct':
      return pricesOf(q)[by]
    case 'vol':
      return q?.volume
    default:
      return q?.[by]
  }
}

/** The move that puts row `from` in the gap above row `gap` (`items.length`: below the last); undefined where it already is. */
export function moveTo(list: string, items: readonly WatchItem[], from: number, gap: number): (WatchlistEdit & { op: 'move' }) | undefined {
  if (gap === from || gap === from + 1 || gap < 0 || gap > items.length || !items[from]) return
  // As the iPhone app says it: next to the row whose place it takes.
  const after = gap > from
  return { op: 'move', list, symbol: items[from].symbol, anchor: items[after ? gap - 1 : gap]!.symbol, after }
}

/** One thing done to a list here, and how to take it back. */
export interface Step {
  list: string
  undo: WatchlistEdit
  redo: WatchlistEdit
  /** of a removal: the symbols drawn above it, the nearest first, which a sorted list has in another order */
  below?: string[]
}

/** The step that makes `e` on `items`, the list as it is now. */
export function stepOf(e: WatchlistEdit & { op: 'add' | 'remove' | 'move' }, items: readonly WatchItem[]): Step | undefined {
  if (e.op === 'add') return { list: e.list, undo: { op: 'remove', list: e.list, symbol: e.item.symbol }, redo: e }
  const at = items.findIndex((i) => i.symbol === e.symbol)
  if (at < 0) return
  const above = items.slice(0, at).map((i) => i.symbol).reverse()
  if (e.op === 'remove') return { list: e.list, undo: { op: 'add', list: e.list, item: items[at]!, above }, redo: e }
  const next = at ? above[0]! : items[1]?.symbol
  return next === undefined ? undefined : { list: e.list, undo: { op: 'move', list: e.list, symbol: e.symbol, anchor: next, after: at > 0 }, redo: e }
}

const MOST = 50

/** What Undo and Redo do in one panel, for the list it shows. */
export class Steps {
  private past: Step[] = []
  private future: Step[] = []

  did(step: Step) {
    const last = this.past.at(-1)
    // A row moved up five places by the keyboard goes back in one step.
    if (step.redo.op === 'move' && last?.redo.op === 'move' && last.list === step.list && last.redo.symbol === step.redo.symbol && !this.future.length) last.redo = step.redo
    else this.past = [...this.past, step].slice(-MOST)
    this.future = []
  }

  /** The next step to take back, or to make again, in `list`: one that changes nothing any more (never saved, or done elsewhere) is passed over. */
  take(what: 'undo' | 'redo', list: string, lists: Watchlist[], only?: Step): Step | undefined {
    const [from, to] = what === 'undo' ? [this.past, this.future] : [this.future, this.past]
    for (let i = from.length - 1; i >= 0; i--) {
      const step = from[i]!
      if (step.list !== list || (only && step !== only)) continue
      from.splice(i, 1)
      if (applyEdit(lists, step[what]) === lists) continue
      to.push(step)
      return step
    }
    return
  }

  /** It could not be saved: it is the next one again. */
  failed(what: 'undo' | 'redo', step: Step) {
    const [from, to] = what === 'undo' ? [this.past, this.future] : [this.future, this.past]
    if (to.includes(step)) to.splice(to.indexOf(step), 1)
    from.push(step)
  }

  /** The lists have other names now; undefined = it is gone, and its steps with it. */
  renamed(nameNow: (list: string) => string | undefined) {
    const named = (steps: Step[]) =>
      steps.flatMap((s) => {
        const list = nameNow(s.list)
        if (list === undefined) return []
        // changed in place: a step being taken back now is still the same one
        if (list !== s.list) Object.assign(s, { list, undo: { ...s.undo, list }, redo: { ...s.redo, list } })
        return [s]
      })
    this.past = named(this.past)
    this.future = named(this.future)
  }
}

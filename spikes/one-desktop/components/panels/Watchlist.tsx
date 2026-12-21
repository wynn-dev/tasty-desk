import * as UI from 'one/ui'
import { memo, useCallback, useSyncExternalStore } from 'react'
import { bound, flashRef, T } from '../../lib/bound'
import { flags } from '../../lib/flags'
import { dir, pct, px, signed, vol } from '../../lib/format'
import { useFlash, useQuote, useSubscriptions } from '../../lib/hooks'
import { benchSymbols, getQuote, subscribeSymbol } from '../../lib/market'
import { FixedList } from '../FixedList'

const SYMS = benchSymbols(150)
const ROW_H = 21

/** React-state row: re-renders on every coalesced tick of its symbol (like Electron). */
const WatchRow = memo(function WatchRow({ sym }: { sym: string }) {
  const q = useQuote(sym)
  const last = useFlash<HTMLSpanElement>(q?.last, 'c c-num')
  const bid = useFlash<HTMLSpanElement>(q?.bid, 'c c-num')
  const ask = useFlash<HTMLSpanElement>(q?.ask, 'c c-num')
  const chg = q ? q.last - q.prevClose : 0
  const cls = dir(chg)
  return (
    <div className="row">
      <span className="c c-sym">{sym}</span>
      <span ref={last} className="c c-num">
        <span className={cls}>{px(q?.last)}</span>
      </span>
      <span className={`c c-num ${cls}`}>{q ? signed(chg) : ''}</span>
      <span className={`c c-num ${cls}`}>{q ? pct((chg / q.prevClose) * 100) : ''}</span>
      <span ref={bid} className="c c-num">
        {px(q?.bid)}
      </span>
      <span ref={ask} className="c c-num">
        {px(q?.ask)}
      </span>
      <span className="c c-num muted">{vol(q?.volume)}</span>
    </div>
  )
})

/** Bound row (TD_BOUND=1): text follows one/values; React re-renders only when the day's sign flips. */
const BoundWatchRow = memo(function BoundWatchRow({ sym }: { sym: string }) {
  const sub = useCallback((cb: () => void) => subscribeSymbol(sym, cb), [sym])
  const cls = useSyncExternalStore(sub, () => {
    const q = getQuote(sym)
    return q ? dir(q.last - q.prevClose) : ''
  })
  return (
    <div className="row">
      <span className="c c-sym">{sym}</span>
      <span ref={flashRef(sym, 'last', 'c c-num')} className="c c-num">
        <span className={cls}>{T(bound(sym, 'last'))}</span>
      </span>
      <span className={`c c-num ${cls}`}>{T(bound(sym, 'chg'))}</span>
      <span className={`c c-num ${cls}`}>{T(bound(sym, 'pct'))}</span>
      <span ref={flashRef(sym, 'bid', 'c c-num')} className="c c-num">
        {T(bound(sym, 'bid'))}
      </span>
      <span ref={flashRef(sym, 'ask', 'c c-num')} className="c c-num">
        {T(bound(sym, 'ask'))}
      </span>
      <span className="c c-num muted">{T(bound(sym, 'vol'))}</span>
    </div>
  )
})

const Row = flags.bound ? BoundWatchRow : WatchRow
const renderRow = (sym: string) => <Row sym={sym} />
const keyOf = (sym: string) => sym

export function Watchlist() {
  // like the Electron watchlist: subscribe every symbol, render the visible rows
  useSubscriptions(SYMS)
  return (
    <div className="panel-body">
      <div className="toolbar">
        <span className="link-chip" />
        <input className="sym-input" placeholder="ADD SYMBOL" />
        <span className="muted">Bench · {SYMS.length}</span>
      </div>
      <div className="thead">
        <span className="c c-sym">Symbol</span>
        <span className="c">Last</span>
        <span className="c">Chg</span>
        <span className="c">%</span>
        <span className="c">Bid</span>
        <span className="c">Ask</span>
        <span className="c">Vol</span>
      </div>
      {flags.noLists ? null : flags.list === 'plain' ? (
        <div className="list-fill" style={{ overflow: 'hidden' }}>
          {SYMS.slice(0, 48).map((s) => (
            <Row key={s} sym={s} />
          ))}
        </div>
      ) : flags.list === 'virtual' ? (
        <UI.VirtualList items={SYMS} itemKey={keyOf} estimatedRowHeight={ROW_H} overscan={4} style={{ flex: 1, minHeight: 0 }} renderItem={renderRow} />
      ) : (
        <FixedList items={SYMS} rowHeight={ROW_H} keyOf={keyOf} render={renderRow} />
      )}
    </div>
  )
}

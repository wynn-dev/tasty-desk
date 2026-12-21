import * as UI from 'one/ui'
import { memo, useCallback, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { bound, flashRef, T, type Field } from '../../lib/bound'
import { flags } from '../../lib/flags'
import { px } from '../../lib/format'
import { useFlash, useQuote, useSubscriptions } from '../../lib/hooks'
import { chainFor, getQuote, subscribeSymbol, type ChainRow } from '../../lib/market'
import { FixedList } from '../FixedList'

const ROW_H = 21
const sideStyle = { display: 'flex', minWidth: 0, alignSelf: 'stretch', alignItems: 'center' } as const

/** React-state cells: re-render on every coalesced tick of the contract (like Electron). */
function Side({ sym, itm, call }: { sym: string; itm: boolean; call: boolean }) {
  const q = useQuote(sym)
  const bid = useFlash<HTMLSpanElement>(q?.bid, 'c c-num c-q')
  const ask = useFlash<HTMLSpanElement>(q?.ask, 'c c-num c-q')
  const cells = [
    <span key="oi" className="c c-num muted col-wide">{q?.oi ?? ''}</span>,
    <span key="iv" className="c c-num col-wide">{q?.iv !== undefined ? (q.iv * 100).toFixed(1) : ''}</span>,
    <span key="d" className="c c-num">{px(q?.delta)}</span>,
    <span key="b" ref={bid} className="c c-num c-q">{px(q?.bid)}</span>,
    <span key="a" ref={ask} className="c c-num c-q">{px(q?.ask)}</span>
  ]
  if (!call) cells.reverse()
  return <div style={sideStyle} className={itm ? 'side-cells itm' : 'side-cells'}>{cells}</div>
}

/** Bound cells (TD_BOUND=1): text follows one/values, no React render per tick. */
function BoundSide({ sym, itm, call }: { sym: string; itm: boolean; call: boolean }) {
  const cell = (f: Field, cls: string, flash = false): ReactNode => (
    <span key={f} ref={flash ? flashRef(sym, f, cls) : undefined} className={cls}>
      {T(bound(sym, f))}
    </span>
  )
  const cells = [cell('oi', 'c c-num muted col-wide'), cell('iv', 'c c-num col-wide'), cell('delta', 'c c-num'), cell('bid', 'c c-num c-q', true), cell('ask', 'c c-num c-q', true)]
  if (!call) cells.reverse()
  return <div style={sideStyle} className={itm ? 'side-cells itm' : 'side-cells'}>{cells}</div>
}

const SideImpl = flags.bound ? BoundSide : Side

const StrikeRow = memo(function StrikeRow({ row, spot, atmLine }: { row: ChainRow; spot: number; atmLine: boolean }) {
  return (
    <div className={atmLine ? 'row atm-line' : 'row'}>
      <SideImpl sym={row.call} itm={row.strike < spot} call />
      <span className="c c-strike">{row.strike}</span>
      <SideImpl sym={row.put} itm={row.strike > spot} call={false} />
    </div>
  )
})

const keyOf = (r: ChainRow) => r.strike

/** Underlying last, in its own component so a tick re-renders only this span. */
function Spot({ symbol }: { symbol: string }) {
  const u = useQuote(symbol)
  return <span style={{ fontWeight: 600 }}>{px(u?.last)}</span>
}

export function OptionChain({ symbol }: { symbol: string }) {
  const chain = chainFor(symbol)
  const syms = useMemo(() => chain.rows.flatMap((r) => [r.call, r.put]), [chain])
  useSubscriptions(syms)
  useSubscriptions([symbol])
  // ATM boundary: index of the last strike at or below spot. The panel only
  // re-renders when the underlying crosses a strike, not on every tick.
  const sub = useCallback((cb: () => void) => subscribeSymbol(symbol, cb), [symbol])
  const atmIdx = useSyncExternalStore(sub, () => {
    const s = getQuote(symbol)?.last ?? 0
    let i = -1
    for (const r of chain.rows) if (r.strike <= s) i++
    return i
  })
  const spot = chain.rows[atmIdx]?.strike ?? 0
  const spotKey = spot + chain.step / 2 // ITM test only flips at the ATM boundary
  const renderRow = useCallback((r: ChainRow, i: number) => <StrikeRow row={r} spot={spotKey} atmLine={i === atmIdx} />, [atmIdx, spotKey])
  const first = Math.max(0, atmIdx - 12)
  return (
    <div className="panel-body chain">
      <div className="toolbar">
        <span className="link-chip" />
        <input className="sym-input" defaultValue={symbol} />
        <Spot symbol={symbol} />
        <span className="spacer" />
        <div className="seg">
          <span className="seg-b">±6</span>
          <span className="seg-b">±12</span>
          <span className="seg-b">±20</span>
          <span className="seg-b seg-on">±40</span>
        </div>
      </div>
      <div className="thead">
        <span className="c col-wide">OI</span>
        <span className="c col-wide">IV</span>
        <span className="c">Δ</span>
        <span className="c">Bid</span>
        <span className="c">Ask</span>
        <span className="c c-strike" style={{ background: 'transparent', color: 'var(--muted)', fontWeight: 400 }}>
          Strike
        </span>
        <span className="c">Bid</span>
        <span className="c">Ask</span>
        <span className="c">Δ</span>
        <span className="c col-wide">IV</span>
        <span className="c col-wide">OI</span>
      </div>
      <div className="sub-head">
        <span className="c side-cells" style={{ textAlign: 'center' }}>CALLS</span>
        <span className="c c-strike" style={{ background: 'transparent' }} />
        <span className="c side-cells" style={{ textAlign: 'center' }}>PUTS</span>
      </div>
      {flags.noLists ? null : flags.list === 'plain' ? (
        <div className="list-fill" style={{ overflow: 'hidden' }}>
          {chain.rows.slice(first, first + 48).map((r, k) => renderRow(r, first + k))}
        </div>
      ) : flags.list === 'virtual' ? (
        <UI.VirtualList items={chain.rows} itemKey={keyOf} estimatedRowHeight={ROW_H} overscan={4} initialIndex={first} style={{ flex: 1, minHeight: 0 }} renderItem={renderRow} />
      ) : (
        <FixedList items={chain.rows} rowHeight={ROW_H} keyOf={keyOf} render={renderRow} initialIndex={first} />
      )}
    </div>
  )
}

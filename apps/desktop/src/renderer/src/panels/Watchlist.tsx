import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Instrument, Quote, WatchItem, Watchlist as WL } from '@shared/types'
import { tasty } from '../api'
import { cleanError, Empty, flashCell, LinkPicker, SymbolInput, Toolbar, useVirtualRange, Icon } from '../components/common'
import { fmtInt, fmtPct, fmtPrice, fmtSigned, signClass } from '../format'
import { setLinked, useLinked, useSettings } from '../store/app'
import { getQuote, subscribeQuote, useQuoteSubscriptions } from '../store/quotes'
import type { BaseParams, PanelProps } from './types'

const ROW_H = 22

export interface WatchlistParams extends BaseParams {
  list?: string
}

function setCellText(td: HTMLTableCellElement, text: string) {
  const n = td.firstChild
  if (n && n.nodeType === 3) (n as Text).data = text
  else td.textContent = text
}

const Row = memo(function Row({
  item,
  selected,
  onSelect,
  onRemove
}: {
  item: WatchItem
  selected: boolean
  onSelect: (i: WatchItem) => void
  onRemove: (i: WatchItem) => void
}) {
  const lastRef = useRef<HTMLTableCellElement>(null)
  const chgRef = useRef<HTMLTableCellElement>(null)
  const pctRef = useRef<HTMLTableCellElement>(null)
  const bidRef = useRef<HTMLTableCellElement>(null)
  const askRef = useRef<HTMLTableCellElement>(null)
  const volRef = useRef<HTMLTableCellElement>(null)
  const hiRef = useRef<HTMLTableCellElement>(null)
  const loRef = useRef<HTMLTableCellElement>(null)

  useLayoutEffect(() => {
    let prevLast: number | undefined
    let prevBid: number | undefined
    let prevAsk: number | undefined
    let prevLastTxt = ''
    let prevChgTxt = ''
    let prevPctTxt = ''
    let prevBidTxt = ''
    let prevAskTxt = ''
    let prevVolTxt = ''
    let prevHiTxt = ''
    let prevLoTxt = ''
    let prevCls = ''
    let seeded = false

    const apply = (q: Quote | undefined) => {
      const ref = q?.prevClose
      const last = q?.last ?? (q?.bid !== undefined && q?.ask !== undefined ? (q.bid + q.ask) / 2 : undefined)
      const chg = last !== undefined && ref ? last - ref : q?.change
      const pct = chg !== undefined && ref ? chg / ref : undefined
      const cls = signClass(chg)

      const lastEl = lastRef.current
      if (lastEl) {
        const txt = fmtPrice(last)
        if (txt !== prevLastTxt) {
          prevLastTxt = txt
          setCellText(lastEl, txt)
        }
        if (cls !== prevCls) {
          if (prevCls) lastEl.classList.remove(prevCls)
          if (cls) lastEl.classList.add(cls)
        }
        if (seeded && prevLast !== undefined && last !== undefined && last !== prevLast) {
          flashCell(lastEl, last > prevLast ? 1 : -1)
        }
        prevLast = last
      }

      const chgEl = chgRef.current
      if (chgEl) {
        const txt = fmtSigned(chg)
        if (txt !== prevChgTxt) {
          prevChgTxt = txt
          setCellText(chgEl, txt)
        }
        if (cls !== prevCls) chgEl.className = cls ? `num ${cls}` : 'num'
      }

      const pctEl = pctRef.current
      if (pctEl) {
        const txt = fmtPct(pct)
        if (txt !== prevPctTxt) {
          prevPctTxt = txt
          setCellText(pctEl, txt)
        }
        if (cls !== prevCls) pctEl.className = cls ? `num ${cls}` : 'num'
      }

      prevCls = cls

      const bid = q?.bid
      const bidEl = bidRef.current
      if (bidEl) {
        const txt = fmtPrice(bid)
        if (txt !== prevBidTxt) {
          prevBidTxt = txt
          setCellText(bidEl, txt)
        }
        if (seeded && prevBid !== undefined && bid !== undefined && bid !== prevBid) {
          flashCell(bidEl, bid > prevBid ? 1 : -1)
        }
        prevBid = bid
      }

      const ask = q?.ask
      const askEl = askRef.current
      if (askEl) {
        const txt = fmtPrice(ask)
        if (txt !== prevAskTxt) {
          prevAskTxt = txt
          setCellText(askEl, txt)
        }
        if (seeded && prevAsk !== undefined && ask !== undefined && ask !== prevAsk) {
          flashCell(askEl, ask > prevAsk ? 1 : -1)
        }
        prevAsk = ask
      }

      const volEl = volRef.current
      if (volEl) {
        const txt = fmtInt(q?.volume)
        if (txt !== prevVolTxt) {
          prevVolTxt = txt
          setCellText(volEl, txt)
        }
      }

      const hiEl = hiRef.current
      if (hiEl) {
        const txt = q?.high !== undefined ? q.high.toFixed(2) : '—'
        if (txt !== prevHiTxt) {
          prevHiTxt = txt
          setCellText(hiEl, txt)
        }
      }

      const loEl = loRef.current
      if (loEl) {
        const txt = q?.low !== undefined ? q.low.toFixed(2) : '—'
        if (txt !== prevLoTxt) {
          prevLoTxt = txt
          setCellText(loEl, txt)
        }
      }

      seeded = true
    }

    apply(getQuote(item.streamerSymbol))
    return subscribeQuote(item.streamerSymbol, apply)
  }, [item.streamerSymbol])

  return (
    <tr className={selected ? 'selected' : ''} onClick={() => onSelect(item)}>
      <td className="sym">{item.symbol}</td>
      <td ref={lastRef} className="num">—</td>
      <td ref={chgRef} className="num">—</td>
      <td ref={pctRef} className="num">—</td>
      <td ref={bidRef} className="num">—</td>
      <td ref={askRef} className="num">—</td>
      <td ref={volRef} className="num muted">—</td>
      <td ref={hiRef} className="num muted">—</td>
      <td ref={loRef} className="num muted">—</td>
      <td className="actions">
        <button
          className="icon"
          title="Remove"
          onClick={(e) => {
            e.stopPropagation()
            onRemove(item)
          }}
          aria-label="Remove"
        >
          <Icon name="close" size={10} />
        </button>
      </td>
    </tr>
  )
})

export function Watchlist({ params, update, setTitle }: PanelProps<WatchlistParams>) {
  const settings = useSettings()
  const linked = useLinked(params.link)
  const lists = settings?.watchlists ?? []
  const current = lists.find((l) => l.name === params.list) ?? lists[0]
  const items = current?.items ?? []
  const [err, setErr] = useState<string | null>(null)
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null)

  const allSyms = useMemo(() => items.map((i) => i.streamerSymbol), [items])
  useQuoteSubscriptions(allSyms)
  const [start, end] = useVirtualRange(scrollEl, items.length, ROW_H)

  useEffect(() => setTitle(current ? `Watchlist · ${current.name}` : 'Watchlist'), [current?.name, setTitle])

  const save = (next: WL[]) => void tasty.updateSettings({ watchlists: next })
  const mutate = (fn: (items: WatchItem[]) => WatchItem[]) => {
    if (!current) return
    save(lists.map((l) => (l.name === current.name ? { ...l, items: fn(l.items) } : l)))
  }

  const add = (inst: Instrument) => {
    if (!current) {
      save([{ name: 'Main', items: [toItem(inst)] }])
      update({ list: 'Main' })
      return
    }
    mutate((items) => (items.some((i) => i.symbol === inst.symbol) ? items : [...items, toItem(inst)]))
  }

  const select = useCallback(
    (i: WatchItem) => setLinked(params.link, { symbol: i.symbol, instrumentType: i.instrumentType, streamerSymbol: i.streamerSymbol }),
    [params.link]
  )

  const importRemote = async () => {
    setErr(null)
    try {
      const remote = await tasty.remoteWatchlists()
      const names = new Set(lists.map((l) => l.name))
      const merged = [...lists, ...remote.map((r) => ({ ...r, name: names.has(r.name) ? `${r.name} (tt)` : r.name }))]
      save(merged)
    } catch (e) {
      setErr(cleanError(e))
    }
  }

  const newList = () => {
    const name = prompt('New watchlist name')?.trim()
    if (!name || lists.some((l) => l.name === name)) return
    save([...lists, { name, items: [] }])
    update({ list: name })
  }

  const deleteList = () => {
    if (!current || !confirm(`Delete watchlist "${current.name}"?`)) return
    save(lists.filter((l) => l.name !== current.name))
    update({ list: undefined })
  }

  return (
    <div className="panel">
      <Toolbar>
        <LinkPicker value={params.link} onChange={(link) => update({ link })} />
        <select value={current?.name ?? ''} onChange={(e) => (e.target.value === '__new' ? newList() : update({ list: e.target.value }))}>
          {lists.map((l) => (
            <option key={l.name} value={l.name}>
              {l.name}
            </option>
          ))}
          <option value="__new">New list…</option>
        </select>
        <SymbolInput onResolve={add} placeholder="Add symbol" />
        <span className="spacer" />
        <button onClick={() => void importRemote()} title="Import your tastytrade watchlists">
          Import
        </button>
        {current && (
          <button className="icon" onClick={deleteList} title="Delete this list">
            <Icon name="trash" />
          </button>
        )}
      </Toolbar>
      {err && <div className="error-box">{err}</div>}
      {!current?.items.length ? (
        <Empty>Type a symbol above: AAPL, /ES, /CL, SPY…</Empty>
      ) : (
        <div className="scroll" ref={setScrollEl}>
          <table className="grid wl">
            <thead>
              <tr>
                <th>Symbol</th>
                <th className="num">Last</th>
                <th className="num">Chg</th>
                <th className="num">%</th>
                <th className="num">Bid</th>
                <th className="num">Ask</th>
                <th className="num">Vol</th>
                <th className="num">High</th>
                <th className="num">Low</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {start > 0 && (
                <tr className="spacer-row" aria-hidden="true">
                  <td colSpan={10} style={{ height: start * ROW_H }} />
                </tr>
              )}
              {items.slice(start, end).map((i) => (
                <Row
                  key={i.symbol}
                  item={i}
                  selected={linked?.symbol === i.symbol}
                  onSelect={select}
                  onRemove={(x) => mutate((list) => list.filter((y) => y.symbol !== x.symbol))}
                />
              ))}
              {end < items.length && (
                <tr className="spacer-row" aria-hidden="true">
                  <td colSpan={10} style={{ height: (items.length - end) * ROW_H }} />
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function toItem(i: Instrument): WatchItem {
  return { symbol: i.symbol, instrumentType: i.instrumentType, streamerSymbol: i.streamerSymbol }
}

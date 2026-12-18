import { memo, useEffect, useState } from 'react'
import type { Instrument, WatchItem, Watchlist as WL } from '@shared/types'
import { tasty } from '../api'
import { cleanError, Empty, LinkPicker, PriceCell, SymbolInput, Toolbar } from '../components/common'
import { fmtInt, fmtPct, fmtSigned, signClass } from '../format'
import { setLinked, useLinked, useSettings } from '../store/app'
import { useQuote } from '../store/quotes'
import type { BaseParams, PanelProps } from './types'

export interface WatchlistParams extends BaseParams {
  list?: string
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
  const q = useQuote(item.streamerSymbol)
  const ref = q?.prevClose
  const last = q?.last ?? (q?.bid !== undefined && q?.ask !== undefined ? (q.bid + q.ask) / 2 : undefined)
  const chg = last !== undefined && ref ? last - ref : q?.change
  const pct = chg !== undefined && ref ? chg / ref : undefined
  const cls = signClass(chg)
  return (
    <tr className={selected ? 'selected' : ''} onClick={() => onSelect(item)}>
      <td className="sym">{item.symbol}</td>
      <PriceCell value={last} className={cls} />
      <td className={`num ${cls}`}>{fmtSigned(chg)}</td>
      <td className={`num ${cls}`}>{fmtPct(pct)}</td>
      <PriceCell value={q?.bid} />
      <PriceCell value={q?.ask} />
      <td className="num muted">{fmtInt(q?.volume)}</td>
      <td className="num muted">{q?.high !== undefined ? q.high.toFixed(2) : '—'}</td>
      <td className="num muted">{q?.low !== undefined ? q.low.toFixed(2) : '—'}</td>
      <td className="actions">
        <button
          className="icon"
          title="Remove"
          onClick={(e) => {
            e.stopPropagation()
            onRemove(item)
          }}
        >
          ×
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
  const [err, setErr] = useState<string | null>(null)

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

  const select = (i: WatchItem) => setLinked(params.link, { symbol: i.symbol, instrumentType: i.instrumentType, streamerSymbol: i.streamerSymbol })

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
            🗑
          </button>
        )}
      </Toolbar>
      {err && <div className="error-box">{err}</div>}
      {!current?.items.length ? (
        <Empty>Type a symbol above: AAPL, /ES, /CL, SPY…</Empty>
      ) : (
        <div className="scroll">
          <table className="grid">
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
              {current.items.map((i) => (
                <Row
                  key={i.symbol}
                  item={i}
                  selected={linked?.symbol === i.symbol}
                  onSelect={select}
                  onRemove={(x) => mutate((items) => items.filter((y) => y.symbol !== x.symbol))}
                />
              ))}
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

import type { ComponentProps } from 'react'
import type { WatchEditor as NativeEditor } from '../native/DeskKeys/WatchEditor.d.swift'

export function WatchEditor({ rows, bottom, editing, writable, onSelect, onReorder, onRemove }: ComponentProps<typeof NativeEditor>) {
  return (
    <div className="col scroll" style={{ flex: 1, paddingBottom: bottom }}>
      {rows.map((row, index) => (
        <div key={row.symbol} className="tr">
          <button className="sym grow" disabled={editing} onClick={() => onSelect(row.symbol)}>{row.name} {row.detail} {row.price} {row.percent}</button>
          {editing ? <select aria-label={`Position of ${row.symbol}`} value={index} onChange={(event) => {
            const target = Number(event.currentTarget.value)
            onReorder(row.symbol, rows[target]!.symbol, target > index)
          }}>
            {rows.map((entry, position) => <option key={entry.symbol} value={position}>{position + 1}</option>)}
          </select> : null}
          {writable ? <button type="button" className="iconBtn down" aria-label={`Remove ${row.symbol}`} onClick={() => onRemove(row.symbol)}>Remove</button> : null}
        </div>
      ))}
    </div>
  )
}

import type { ComponentProps } from 'react'
import type { WatchEditor as NativeEditor } from '../native/DeskKeys/WatchEditor.d.swift'

export function WatchEditor({ rows, onReorder, onRemove }: ComponentProps<typeof NativeEditor>) {
  return (
    <div className="col scroll" style={{ flex: 1 }}>
      {rows.map((row, index) => (
        <div key={row.symbol} className="tr">
          <span className="sym grow">{row.symbol}</span>
          <select aria-label={`Position of ${row.symbol}`} value={index} onChange={(event) => {
            const target = Number(event.currentTarget.value)
            onReorder(row.symbol, rows[target]!.symbol, target > index)
          }}>
            {rows.map((entry, position) => <option key={entry.symbol} value={position}>{position + 1}</option>)}
          </select>
          <button type="button" className="iconBtn down" aria-label={`Remove ${row.symbol}`} onClick={() => onRemove(row.symbol)}>✕</button>
        </div>
      ))}
    </div>
  )
}

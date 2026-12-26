import { useEffect, useRef, useState } from 'react'
import { listIndicators, type ChartEngine, type DrawingType, type IndicatorConfig, type ParamSpec } from '@tasty-desk/charts'
import { plainNumber, plainText } from '@tasty-desk/core/typed'
import { Icon } from '../../components/common'
import { inMenu } from '../../components/ContextMenu'
import { NumberField } from '../../components/NumberField'

interface Tool {
  type: DrawingType
  label: string
  icon: string
  key?: string
}

/** Tools grouped like a TradingView rail: the face is the last tool used in the group. */
const GROUPS: Tool[][] = [
  [
    { type: 'trend', label: 'Trend line', icon: 'trend', key: '⌥T' },
    { type: 'ray', label: 'Ray', icon: 'ray' },
    { type: 'extended', label: 'Extended line', icon: 'extended' },
    { type: 'arrow', label: 'Arrow', icon: 'arrow' }
  ],
  [
    { type: 'hline', label: 'Horizontal line', icon: 'hline', key: '⌥H' },
    { type: 'hray', label: 'Horizontal ray', icon: 'hray', key: '⌥J' },
    { type: 'vline', label: 'Vertical line', icon: 'vline', key: '⌥V' }
  ],
  [{ type: 'channel', label: 'Parallel channel', icon: 'channel' }],
  [
    { type: 'fib-retracement', label: 'Fib retracement', icon: 'fib', key: '⌥F' },
    { type: 'fib-extension', label: 'Trend-based fib extension', icon: 'fibext' }
  ],
  [{ type: 'rect', label: 'Rectangle', icon: 'rect', key: '⌥R' }],
  [
    { type: 'long', label: 'Long position', icon: 'long' },
    { type: 'short', label: 'Short position', icon: 'short' }
  ],
  [
    { type: 'price-range', label: 'Price range', icon: 'pricerange' },
    { type: 'date-range', label: 'Date range', icon: 'daterange' },
    { type: 'measure', label: 'Measure', icon: 'measure' }
  ],
  [{ type: 'text', label: 'Text note', icon: 'text' }]
]

export const ALL_TOOLS = GROUPS.flat()

const tip = (t: Tool) => `${t.label}${t.key ? ` (${t.key})` : ''}`

function ToolGroup({ tools, active, onPick }: { tools: Tool[]; active: DrawingType | null; onPick: (t: DrawingType | null) => void }) {
  const [face, setFace] = useState(tools[0]!)
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const current = tools.find((t) => t.type === active)
  const shown = current ?? face
  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false)
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', esc)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', esc)
    }
  }, [open])
  return (
    <div className="tool-group" ref={ref}>
      <button
        className={`tool${current ? ' on' : ''}`}
        title={tip(shown)}
        aria-label={shown.label}
        aria-pressed={!!current}
        onClick={() => onPick(current ? null : shown.type)}
      >
        <Icon name={shown.icon} size={14} />
      </button>
      {tools.length > 1 && (
        <button className="tool-more" title={`More: ${tools.map((t) => t.label).join(', ')}`} aria-label="More tools" onClick={() => setOpen((o) => !o)}>
          <svg width="4" height="4" viewBox="0 0 4 4" aria-hidden="true">
            <path d="M0 4h4V0z" fill="currentColor" />
          </svg>
        </button>
      )}
      {open && (
        <div className="tool-flyout" role="menu">
          {tools.map((t) => (
            <button
              key={t.type}
              role="menuitem"
              className={t.type === active ? 'on' : ''}
              onClick={() => {
                setFace(t)
                setOpen(false)
                onPick(t.type)
              }}
            >
              <Icon name={t.icon} size={14} />
              <span>{t.label}</span>
              {t.key && <kbd>{t.key}</kbd>}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/** Vertical drawing rail on the chart's left edge. */
export function DrawingRail({
  tool,
  onTool,
  magnet,
  onMagnet,
  selected,
  onDelete,
  onClear,
  drawingCount
}: {
  tool: DrawingType | null
  onTool: (t: DrawingType | null) => void
  magnet: 'off' | 'weak' | 'strong'
  onMagnet: () => void
  selected: boolean
  onDelete: () => void
  onClear: () => void
  drawingCount: number
}) {
  return (
    <div className="draw-rail" role="toolbar" aria-label="Drawing tools" aria-orientation="vertical">
      <button className={`tool${tool === null ? ' on' : ''}`} title="Pointer: select, move and edit drawings (Esc)" aria-label="Pointer" onClick={() => onTool(null)}>
        <Icon name="cursor" size={14} />
      </button>
      <span className="rail-sep" />
      {GROUPS.map((g) => (
        <ToolGroup key={g[0]!.type} tools={g} active={tool} onPick={onTool} />
      ))}
      <span className="rail-sep" />
      <button
        className={`tool${magnet !== 'off' ? ' on' : ''}`}
        title={`Magnet: ${magnet} (snap points to open, high, low, close)`}
        aria-label={`Magnet ${magnet}`}
        onClick={onMagnet}
      >
        <Icon name="magnet" size={14} />
        {magnet === 'strong' && <i className="tool-badge">S</i>}
      </button>
      <button className="tool" title="Delete the selected drawing (Delete)" aria-label="Delete drawing" disabled={!selected} onClick={onDelete}>
        <Icon name="trash" size={14} />
      </button>
      <span className="spacer" />
      <button className="tool" title="Remove all drawings on this symbol" aria-label="Remove all drawings" disabled={!drawingCount} onClick={onClear}>
        <Icon name="close" size={12} />
      </button>
    </div>
  )
}

function ParamInput({ spec, value, onChange }: { spec: ParamSpec; value: unknown; onChange: (v: number | string | boolean) => void }) {
  if (spec.kind === 'bool') return <input type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked)} />
  if (spec.kind === 'source')
    return (
      <select value={String(value)} onChange={(e) => onChange(e.target.value)}>
        {['close', 'open', 'high', 'low', 'hl2', 'hlc3', 'ohlc4'].map((s) => (
          <option key={s}>{s}</option>
        ))}
      </select>
    )
  return <ParamNumber spec={spec} value={Number(value)} onChange={onChange} />
}

function ParamNumber({ spec, value, onChange }: { spec: ParamSpec; value: number; onChange: (v: number) => void }) {
  /** while it is being typed; else the engine's applied value is shown */
  const [typed, setTyped] = useState<string>()
  const read = (text: string) => {
    const n = plainNumber(text)
    return n !== undefined && n >= (spec.min ?? 0) && n <= (spec.max ?? Infinity) ? (spec.kind === 'int' ? Math.round(n) : n) : undefined
  }
  return (
    <NumberField
      whole={spec.kind === 'int'}
      text={typed ?? plainText(value)}
      bad={typed !== undefined && read(typed) === undefined}
      onBlur={() => setTyped(undefined)}
      onText={(text) => {
        setTyped(text)
        const n = read(text)
        if (n !== undefined) onChange(n)
      }}
      onStep={(dir) => {
        const next = value + dir * (spec.step ?? (spec.kind === 'int' ? 1 : 0.1))
        setTyped(undefined)
        onChange(Number(Math.min(spec.max ?? Infinity, Math.max(spec.min ?? 0, next)).toFixed(8)))
      }}
    />
  )
}

/** "Indicators" popover: add from the catalog, edit parameters, hide or remove. */
export function IndicatorMenu({ engine, indicators, edit, onClose }: { engine: ChartEngine; indicators: IndicatorConfig[]; edit?: string; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [filter, setFilter] = useState('')
  const [editing, setEditing] = useState<string | null>(edit ?? null)
  const defs = listIndicators()
  useEffect(() => {
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && !(e.target as HTMLElement).closest?.('.ind-btn') && !inMenu(e.target) && onClose()
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', esc)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', esc)
    }
  }, [onClose])
  const q = filter.trim().toLowerCase()
  const shown = defs.filter((d) => !q || d.name.toLowerCase().includes(q) || d.type.includes(q))
  return (
    <div className="ind-menu" ref={ref}>
      {indicators.length > 0 && (
        <div className="ind-active">
          {indicators.map((c) => {
            const def = defs.find((d) => d.type === c.type)
            if (!def) return null
            const params = { ...def.defaults, ...(c.params ?? {}) }
            return (
              <div key={c.id} className="ind-row">
                <div className="ind-head">
                  <b>{def.label(params as never)}</b>
                  <span className="spacer" />
                  {def.params.length > 0 && (
                    <button className="icon" title="Parameters" aria-label={`Edit ${def.name}`} onClick={() => setEditing(editing === c.id ? null : c.id)}>
                      <Icon name="chevron" />
                    </button>
                  )}
                  <button className="icon" title={c.hidden ? 'Show' : 'Hide'} aria-label={c.hidden ? `Show ${def.name}` : `Hide ${def.name}`} onClick={() => engine.setIndicatorHidden(c.id, !c.hidden)}>
                    <Icon name={c.hidden ? 'eyeoff' : 'eye'} />
                  </button>
                  <button className="icon" title="Remove" aria-label={`Remove ${def.name}`} onClick={() => engine.removeIndicator(c.id)}>
                    <Icon name="close" />
                  </button>
                </div>
                {editing === c.id && (
                  <div className="ind-params">
                    {def.params.map((p) => (
                      <label key={p.key}>
                        <span>{p.label}</span>
                        <ParamInput spec={p} value={params[p.key]} onChange={(v) => engine.updateIndicator(c.id, { [p.key]: v })} />
                      </label>
                    ))}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
      <input className="ind-filter" autoFocus placeholder="Add indicator…" value={filter} onChange={(e) => setFilter(e.target.value)} />
      <div className="ind-list">
        {shown.map((d) => (
          <button
            key={d.type}
            onClick={() => {
              const id = engine.addIndicator(d.type)
              if (d.params.length) setEditing(id)
              setFilter('')
            }}
          >
            <span>{d.name}</span>
            <em>{d.placement === 'pane' ? 'pane' : 'overlay'}</em>
          </button>
        ))}
      </div>
    </div>
  )
}

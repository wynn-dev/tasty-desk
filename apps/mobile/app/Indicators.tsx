// The indicators, in a low sheet that is not modal: the chart above goes on,
// can still be moved, and shows each one at once. Those on the chart are chips
// on top, in one row that scrolls, so that the list under it never moves; a chip
// opens its settings. The sheet can be pulled up for the rest.
import type { ChartEngine, IndicatorConfig, ParamSpec } from '@tasty-desk/charts'
import { getIndicator } from '@tasty-desk/charts'
import * as UI from 'one/ui'
import { useEffect, useRef, useState, type ComponentRef, type ReactNode } from 'react'
import { lowSheet } from '../lib/chartFit'
import { INDICATORS, indicatorColor, indicatorName, indicatorSetting, settingOf } from '../lib/indicatorWords'
import { haptic } from '../lib/haptics'
import { useKeyboardHeight } from '../lib/keyboard'
import { useStore } from '../lib/store'
import { useTextScale } from '../lib/textScale'
import { EDGE, ticketHeights } from '../lib/ticketSheet'
import { windowShape } from './reserve'
import { SettingMenu } from './SettingMenu'
import { SettingSwitch } from './SettingSwitch'
import { SheetBody } from './SheetBody'
import { Sign } from './Sign'

const SOURCES = ['open', 'high', 'low', 'close', 'hl2', 'hlc3', 'ohlc4'] as const
const SOURCE: Record<string, string> = { open: 'Open', high: 'High', low: 'Low', close: 'Close', hl2: 'High and low', hlc3: 'High, low and close', ohlc4: 'All four prices' }

/** `at`: the one whose settings it opens with. */
export function Indicators({ open, engine, at, onClose }: { open: boolean; engine: ChartEngine; at?: string; onClose: () => void }) {
  const shape = useStore(windowShape)
  const keys = useKeyboardHeight()
  const low = lowSheet(shape?.height ?? 0)
  const { stops, height } = shape ? ticketHeights(shape, low, keys) : { stops: [low], height: low }
  return (
    <UI.Sheet.Root open={open} modal={false} snapPoints={stops} defaultSnapPoint={stops[0]} onOpenChange={(o) => !o && onClose()}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <SheetBody tall open={open} testID="indicators" style={{ flex: 'none', height: keys ? height : `calc(${height}px + env(safe-area-inset-bottom, 0px))`, backgroundColor: 'transparent' }}>
            {open ? <All key={at} engine={engine} at={at} /> : null}
          </SheetBody>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

/** How much of the window's height it covers where it opens. */
export function useIndicatorsCover(open: boolean): number {
  const shape = useStore(windowShape)
  return open && shape ? lowSheet(shape.height) + shape.insets.bottom + EDGE : 0
}

export function All({ engine, at }: { engine: ChartEngine; at?: string }) {
  // the engine keeps them; read from it while drawing they would stay as they were
  const [{ on, volumeOn }, setShown] = useState(() => shownBy(engine))
  const [chosen, setChosen] = useState(at)
  const act = (change: () => void) => {
    haptic.select()
    change()
    setShown(shownBy(engine))
  }
  const text = useTextScale()
  const page = useRef<HTMLDivElement>(null)
  const chips = useRef<HTMLDivElement>(null)
  const row = useRef<ComponentRef<typeof UI.Scroll>>(null)
  const was = useRef<{ count: number; volumeOn: boolean } | undefined>(undefined)
  // the row goes along to the chip just added, or the one whose settings it opened with
  useEffect(() => {
    const before = was.current
    was.current = { count: on.length, volumeOn }
    const at = !before ? on.findIndex((i) => i.id === chosen) : on.length > before.count ? on.length - 1 : volumeOn && !before.volumeOn ? -1 : undefined
    if (at === undefined || (!before && at < 0)) return
    // after it is laid out: a scroll view goes no further than the content it has
    const r = requestAnimationFrame(() => {
      const chip = chips.current?.children[at + (volumeOn ? 1 : 0)]?.getBoundingClientRect()
      if (!chip || !page.current || !chips.current) return
      const all = chips.current.getBoundingClientRect()
      const width = page.current.getBoundingClientRect().width
      const x = chip.left - all.left - (width - chip.width) / 2
      row.current?.scrollTo({ x: Math.max(0, Math.min(x, all.width - width)), y: 0, animated: !!before })
    })
    return () => cancelAnimationFrame(r)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on.length, volumeOn])
  const one = on.find((i) => i.id === chosen)
  const volume = () => act(() => engine.setShowVolume(!engine.showVolume))
  return (
    <div ref={page} className="col scroll grow">
      <div className="indHead">
        <UI.Sheet.Title style={{ margin: 0, padding: 0, display: 'flex' }}>
          <span className="quoteName">Indicators</span>
        </UI.Sheet.Title>
      </div>
      <UI.Scroll axis="x" ref={row} showsHorizontalScrollIndicator={false} style={{ flex: 'none', height: Math.round(36 * text) + 8 }}>
        <div ref={chips} className="indChips" data-testid="ind-chips">
          {on.length || volumeOn ? null : <span className="indNone">None on the chart</span>}
          {volumeOn ? <Chip color={engine.theme.text} name="Volume" setting="" testID="ind-chip-volume" onClick={volume} /> : null}
          {on.map((i) => (
            <Chip key={i.id} color={indicatorColor(i, engine.theme)} name={indicatorName(i.type)} setting={indicatorSetting(i)} open={i === one} hidden={i.hidden} testID={`ind-chip-${i.type}`} onClick={() => act(() => setChosen(i === one ? undefined : i.id))} />
          ))}
        </div>
      </UI.Scroll>
      {one ? (
        <Settings key={one.id} engine={engine} ind={one} act={act} close={() => setChosen(undefined)} />
      ) : (
        <div className="indAll">
          {INDICATORS.map(([type, name]) => (
            <Choice key={type} name={name} on={on.some((i) => i.type === type)} testID={`ind-${type}`} onClick={() => act(() => {
              const last = on.findLast((i) => i.type === type)
              if (last) engine.removeIndicator(last.id)
              else engine.addIndicator(type)
            })} />
          ))}
          <Choice name="Volume" on={volumeOn} testID="ind-volume" onClick={volume} />
        </div>
      )}
      <div className="sheetEnd" />
    </div>
  )
}

const shownBy = (engine: ChartEngine) => ({ on: engine.getIndicators(), volumeOn: engine.showVolume })

const Chip = ({ color, name, setting, open, hidden, testID, onClick }: { color: string; name: string; setting: string; open?: boolean; hidden?: boolean; testID: string; onClick: () => void }) => (
  <button type="button" className={open ? 'indChip indChipOpen' : 'indChip'} style={hidden ? { opacity: 0.55 } : undefined} aria-expanded={open} aria-label={`${name} ${setting}${hidden ? ', hidden' : ''}`} data-testid={testID} onClick={onClick}>
    <span className="indDash" style={{ backgroundColor: color }} />
    <span>{name}</span>
    {setting ? <span className="indSetting">{setting}</span> : null}
  </button>
)

const Choice = ({ name, on, testID, onClick }: { name: string; on: boolean; testID: string; onClick: () => void }) => (
  <button type="button" className={on ? 'indChoice accent' : 'indChoice'} aria-pressed={on} data-testid={testID} onClick={onClick}>
    <span>{name}</span>
    <span className="indTick">{on ? <Sign name="checkmark" size={14} tone="accent" /> : null}</span>
  </button>
)

function Settings({ engine, ind, act, close }: { engine: ChartEngine; ind: IndicatorConfig; act: (change: () => void) => void; close: () => void }) {
  const def = getIndicator(ind.type)
  if (!def) return null
  const params = { ...def.defaults, ...ind.params }
  const set = (key: string, value: number | string | boolean) => act(() => engine.updateIndicator(ind.id, { ...params, [key]: value }))
  const name = indicatorName(ind.type)
  return (
    <div className="indSettings" data-testid="ind-settings">
      {def.params.map((p) => (
        <Row key={p.key} label={p.label}>
          {p.kind === 'source' ? (
            <SettingMenu label={p.label} value={String(params[p.key])} choices={SOURCES} describe={(s) => SOURCE[s] ?? s} change={(s) => set(p.key, s)} testID={`ind-set-${p.key}`} />
          ) : p.kind === 'bool' ? (
            <SettingSwitch label={p.label} on={!!params[p.key]} testID={`ind-set-${p.key}`} change={(v) => set(p.key, v)} />
          ) : (
            <NumberBox spec={p} value={Number(params[p.key])} set={(v) => set(p.key, v)} />
          )}
        </Row>
      ))}
      <div className="indActs">
        <button type="button" className="btn btnSm" data-testid="ind-hide" onClick={() => act(() => engine.setIndicatorHidden(ind.id, !ind.hidden))}>
          {ind.hidden ? 'Show' : 'Hide'}
        </button>
        <button type="button" className="btn btnSm" data-testid="ind-again" onClick={() => act(() => engine.addIndicator(ind.type))}>
          Another {name}
        </button>
        <button
          type="button"
          className="btn btnSm btnDanger"
          data-testid="ind-remove"
          onClick={() => {
            act(() => engine.removeIndicator(ind.id))
            close()
          }}
        >
          Remove
        </button>
      </div>
    </div>
  )
}

const Row = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="indRow">
    <span className="grow">{label}</span>
    {children}
  </div>
)

/** On the chart as it is typed; what is no number for it goes back when the box is left. */
function NumberBox({ spec, value, set }: { spec: ParamSpec; value: number; set: (v: number) => void }) {
  const [text, setText] = useState(String(value))
  useEffect(() => {
    if (settingOf(text, spec) !== value) setText(String(value))
    // only a value that came from elsewhere
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value])
  return (
    <input
      className="input"
      style={{ width: 92, textAlign: 'right' }}
      inputMode={spec.kind === 'int' ? 'numeric' : 'decimal'}
      value={text}
      aria-label={spec.label}
      data-testid={`ind-set-${spec.key}`}
      onChange={(e) => {
        const typed = (e.target as HTMLInputElement).value
        setText(typed)
        const v = settingOf(typed, spec)
        if (v !== undefined && v !== value) set(v)
      }}
      onBlur={() => setText(String(value))}
    />
  )
}

// Small shared pieces: segmented control, labelled values, status dot, env tag.
import type { ReactNode } from 'react'
import { haptic } from '../lib/haptics'
import { slotWidth, type Slot } from '../lib/slots'
import { envLabel, type ShownEnv } from '../lib/ticket'
import { barText, pt, useTextScale } from '../lib/textScale'

export function Seg<T extends string>({
  value,
  options,
  onChange,
  testID
}: {
  value: T | undefined
  options: readonly { id: T; label: string }[]
  onChange: (v: T) => void
  testID?: string
}) {
  return (
    <div className="seg" role="radiogroup" data-testid={testID}>
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          role="radio"
          data-testid={testID && `${testID}-${o.id.toLowerCase().replaceAll(' ', '-')}`}
          aria-checked={o.id === value}
          className={o.id === value ? 'segB segOn' : 'segB'}
          onClick={() => {
            if (o.id === value) return
            haptic.select()
            onChange(o.id)
          }}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

/** `v` as a slot: a number that ticks, in a place that keeps its width. */
export function KV({ k, v, cls, testID }: { k: string; v: ReactNode | Slot; cls?: string; testID?: string }) {
  const size = barText(useTextScale()) * 13
  const held = isSlot(v)
  return (
    <div className="kv" style={held ? { minWidth: slotWidth(v, size) } : undefined}>
      <span className="lbl">{k}</span>
      <span className={`kv-v ${cls ?? ''}`} data-testid={testID}>
        {held ? v.text : v}
      </span>
    </div>
  )
}

const isSlot = (v: ReactNode | Slot): v is Slot => !!v && typeof v === 'object' && 'widest' in v

export function Stat({ k, v, cls }: { k: string; v: ReactNode; cls?: string }) {
  return (
    <div className="stat">
      <span className="lbl">{k}</span>
      <span className={`stat-v ${cls ?? ''}`}>{v}</span>
    </div>
  )
}

/** `label`, `size`: a shorter word for it and its points, where there is little room. */
export function EnvTag({ env, label = envLabel(env), size, testID }: { env: ShownEnv; label?: string; size?: number; testID?: string }) {
  const cls = env === 'production' ? 'envTag envLive' : env === 'mock' || env === 'sandbox' ? 'envTag envSim' : 'envTag'
  return (
    <span className={cls} style={size ? { fontSize: size } : undefined} data-testid={testID}>
      {label}
    </span>
  )
}

export function Empty({ children }: { children: ReactNode }) {
  return (
    <div className="col" style={{ padding: 24, alignItems: 'center', gap: 6 }}>
      <span className="muted" style={{ textAlign: 'center', fontSize: pt(12.5) }}>
        {children}
      </span>
    </div>
  )
}

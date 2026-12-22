// Small shared pieces: segmented control, labelled values, status dot, env tag.
import type { ReactNode } from 'react'
import { haptic } from '../lib/haptics'
import { envLabel, type ShownEnv } from '../lib/ticket'
import { pt } from '../lib/textScale'

export function Seg<T extends string>({
  value,
  options,
  onChange,
  testID
}: {
  value: T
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

export function KV({ k, v, cls, testID }: { k: string; v: ReactNode; cls?: string; testID?: string }) {
  return (
    <div className="kv">
      <span className="lbl">{k}</span>
      <span className={`kv-v ${cls ?? ''}`} data-testid={testID}>
        {v}
      </span>
    </div>
  )
}

export function Stat({ k, v, cls }: { k: string; v: ReactNode; cls?: string }) {
  return (
    <div className="stat">
      <span className="lbl">{k}</span>
      <span className={`stat-v ${cls ?? ''}`}>{v}</span>
    </div>
  )
}

export function EnvTag({ env, testID }: { env: ShownEnv; testID?: string }) {
  const label = envLabel(env)
  const cls = env === 'production' ? 'envTag envLive' : env === 'mock' || env === 'sandbox' ? 'envTag envSim' : 'envTag'
  return (
    <span className={cls} data-testid={testID}>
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

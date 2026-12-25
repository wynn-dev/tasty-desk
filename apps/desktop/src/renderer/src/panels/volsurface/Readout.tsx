import { useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react'
import { deltaLabel, SURFACE_FLAG, type SlicePoint } from '@shared/options'
import { fmtTimeET } from '../../format'
import type { SurfaceModel, ViewId } from './model'
import { dateText, pct, signed, strikeText } from './plot'
import { useLook } from '../../look'
import { palettes } from './palette'
import { compareStyle } from './smile'

const useModel = (m: SurfaceModel) => useSyncExternalStore(m.subscribe, m.getVersion)

const STATE: Record<number, string> = {
  [SURFACE_FLAG.live]: 'Live quote',
  [SURFACE_FLAG.stale]: 'Stale quote',
  [SURFACE_FLAG.interpolated]: 'Interpolated'
}

/** The exact figures of the hovered point, or of the selection. */
export function Readout({ model }: { model: SurfaceModel }) {
  useModel(model)
  const hover = model.hover && model.at(model.hover)
  const sel = model.selected()
  const at: { slice: NonNullable<typeof sel>['slice']; point?: SlicePoint } | undefined = hover ?? sel
  if (!at) return <div className="vs-read" />
  const { slice: s, point: p } = at
  const money = p && s.spot ? p.strike / s.spot - 1 : undefined
  return (
    <div className={`vs-read ${hover ? 'hover' : 'sel'}`} data-testid="vol-readout">
      <div className="wide">
        <span>
          {s.kind === '?' ? 'Expiration' : { W: 'Weekly', M: 'Monthly', Q: 'Quarterly', EOM: 'End of month' }[s.kind]}
          {s.settlement ? ` ${s.settlement}` : ''}
          {s.root ? ` ${s.root}` : ''}
        </span>
        <b data-field="expiry">
          {dateText(s.date, s.dte)}
          <span className="kind">{s.dte}d</span>
        </b>
      </div>
      <div>
        <span>Strike</span>
        <b data-field="strike">{p ? strikeText(p.strike) : '—'}</b>
      </div>
      <div>
        <span>IV</span>
        <b data-field="iv">{p ? `${pct(p.iv, 2)}%` : '—'}</b>
      </div>
      <div className="pair">
        <span>Bid / ask IV</span>
        <b>{p ? `${pct(p.bid)} / ${pct(p.ask)}` : '—'}</b>
      </div>
      <div className="opt">
        <span>From spot</span>
        <b>{money === undefined ? '—' : `${signed(money)}%`}</b>
      </div>
      <div className="opt">
        <span>Delta</span>
        <b>{p?.delta === undefined ? '—' : deltaLabel(p.delta)}</b>
      </div>
      <div className="last">
        <span>{hover ? 'Under pointer' : model.sel.strike === undefined ? 'At the money' : 'Selected'}</span>
        <b style={{ fontWeight: 400 }}>{p ? STATE[p.flag] : 'No quotes'}</b>
      </div>
      {!hover && model.sel.strike !== undefined && (
        <button onClick={() => model.atTheMoney()} title="Follow the at-the-money strike (Home)">
          ATM
        </button>
      )}
    </div>
  )
}

const Mark = ({ children }: { children: ReactNode }) => (
  <svg width="18" height="10" viewBox="0 0 18 10" fill="none" aria-hidden="true">
    {children}
  </svg>
)
const Quoted = () => (
  <span className="key">
    <Mark>
      <circle cx="9" cy="5" r="2.6" fill="var(--text)" />
    </Mark>
    Quoted
  </span>
)
const Stale = () => (
  <span className="key">
    <Mark>
      <circle cx="9" cy="5" r="2.8" stroke="var(--text)" strokeWidth="1.2" />
    </Mark>
    Stale
  </span>
)
const Hatched = ({ children }: { children: ReactNode }) => (
  <span className="key">
    <Mark>
      <path d="M1 9l8-8M5 9l8-8M9 9l8-8" stroke="var(--muted)" />
    </Mark>
    {children}
  </span>
)
const Rule = ({ color, dash, children }: { color: string; dash?: string; children: ReactNode }) => (
  <span className="key">
    <Mark>
      <path d="M0 5h18" stroke={color} strokeWidth="1.6" strokeDasharray={dash} />
    </Mark>
    {children}
  </span>
)

/** What the marks of a view mean, and how complete and how fresh the data is. */
export function Footer({ model, view }: { model: SurfaceModel; view: ViewId }) {
  useModel(model)
  const c = palettes[useLook()]
  const { slices } = model
  let quotes = 0
  let stale = 0
  let missing = 0
  for (const s of slices) {
    missing += s.missing
    for (const p of s.pts) {
      if (p.flag === SURFACE_FLAG.live) quotes++
      else if (p.flag === SURFACE_FLAG.stale) stale++
    }
  }
  const sel = model.selected()?.slice
  const fit = view === 'smile' && sel ? model.fit(sel) : undefined
  return (
    <div className="vs-foot">
      {view === 'surface' && (
        <>
          <Quoted />
          <Stale />
          <span className="key opt">
            <Mark>
              <rect x="1" y="1" width="16" height="8" fill={rgb(c.ramp[2])} />
            </Mark>
            Interpolated between quotes
          </span>
          <Hatched>No quotes</Hatched>
        </>
      )}
      {view === 'smile' && (
        <>
          <Quoted />
          <span className="key">
            <Mark>
              <path d="M9 1v8M6 1h6M6 9h6" stroke={c.mid} />
            </Mark>
            Bid–ask
          </span>
          <Rule color="var(--pick)">SVI fit{fit ? ` ±${(fit.rmse * 100).toFixed(2)}` : sel?.pts.length ? ' (too few quotes)' : ''}</Rule>
          <Stale />
          <span className="opt">Shift-click an expiration to compare</span>
        </>
      )}
      {view === 'term' && (
        <>
          <Rule color={c.bone}>ATM IV</Rule>
          <Rule color={c.dim}>Forward vol</Rule>
          <span className="key">
            <Mark>
              <path d="M9 1l4 4-4 4-4-4z" stroke={c.mid} />
            </Mark>
            tastytrade IV
          </span>
        </>
      )}
      {view === 'skew' && (
        <>
          <Rule color={c.bone}>25Δ put</Rule>
          <Rule color={c.mid}>25Δ call</Rule>
          <Rule color={c.faint} dash="4 3">
            ATM
          </Rule>
          <span className="opt">Above zero: puts are richer than calls</span>
        </>
      )}
      {view === 'heatmap' && (
        <>
          <span className="key">
            <span>{pct(model.scale?.lo, 0)}</span>
            <svg width="72" height="8" aria-hidden="true">
              <defs>
                <linearGradient id="vs-ramp">
                  {c.ramp.map((v, i) => (
                    <stop key={i} offset={i / (c.ramp.length - 1)} stopColor={rgb(v)} />
                  ))}
                </linearGradient>
              </defs>
              <rect width="72" height="8" fill="url(#vs-ramp)" />
            </svg>
            <span>{pct(model.scale?.hi, 0)}% IV</span>
          </span>
          <Hatched>Interpolated or stale</Hatched>
          <span className="opt">Scroll to zoom</span>
        </>
      )}
      <span className="spacer" />
      <span className={stale || missing ? 'warn' : ''} data-testid="vol-quality">
        {quotes} live{stale ? `, ${stale} stale` : ''}
        {missing ? `, ${missing} without a quote` : ''}
      </span>
      {model.asOf > 0 && <span className="opt">{fmtTimeET(model.asOf)} ET</span>}
    </div>
  )
}

const rgb = (c: readonly number[]) => `rgb(${c.join(',')})`

/** Expirations to pick from; the selected one is amber, compared ones carry their line's tone. */
export function ExpiryStrip({ model }: { model: SurfaceModel }) {
  useModel(model)
  useLook()
  const on = model.selected()?.slice.key
  const compared = model.compared().map((s) => s.key)
  const strip = useRef<HTMLDivElement>(null)
  useEffect(() => void strip.current?.querySelector('.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }), [on])
  return (
    <div className="exp-strip vs-strip" ref={strip}>
      {model.slices.map((s) => {
        const i = compared.indexOf(s.key)
        return (
          <button
            key={s.key}
            className={s.key === on ? 'on' : ''}
            style={i >= 0 ? { color: 'var(--text-strong)', boxShadow: `inset 0 -2px 0 ${compareStyle(i).color}` } : undefined}
            title={s.state === 'empty' ? 'No quotes for this expiration' : 'Shift-click to compare'}
            onClick={(e) => (e.shiftKey || e.metaKey || e.ctrlKey ? model.toggleCompare(s.key) : model.pick({ key: s.key }))}
          >
            {dateText(s.date, s.dte)} <span className="muted">{s.dte}d</span>
          </button>
        )
      })}
    </div>
  )
}

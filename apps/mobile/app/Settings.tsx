// Settings: server and device (permissions, trade key), read-only, lock,
// appearance, tables, diagnostics (startup budgets), about, unpair.
import * as UI from 'one/ui'
import { useState } from 'react'
import { APP_VERSION, conn, setReadOnly, setUpTradeKey, unpair } from '../lib/conn'
import { biometry } from '../lib/device'
import { tradeGate } from '../lib/gate'
import { haptic } from '../lib/haptics'
import { changeSettings } from '../lib/lock'
import { budgets, perf } from '../lib/perf'
import { stats } from '../lib/quotes'
import { settings, type Appearance, type GridRenderer } from '../lib/state'
import { useStore } from '../lib/store'
import { pt } from '../lib/textScale'
import { EnvTag, Seg } from './bits'
import { AUTO_GRID } from './theme'
import { SheetBody } from './SheetBody'

export function SettingsSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <UI.Sheet.Root open={open} onOpenChange={(o) => !o && onClose()} snapPoints={[0.95]}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <SheetBody style={{ height: 'min(760px, 95vh)' }}>
            <div className="paneHead">
              <UI.Sheet.Close style={{ background: 'none', border: 0, padding: 0 }}>
                <span className="iconBtn" style={{ color: 'var(--accent)' }}>DONE</span>
              </UI.Sheet.Close>
              <UI.Sheet.Title>
                <span className="lbl">Settings</span>
              </UI.Sheet.Title>
            </div>
            <Settings />
          </SheetBody>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

function Row({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="row" style={{ columnGap: 10, minHeight: 30, flexWrap: 'wrap' }}>
      <span className="muted" style={{ width: pt(118), fontSize: pt(12.5) }}>
        {k}
      </span>
      <div className="row" style={{ flex: `1 1 ${pt(150)}`, gap: 8, flexWrap: 'wrap' }}>
        {children}
      </div>
    </div>
  )
}

export function Settings() {
  const c = useStore(conn)
  const s = useStore(settings)
  const p = useStore(perf)
  const gate = tradeGate(c)
  const bio = biometry()
  const [confirmUnpair, setConfirmUnpair] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const b = budgets(p)
  const perms = c.device?.permissions ?? []

  return (
    <div className="col scroll" style={{ flex: 1 }} data-testid="settings">
      {msg ? <div className="banner bannerWarn">{msg}</div> : null}
      <div className="section">
        <span className="lbl">Server</span>
        <Row k="Address">
          <span className="mono">{c.pairing?.url ?? '—'}</span>
        </Row>
        <Row k="Name">
          <span>{c.pairing?.serverName ?? '—'}</span>
          {c.serverVersion ? <span className="faint">v{c.serverVersion}</span> : null}
          <EnvTag env={c.status?.env} />
        </Row>
        <Row k="Connection">
          <span className={c.state === 'ready' ? 'up' : c.state === 'failed' ? 'down' : 'accent'} data-testid="settings-conn">
            {c.state === 'ready' ? 'Live' : c.state}
          </span>
          {c.error && c.state !== 'ready' ? <span className="faint">{c.error}</span> : null}
        </Row>
        <Row k="tastytrade">
          <span className={c.status?.api === 'connected' ? 'up' : 'accent'}>API {c.status?.api ?? '—'}</span>
          <span className={c.status?.marketData === 'connected' ? 'up' : 'accent'}>quotes {c.status?.marketData ?? '—'}</span>
          <span className={c.status?.account === 'connected' ? 'up' : 'accent'}>account {c.status?.account ?? '—'}</span>
        </Row>
        <Row k="Read-only">
          <span className={c.status?.readOnly ? 'accent' : 'muted'} data-testid="settings-readonly">
            {c.status?.readOnly ? (c.status.readOnlyLocked ? 'On (locked on the server)' : 'On') : 'Off'}
          </span>
          {c.state === 'ready' && !c.status?.readOnlyLocked ? (
            <button
              type="button"
              className="btn btnSm"
              disabled={!!c.status?.readOnly && !perms.includes('admin')}
              onClick={async () => {
                try {
                  await setReadOnly(!c.status?.readOnly)
                  haptic.success()
                } catch (e) {
                  setMsg((e as Error).message)
                }
              }}
            >
              {c.status?.readOnly ? (perms.includes('admin') ? 'Turn off' : 'Turn off (needs admin)') : 'Turn on'}
            </button>
          ) : null}
        </Row>
      </div>

      <div className="section">
        <span className="lbl">This iPhone</span>
        <Row k="Device">
          <span>{c.device?.name ?? '—'}</span>
          <span className="faint mono">{c.device?.id ?? c.pairing?.deviceId}</span>
        </Row>
        <Row k="Permissions">
          {['read', 'preview', 'trade', 'modify', 'admin'].map((x) => (
            <span key={x} className={perms.includes(x as never) ? 'chip chipOn' : 'chip'} style={{ opacity: perms.includes(x as never) ? 1 : 0.45 }}>
              {x.toUpperCase()}
            </span>
          ))}
        </Row>
        <Row k="Device key">
          <span>{c.secureEnclave ? 'Secure Enclave' : 'Keychain (no Secure Enclave)'}</span>
        </Row>
        <Row k="Trade key">
          <span className={c.tradeKey === 'ready' ? 'up' : 'accent'} data-testid="settings-tradekey">
            {c.tradeKey === 'ready'
              ? `On · every order needs ${bio.name}`
              : c.tradeKey === 'setup'
                ? 'Off'
                : c.tradeKey === 'reset'
                  ? 'Needs a reset on the server'
                  : c.tradeKey === 'oldServer'
                    ? 'Off · update tdsrv on the server'
                    : c.tradeKey}
          </span>
          {c.tradeKey === 'setup' ? (
            <button
              type="button"
              className="btn btnSm btnPrimary"
              onClick={async () => {
                try {
                  await setUpTradeKey()
                  haptic.success()
                } catch (e) {
                  setMsg((e as Error).message)
                }
              }}
            >
              Turn on with {bio.name}
            </button>
          ) : null}
        </Row>
        {gate.reason ? (
          <Row k="Trading">
            <span className="accent" style={{ fontSize: pt(12) }}>
              {gate.reason}
            </span>
          </Row>
        ) : (
          <Row k="Trading">
            <span className="up">Enabled</span>
          </Row>
        )}
      </div>

      <div className="section">
        <span className="lbl">Lock</span>
        <Row k={`${bio.name} on open`}>
          <Seg<'on' | 'off'> value={s.lockOnOpen ? 'on' : 'off'} options={[{ id: 'on', label: 'ON' }, { id: 'off', label: 'OFF' }]} onChange={(v) => changeSettings({ lockOnOpen: v === 'on' })} />
        </Row>
        <Row k="Lock after idle">
          <Seg<string>
            value={String(s.lockAfterMinutes)}
            testID="settings-lock-after"
            options={[
              { id: '1', label: '1 MIN' },
              { id: '5', label: '5 MIN' },
              { id: '15', label: '15 MIN' },
              { id: '60', label: '1 H' },
              { id: '0', label: 'NEVER' }
            ]}
            onChange={(v) => changeSettings({ lockAfterMinutes: Number(v) })}
          />
        </Row>
        {bio.state === 'none' || bio.state === 'off' ? <span className="accent" style={{ fontSize: pt(12) }}>{bio.name} is not set up on this iPhone, so the app cannot lock.</span> : null}
      </div>

      <div className="section">
        <span className="lbl">Display</span>
        <Row k="Appearance">
          <Seg<Appearance>
            value={s.appearance}
            options={[
              { id: 'dark', label: 'DARK' },
              { id: 'system', label: 'SYSTEM' },
              { id: 'light', label: 'LIGHT' }
            ]}
            onChange={(v) => changeSettings({ appearance: v })}
          />
        </Row>
        <Row k="Haptics">
          <Seg<'on' | 'off'> value={s.haptics ? 'on' : 'off'} options={[{ id: 'on', label: 'ON' }, { id: 'off', label: 'OFF' }]} onChange={(v) => changeSettings({ haptics: v === 'on' })} />
        </Row>
        <Row k="Chain strikes">
          <Seg<string>
            value={String(s.chainStrikes)}
            options={[
              { id: '8', label: '±8' },
              { id: '12', label: '±12' },
              { id: '20', label: '±20' },
              { id: '30', label: '±30' }
            ]}
            onChange={(v) => changeSettings({ chainStrikes: Number(v) })}
          />
        </Row>
        <Row k="Dense tables">
          <Seg<GridRenderer>
            value={s.grid}
            options={[
              { id: 'auto', label: `AUTO (${AUTO_GRID.toUpperCase()})` },
              { id: 'text', label: 'TEXT' },
              { id: 'canvas', label: 'CANVAS' }
            ]}
            onChange={(v) => changeSettings({ grid: v })}
          />
        </Row>
      </div>

      <div className="section" data-testid="diagnostics">
        <span className="lbl">Diagnostics</span>
        <Row k="Cold launch">
          <span className="mono" data-testid="perf-first-content">
            content {b.firstContent ?? '—'} ms
          </span>
          <span className="mono" data-testid="perf-first-live">
            live {b.firstLive ?? '—'} ms
          </span>
          <span className="faint">from {b.base} start</span>
        </Row>
        <Row k="Resume → live">
          <span className="mono" data-testid="perf-resume">
            {b.resume ?? '—'} ms
          </span>
          {p.resumes.length > 1 ? <span className="faint">last {p.resumes.length}: {p.resumes.join(', ')}</span> : null}
        </Row>
        <Row k="Quote stream">
          <span className="mono">
            {stats.batches} batches · {stats.updates} updates · {stats.flushes} frames
          </span>
        </Row>
      </div>

      <div className="section">
        <span className="lbl">About</span>
        <span className="muted" style={{ fontSize: pt(12) }}>
          Tasty Desk {APP_VERSION} for iPhone. Market and account data from tastytrade via your own Tasty Desk server. Charts by the Tasty Desk chart engine. Not affiliated with
          tastytrade, Inc. Trading involves risk.
        </span>
      </div>

      <div className="section">
        {!confirmUnpair ? (
          <button type="button" className="btn btnDanger" onClick={() => setConfirmUnpair(true)} data-testid="unpair">
            Unpair this iPhone
          </button>
        ) : (
          <div className="col" style={{ gap: 8 }}>
            <span className="muted" style={{ fontSize: pt(12) }}>
              Deletes both keys on this iPhone. To stop the server trusting it now, also run tdsrv devices revoke {c.device?.id ?? '<id>'}.
            </span>
            <div className="row" style={{ gap: 8 }}>
              <button type="button" className="btn" style={{ flex: 1 }} onClick={() => setConfirmUnpair(false)}>
                Keep
              </button>
              <button type="button" className="btn btnDanger" style={{ flex: 1 }} onClick={() => void unpair()} data-testid="unpair-confirm">
                Unpair
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

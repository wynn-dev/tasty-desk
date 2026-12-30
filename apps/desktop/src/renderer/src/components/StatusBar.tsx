import { memo, useEffect, useState } from 'react'
import type { ConnState, Env, PerfStats } from '@shared/types'
import { tasty } from '../api'
import { fmtAsOf, fmtTimeET } from '../format'
import { useAccount, useAgent, useFreshness, useLock, useSettings, useStatus, useUpdates } from '../store/app'
import { openSettings } from '../settingsScreen'
import { AlertsButton } from './Alerts'
import { cleanError, Icon } from './common'
import { NewsSound, OrderNews } from './OrderNews'
import { OrderResults } from './OrderResults'
import { UpdateButton } from './Updates'

const ENV_LABEL: Record<Env | 'unknown', string> = { mock: 'SIMULATOR', sandbox: 'SANDBOX', production: 'LIVE', unknown: 'UNKNOWN' }

/** Beside OFFLINE. The app also tries by itself, less and less often; this tries now. Not in the first moment of a connect, so a fast start does not flash it. */
function Reconnect() {
  const [show, setShow] = useState(false)
  const [trying, setTrying] = useState(false)
  useEffect(() => {
    const t = setTimeout(() => (setShow(true), setTrying(false)), trying ? 1500 : 900)
    return () => clearTimeout(t)
  }, [trying])
  if (!show) return null
  return (
    <button className="small reconnect" disabled={trying} onClick={() => (setTrying(true), void tasty.reconnectServer())}>
      {trying ? 'Connecting…' : 'Reconnect'}
    </button>
  )
}

function Dot({ state, label, detail, title }: { state: ConnState; label: string; detail?: string; title?: string }) {
  return (
    <span className={`conn conn-${state}`} title={title ?? `${label}: ${state}`}>
      <i />
      <span className="conn-label">
        {label}
        {detail && <span className="conn-detail"> ({detail})</span>}
      </span>
    </span>
  )
}

const Clock = memo(function Clock() {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  return (
    <span className="clock">
      <span>{fmtTimeET(now)} ET</span>
    </span>
  )
})

export function StatusBar({ perf }: { perf: boolean }) {
  const status = useStatus()
  const agent = useAgent()
  const settings = useSettings()
  const account = useAccount()
  const fresh = useFreshness()
  const lock = useLock()
  const updates = useUpdates()
  const [stats, setStats] = useState<PerfStats | null>(null)

  useEffect(() => {
    if (!perf) return
    const t = setInterval(() => void tasty.perf().then(setStats), 2000)
    return () => clearInterval(t)
  }, [perf])

  if (!status) return <div className="statusbar" />
  const server = status.server ?? { state: 'unpaired' as const, permissions: [] }
  const serverUp = server.state === 'connected'
  const agentUnknown = !agent && server.state !== 'unpaired'
  const offline = !serverUp && server.state !== 'unpaired'
  const updating = offline && !!updates?.server?.restarting
  const refused = server.state === 'error'
  return (
    <div className={`statusbar${offline ? ' offline' : ''}`}>
      <button
        className={`env ${serverUp ? `env-${status.env}` : updating ? 'env-updating' : 'env-offline'}`}
        onClick={() => openSettings('connection')}
        title={[
          server.url ? `Server: ${server.url}` : 'Pair with a server',
          updating && 'The server is updating. It restarts and comes back by itself.',
          offline && !updating && !refused && 'Not connected. Trying again by itself.',
          offline && !updating && server.error,
          offline && fresh.asOf && `Showing data from ${fmtAsOf(fresh.asOf)}.`
        ].filter(Boolean).join('\n')}
      >
        {serverUp ? ENV_LABEL[status.env] : server.state === 'unpaired' ? 'NOT PAIRED' : updating ? 'SERVER IS UPDATING' : 'OFFLINE'}
      </button>
      {offline && !updating && <Reconnect />}
      {refused && (
        <button className="link-btn note down" title={server.error} onClick={() => openSettings('connection')}>
          The server refused this device
        </button>
      )}
      {settings?.readOnly && <span className="badge warn" title="READ-ONLY">READ-ONLY</span>}
      {!fresh.live && fresh.asOf && server.state !== 'unpaired' && (
        <span className="badge stale" title={`Showing data from ${fmtAsOf(fresh.asOf)}. Live data replaces it once the server is connected.`}>
          CACHED<span className="as-of"> {fmtAsOf(fresh.asOf)}</span>
        </span>
      )}
      <Dot
        state={server.state === 'unpaired' ? 'disconnected' : server.state}
        label="Server"
        title={server.error ?? (server.url ? `${server.url}: ${server.state}` : 'Not paired with a server')}
      />
      <Dot state={status.api} label="API" title={status.apiError ?? `API: ${status.api}`} />
      <Dot
        state={status.marketData}
        label="Quotes"
        detail={status.marketDataLevel}
        title={status.marketDataError ?? `Market data: ${status.marketData}${status.marketDataLevel ? ` (${status.marketDataLevel})` : ''}`}
      />
      <Dot state={status.account} label="Account" title={status.accountError ?? `Account stream: ${status.account}`} />
      {account.accounts.length > 1 ? (
        <select
          className="acct-select"
          aria-label="Account"
          title={account.selected}
          value={account.selected}
          onChange={(e) => void tasty.selectAccount(e.target.value).catch((err) => alert(cleanError(err)))}
        >
          {account.accounts.map((a) => (
            <option key={a.accountNumber} value={a.accountNumber}>
              {a.accountNumber} {a.nickname ? `· ${a.nickname}` : ''}
            </option>
          ))}
        </select>
      ) : null}
      {server.state === 'unpaired' && (
        <button className="link-btn note" onClick={() => openSettings('connection')}>
          Pair with your Tasty Desk server…
        </button>
      )}
      {serverUp && !status.hasCredentials && (
        <span className="muted note" title="Run tdsrv login on the server">
          The server has no tastytrade login
        </span>
      )}
      <OrderResults />
      <OrderNews />
      {stats && (
        <span className="muted perf" title={stats.processes.map((p) => `${p.type} ${p.cpu.toFixed(1)}% ${p.memMB.toFixed(0)}MB`).join('\n')}>
          {stats.ticksPerSec} ev/s · {stats.patchesPerSec} p/s · {stats.subscriptions} subs · main {stats.mainCpu.toFixed(1)}% · {stats.totalMemMB.toFixed(0)} MB
        </span>
      )}
      <Clock />
      <UpdateButton />
      <button
        className={`agents-btn${agent?.running ? ' on' : agentUnknown ? ' unknown' : ''}`}
        onClick={() => openSettings('agents')}
        title={agent?.running ? `Agent access is on: ${agent.url}` : agent ? (agent.error ?? 'Agent access (MCP) is off') : serverUp ? 'Agent access (MCP): unknown, the server has not answered yet' : 'Agent access (MCP): unknown while not connected'}
      >
        Agents
        {agent?.running && <span className="badge on">ON</span>}
        {!agent?.running && agent?.error && <span className="badge warn">!</span>}
        {agentUnknown && <span className="badge warn unknown">?</span>}
      </button>
      <AlertsButton />
      <NewsSound />
      <button className="icon settings-btn" title="Settings (⌘,)" aria-label="Settings" onClick={() => openSettings()}>
        <Icon name="gear" />
      </button>
      {lock?.settings.enabled !== undefined && (
        <button className="icon lock-btn" title="Lock Tasty Desk (⇧⌘L)" aria-label="Lock Tasty Desk" onClick={() => tasty.lockNow()}>
          <Icon name="lock" />
        </button>
      )}
    </div>
  )
}

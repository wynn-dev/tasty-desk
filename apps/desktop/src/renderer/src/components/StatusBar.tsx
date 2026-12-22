import { memo, useEffect, useState } from 'react'
import type { ConnState, Env, PerfStats } from '@shared/types'
import { tasty } from '../api'
import { fmtTimeET } from '../format'
import { useAccount, useAgent, useFreshness, useLock, useSettings, useStatus } from '../store/app'
import { cleanError, Icon } from './common'
import { fmtAsOf } from './ConnectionBanner'

const ENV_LABEL: Record<Env | 'unknown', string> = { mock: 'SIMULATOR', sandbox: 'SANDBOX', production: 'LIVE', unknown: 'UNKNOWN' }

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
  return <span className="clock">{fmtTimeET(now)} ET</span>
})

export function StatusBar({
  onOpenConnection,
  onOpenAgents,
  perf
}: {
  onOpenConnection: () => void
  onOpenAgents: () => void
  perf: boolean
}) {
  const status = useStatus()
  const agent = useAgent()
  const settings = useSettings()
  const account = useAccount()
  const fresh = useFreshness()
  const lock = useLock()
  const [stats, setStats] = useState<PerfStats | null>(null)

  useEffect(() => {
    if (!perf) return
    const t = setInterval(() => void tasty.perf().then(setStats), 2000)
    return () => clearInterval(t)
  }, [perf])

  if (!status) return <div className="statusbar" />
  const server = status.server ?? { state: 'unpaired' as const, permissions: [] }
  const serverUp = server.state === 'connected'
  return (
    <div className="statusbar">
      <button
        className={`env ${serverUp ? `env-${status.env}` : 'env-offline'}`}
        onClick={onOpenConnection}
        title={server.url ? `Server: ${server.url}` : 'Server settings'}
      >
        {serverUp ? ENV_LABEL[status.env] : server.state === 'unpaired' ? 'NOT PAIRED' : 'OFFLINE'}
      </button>
      {settings?.readOnly && <span className="badge warn">READ-ONLY</span>}
      {!fresh.live && fresh.asOf && server.state !== 'unpaired' && (
        <span className="badge stale" title="The numbers on screen are from the last session; live data replaces them once the server is connected">
          CACHED {fmtAsOf(fresh.asOf)}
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
        <button className="link-btn" onClick={onOpenConnection}>
          Pair with your Tasty Desk server…
        </button>
      )}
      {serverUp && !status.hasCredentials && (
        <span className="muted" title="Run tdsrv login on the server">
          The server has no tastytrade login
        </span>
      )}
      <span className="spacer" />
      {stats && (
        <span className="muted perf" title={stats.processes.map((p) => `${p.type} ${p.cpu.toFixed(1)}% ${p.memMB.toFixed(0)}MB`).join('\n')}>
          {stats.ticksPerSec} ev/s · {stats.patchesPerSec} p/s · {stats.subscriptions} subs · main {stats.mainCpu.toFixed(1)}% · {stats.totalMemMB.toFixed(0)} MB
        </span>
      )}
      <button
        className={`agents-btn${agent?.running ? ' on' : ''}`}
        onClick={onOpenAgents}
        title={agent?.running ? `Agent access is on: ${agent.url}` : (agent?.error ?? 'Agent access (MCP) is off')}
      >
        Agents
        {agent?.running && <span className="badge on">ON</span>}
        {!agent?.running && agent?.error && <span className="badge warn">!</span>}
      </button>
      {lock?.settings.enabled !== undefined && (
        <button className="icon lock-btn" title="Lock Tasty Desk (⇧⌘L)" aria-label="Lock Tasty Desk" onClick={() => tasty.lockNow()}>
          <Icon name="lock" />
        </button>
      )}
      <Clock />
    </div>
  )
}

import { useEffect, useState } from 'react'
import type { ConnState, Env, PerfStats } from '@shared/types'
import { tasty } from '../api'
import { fmtTimeET } from '../format'
import { useAccount, useAgent, useSettings, useStatus } from '../store/app'
import { cleanError } from './common'

const ENV_LABEL: Record<Env, string> = { mock: 'SIMULATOR', sandbox: 'SANDBOX', production: 'LIVE' }

function Dot({ state, label, title }: { state: ConnState; label: string; title?: string }) {
  return (
    <span className={`conn conn-${state}`} title={title ?? `${label}: ${state}`}>
      <i />
      {label}
    </span>
  )
}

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
  const [now, setNow] = useState(Date.now())
  const [stats, setStats] = useState<PerfStats | null>(null)

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])

  useEffect(() => {
    if (!perf) return
    const t = setInterval(() => void tasty.perf().then(setStats), 2000)
    return () => clearInterval(t)
  }, [perf])

  if (!status) return <div className="statusbar" />
  return (
    <div className="statusbar">
      <button className={`env env-${status.env}`} onClick={onOpenConnection} title="Connection settings">
        {ENV_LABEL[status.env]}
      </button>
      {settings?.readOnly && <span className="badge warn">READ-ONLY</span>}
      <Dot state={status.api} label="API" title={status.apiError ?? `API: ${status.api}`} />
      <Dot
        state={status.marketData}
        label={`Quotes${status.marketDataLevel ? ` (${status.marketDataLevel})` : ''}`}
        title={status.marketDataError ?? `Market data: ${status.marketData}`}
      />
      <Dot state={status.account} label="Account" title={status.accountError ?? `Account stream: ${status.account}`} />
      {account.accounts.length > 1 ? (
        <select
          className="acct-select"
          value={account.selected}
          onChange={(e) => void tasty.selectAccount(e.target.value).catch((err) => alert(cleanError(err)))}
        >
          {account.accounts.map((a) => (
            <option key={a.accountNumber} value={a.accountNumber}>
              {a.accountNumber} {a.nickname ? `· ${a.nickname}` : ''}
            </option>
          ))}
        </select>
      ) : account.selected ? (
        <span className="muted">{account.selected}</span>
      ) : null}
      {!status.hasCredentials && (
        <button className="link-btn" onClick={onOpenConnection}>
          Connect your tastytrade account…
        </button>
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
        title={agent?.running ? `Agent access is on: ${agent.url}` : agent?.error ?? 'Agent access (MCP) is off'}
      >
        Agents
        {agent?.running && <span className="badge on">ON</span>}
        {!agent?.running && agent?.error && <span className="badge warn">!</span>}
      </button>
      <span className="clock">{fmtTimeET(now)} ET</span>
    </div>
  )
}

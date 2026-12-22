import { useEffect, useState } from 'react'
import { AGENT_PERMISSIONS, type AgentSettings, type InstrumentType } from '@shared/types'
import { tasty } from '../api'
import { agentBox, useAccount, useAgent, useSettings, useStatus } from '../store/app'
import { cleanError } from './common'
import { Modal } from './Modal'

const INSTRUMENTS: InstrumentType[] = ['Equity', 'Equity Option', 'Future', 'Future Option', 'Cryptocurrency']

function NumberField({
  label,
  value,
  onCommit,
  prefix,
  name
}: {
  label: string
  value: number
  onCommit: (v: number) => Promise<unknown>
  prefix?: string
  name: string
}) {
  const [text, setText] = useState(String(value))
  useEffect(() => setText(String(value)), [value])
  const commit = () => {
    const v = Number(text)
    if (text.trim() === '' || !Number.isFinite(v) || v === value) return setText(String(value))
    void onCommit(v).catch(() => setText(String(value)))
  }
  return (
    <label className="agent-num">
      {label}
      <span>
        {prefix}
        <input
          name={name}
          className="num"
          value={text}
          inputMode="decimal"
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => e.key === 'Enter' && commit()}
        />
      </span>
    </label>
  )
}

export function AgentDialog({ onClose }: { onClose: () => void }) {
  const agent = useAgent()
  const accountList = useAccount().accounts
  const status = useStatus()
  const settings = useSettings()
  const [err, setErr] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)

  useEffect(() => {
    if (!copied) return
    const t = setTimeout(() => setCopied(null), 1500)
    return () => clearTimeout(t)
  }, [copied])

  if (!agent) return null
  const s = agent.settings
  const admin = !!agent.canAdmin
  const deviceId = status?.server?.deviceId ?? '<device-id>'

  const update = async (patch: Partial<AgentSettings>) => {
    setErr(null)
    // Show the change at once; the server's answer (or a refetch on error) settles it.
    const cur = agentBox.get()
    if (cur)
      agentBox.set({
        ...cur,
        settings: { ...cur.settings, ...patch, permissions: { ...cur.settings.permissions, ...(patch.permissions ?? {}) } }
      })
    try {
      agentBox.set(await tasty.updateAgent(patch))
    } catch (e) {
      setErr(cleanError(e))
      void tasty.agentStatus().then((a) => agentBox.set(a), () => {})
      throw e
    }
  }
  const run = (fn: () => Promise<unknown>, done?: string) => {
    setErr(null)
    fn().then(
      () => done && setCopied(done),
      (e) => setErr(cleanError(e))
    )
  }

  const snippet = JSON.stringify(
    { mcpServers: { 'tasty-desk': { type: 'http', url: agent.url, headers: { Authorization: 'Bearer <token>' } } } },
    null,
    2
  )
  const trading = s.permissions['orders:place'] || s.permissions['orders:modify']

  return (
    <Modal className="agent-dialog" label="Agent access" onEscape={onClose} onBackdrop={onClose}>
        <h2>Agent access</h2>
        <p className="muted">
          Lets AI agents (for example Claude Code) use your Tasty Desk server through MCP. Only programs with the token
          can connect, and order actions wait for your approval on a paired device.
        </p>
        {!admin && (
          <p className="muted agent-locked">
            Changing agent access needs the admin permission on this device. On the server run{' '}
            <code>tdsrv devices grant {deviceId} admin</code>.
          </p>
        )}
        {status?.env === 'production' && trading && (
          <p className="warn-box">Connected to your live account. Agents that can place or change orders use real money.</p>
        )}
        {(agent.forceReadOnly || settings?.readOnly) && (
          <p className="muted">Read-only mode is on, so agents cannot place, change or cancel orders.</p>
        )}

        {!!agent.tokenMayBeKnownTo?.length && (
          <div className="warn-box agent-token-known">
            <p>
              <b>{agent.tokenMayBeKnownTo.map((d) => d.name).join(', ')}</b> {agent.tokenMayBeKnownTo.length === 1 ? 'was' : 'were'} revoked but may
              still know the agent token. Whoever has it can use your agent access. A new token stops that, and your own agents
              stop working until you give them the new one.
            </p>
            <button className="small" disabled={!admin} onClick={() => run(() => tasty.regenerateAgentToken(), 'New token made')}>
              Regenerate token
            </button>
          </div>
        )}

        <fieldset className="agent-fields" disabled={!admin}>
        <label className="check">
          <input type="checkbox" name="agent-enabled" checked={s.enabled} onChange={(e) => void update({ enabled: e.target.checked }).catch(() => {})} />
          Allow agent access
        </label>
        <div className="agent-state">
          {agent.running ? (
            <span className="agent-running">
              Running at <code>{agent.url}</code>
            </span>
          ) : (
            <span className="muted">{s.enabled ? 'Not running' : 'Off'}</span>
          )}
        </div>
        {agent.error && <p className="error-box">{agent.error}</p>}

        <div className="agent-token">
          <span className="muted">Token</span>
          <code>{agent.tokenHint ? `••••${agent.tokenHint}` : 'none yet'}</code>
          <span className="spacer" />
          <button className="small" disabled={!agent.tokenHint} onClick={() => run(() => tasty.copyAgent('token'), 'Token copied')}>
            Copy token
          </button>
          <button className="small" disabled={!agent.tokenHint} onClick={() => run(() => tasty.copyAgent('command'), 'Command copied')}>
            Copy Claude Code command
          </button>
          <button className="small" disabled={!agent.tokenHint} onClick={() => run(() => tasty.regenerateAgentToken(), 'New token made')}>
            Regenerate
          </button>
        </div>
        {copied && <p className="ok-box">{copied}</p>}
        <pre className="agent-snippet">{snippet}</pre>

        <h3>Permissions</h3>
        <div className="agent-perms">
          {AGENT_PERMISSIONS.map((p) => (
            <label key={p.id} className="check agent-perm">
              <input
                type="checkbox"
                name={`perm-${p.id}`}
                checked={s.permissions[p.id]}
                onChange={(e) => void update({ permissions: { [p.id]: e.target.checked } as AgentSettings['permissions'] }).catch(() => {})}
              />
              <b>{p.label}</b>
              <span className="muted">{p.description}</span>
            </label>
          ))}
        </div>

        <h3>Accounts agents may use</h3>
        <p className="muted">Agents see and trade only the accounts ticked here. None by default.</p>
        <div className="agent-accounts">
          {accountList.map((a) => (
            <label key={a.accountNumber} className="check">
              <input
                type="checkbox"
                name={`agent-account-${a.accountNumber}`}
                checked={(s.accounts ?? []).includes(a.accountNumber)}
                onChange={(e) =>
                  void update({
                    accounts: e.target.checked ? [...(s.accounts ?? []), a.accountNumber] : (s.accounts ?? []).filter((x) => x !== a.accountNumber)
                  }).catch(() => {})
                }
              />
              <span className="mono">{a.accountNumber}</span>
              {a.nickname ? <span className="muted"> · {a.nickname}</span> : null}
              {a.canTrade === false ? <span className="muted"> · this login cannot trade it</span> : null}
            </label>
          ))}
        </div>

        <h3>Order safety</h3>
        <label className="check">
          <input
            type="checkbox"
            name="agent-approval"
            checked={s.requireApproval}
            onChange={(e) => void update({ requireApproval: e.target.checked }).catch(() => {})}
          />
          Ask me to approve every agent order, change and cancel
        </label>
        <div className="agent-limits">
          <NumberField name="agent-max-notional" label="Net premium cap per order" prefix="$" value={s.maxNotional} onCommit={(maxNotional) => update({ maxNotional })} />
          <NumberField
            name="agent-rate"
            label="Order actions per minute"
            value={s.maxActionsPerMinute}
            onCommit={(maxActionsPerMinute) => update({ maxActionsPerMinute })}
          />
        </div>
        <p className="muted agent-cap-note">
          The cap is on net premium (price × units × multiplier; market orders at a fresh bid/ask), for each order of a bracket. It
          does not limit the risk of short options, or what stop and market orders fill at. Cancels count as order actions.
        </p>
        <div className="agent-instruments">
          <span className="muted">Agents may trade</span>
          {INSTRUMENTS.map((t) => (
            <label key={t} className="check">
              <input
                type="checkbox"
                name={`inst-${t}`}
                checked={s.allowedInstrumentTypes.includes(t)}
                onChange={(e) =>
                  void update({
                    allowedInstrumentTypes: e.target.checked
                      ? [...s.allowedInstrumentTypes, t]
                      : s.allowedInstrumentTypes.filter((x) => x !== t)
                  }).catch(() => {})
                }
              />
              {t}
            </label>
          ))}
        </div>

        </fieldset>

        <h3>Recent activity</h3>
        {agent.audit.length ? (
          <div className="agent-audit">
            <table className="grid">
              <tbody>
                {agent.audit.map((e, i) => (
                  <tr key={`${e.time}-${i}`} title={e.args}>
                    <td className="muted">{new Date(e.time).toLocaleTimeString()}</td>
                    <td>{e.tool}</td>
                    <td className={`audit-${e.outcome}`}>{e.outcome}</td>
                    <td className="muted agent-detail">{e.detail ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">No agent activity yet.</p>
        )}

        {err && <p className="error-box">{err}</p>}
        <div className="modal-actions">
          <span className="spacer" />
          <button className="primary" onClick={onClose}>
            Done
          </button>
        </div>
    </Modal>
  )
}

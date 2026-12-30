import { useEffect, useState } from 'react'
import { plainNumber } from '@tasty-desk/core/typed'
import { AGENT_PERMISSIONS, type AgentSettings, type InstrumentType } from '@shared/types'
import { tasty } from '../api'
import { change } from '../settingsScreen'
import { agentBox, agentEdits, refreshAgent, updateAgent, useAccount, useAgent, useSettings, useStatus } from '../store/app'
import { cleanError } from './common'
import { NumberField } from './NumberField'
import { Field, Group } from './SettingsParts'

const INSTRUMENTS: InstrumentType[] = ['Equity', 'Equity Option', 'Future', 'Future Option', 'Cryptocurrency']

/** What a change is of: two changes of the same never go out at once, so none can undo the other. */
const partsOf = ({ permissions, ...rest }: Partial<AgentSettings>) => [...Object.keys(permissions ?? {}), ...Object.keys(rest)]

const turning = (on: boolean, what: string) => `Turning ${on ? 'on' : 'off'} ${what}…`
/** The one that `next` adds to or takes from a list. */
function turningOne(had: string[], next: string[]) {
  const one = [...had, ...next].find((x) => had.includes(x) !== next.includes(x))
  return one && turning(next.includes(one), one)
}

/** A number that is typed. In the box is what the server has: a new one shows once it is in force. */
function NumberSetting({
  label,
  value,
  waiting,
  onCommit,
  prefix,
  name
}: {
  label: string
  value: number
  waiting: boolean
  onCommit: (v: number) => void
  prefix?: string
  name: string
}) {
  const [text, setText] = useState(String(value))
  useEffect(() => setText(String(value)), [value])
  const commit = () => {
    const v = plainNumber(text)
    setText(String(value))
    if (v !== undefined && Number.isFinite(v) && v !== value) onCommit(v)
  }
  return (
    <label className="agent-num">
      {label}
      <span>
        {prefix}
        <NumberField
          name={name}
          text={text}
          readOnly={waiting}
          onText={setText}
          onBlur={commit}
          onKeyDown={(e) => e.key === 'Enter' && commit()}
        />
      </span>
    </label>
  )
}

/** What AI agents may do through this server (MCP). */
export function AgentSection() {
  const agent = useAgent()
  const edits = agentEdits.use()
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

  // a read that failed is tried again by coming here
  useEffect(() => {
    if (!agentBox.get()) void refreshAgent()
  }, [])

  if (!agent)
    return (
      <p className="set-lead" role="status">
        {status?.server?.state === 'connected' ? 'Unknown: the server has not answered yet.' : 'Unknown while not connected: this is kept on the server.'}
      </p>
    )
  const s = agent.settings
  const admin = !!agent.canAdmin
  const deviceId = status?.server?.deviceId ?? '<device-id>'

  const update = (patch: Partial<AgentSettings>) => {
    const parts = partsOf(patch)
    if (agentEdits.get().some((e) => partsOf(e).some((x) => parts.includes(x)))) return
    setErr(null)
    void change('Agents', () => updateAgent(patch)).catch(() => {})
  }
  const waits = (part: string) => edits.some((e) => partsOf(e).includes(part))
  /** What of a group is on its way to the server. Until it is confirmed, the controls show what holds. */
  const saying = (say: (e: Partial<AgentSettings>) => string | false | undefined) => edits.map(say).filter(Boolean).join(' ')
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
    <>
        <p className="set-lead">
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
        <Field name="Access">
          <label className="check">
            <input type="checkbox" name="agent-enabled" checked={s.enabled} aria-disabled={waits('enabled')} onChange={(e) => update({ enabled: e.target.checked })} />
            Allow agent access
          </label>
          <span className="agent-state">
            {agent.running ? (
              <span className="agent-running">
                Running at <code>{agent.url}</code>
              </span>
            ) : (
              s.enabled && <span className="muted">Not running</span>
            )}
            {waits('enabled') && <span role="status">{s.enabled ? 'Turning off…' : 'Turning on…'}</span>}
          </span>
        </Field>
        {agent.error && <p className="error-box">{agent.error}</p>}

        <Field name="Token">
          <div className="agent-token">
          {agent.tokenHint ? <code>{`••••${agent.tokenHint}`}</code> : <span className="muted">None yet</span>}
          <button className="small" disabled={!agent.tokenHint} onClick={() => run(() => tasty.copyAgent('token'), 'Token copied')}>
            Copy token
          </button>
          <button className="small" disabled={!agent.tokenHint} onClick={() => run(() => tasty.copyAgent('command'), 'Command copied')}>
            Copy Claude Code command
          </button>
          <button className="small" disabled={!agent.tokenHint} onClick={() => run(() => tasty.regenerateAgentToken(), 'New token made')}>
            Regenerate
          </button>
          {copied && <span className="agent-copied" role="status">{copied}</span>}
          </div>
          {agent.tokenHint && <pre className="agent-snippet">{snippet}</pre>}
        </Field>

        <Group title="Permissions" note={saying((e) => AGENT_PERMISSIONS.filter((p) => e.permissions && p.id in e.permissions).map((p) => turning(e.permissions![p.id], p.label)).join(' '))}>
        <div className="agent-perms">
          {AGENT_PERMISSIONS.map((p) => (
            <label key={p.id} className="check agent-perm">
              <input
                type="checkbox"
                name={`perm-${p.id}`}
                checked={s.permissions[p.id]}
                aria-disabled={waits(p.id)}
                onChange={(e) => update({ permissions: { [p.id]: e.target.checked } as AgentSettings['permissions'] })}
              />
              <b>{p.label}</b>
              <span className="muted">{p.description}</span>
            </label>
          ))}
        </div>

        </Group>
        <Group title="Accounts" note={saying((e) => e.accounts && turningOne(s.accounts ?? [], e.accounts))}>
        <p className="set-hint">Agents see and trade only the accounts ticked here. None by default.</p>
        <div className="agent-accounts">
          {accountList.map((a) => (
            <label key={a.accountNumber} className="check">
              <input
                type="checkbox"
                name={`agent-account-${a.accountNumber}`}
                checked={(s.accounts ?? []).includes(a.accountNumber)}
                aria-disabled={waits('accounts')}
                onChange={(e) =>
                  update({
                    accounts: e.target.checked ? [...(s.accounts ?? []), a.accountNumber] : (s.accounts ?? []).filter((x) => x !== a.accountNumber)
                  })
                }
              />
              <span className="mono">{a.accountNumber}</span>
              {a.nickname ? <span className="muted"> · {a.nickname}</span> : null}
              {a.canTrade === false ? <span className="muted"> · this login cannot trade it</span> : null}
            </label>
          ))}
        </div>

        </Group>
        <Group
          title="Order safety"
          note={saying(
            (e) =>
              (e.requireApproval !== undefined && turning(e.requireApproval, 'approval')) ||
              (e.maxNotional !== undefined && `Changing the cap to $${e.maxNotional}…`) ||
              (e.maxActionsPerMinute !== undefined && `Changing order actions to ${e.maxActionsPerMinute} per minute…`) ||
              (e.allowedInstrumentTypes && turningOne(s.allowedInstrumentTypes, e.allowedInstrumentTypes))
          )}
        >
        <label className="check">
          <input
            type="checkbox"
            name="agent-approval"
            checked={s.requireApproval}
            aria-disabled={waits('requireApproval')}
            onChange={(e) => update({ requireApproval: e.target.checked })}
          />
          Ask me to approve every agent order, change and cancel
        </label>
        <div className="agent-limits">
          <NumberSetting name="agent-max-notional" label="Net premium cap per order" prefix="$" value={s.maxNotional} waiting={waits('maxNotional')} onCommit={(maxNotional) => update({ maxNotional })} />
          <NumberSetting
            name="agent-rate"
            label="Order actions per minute"
            value={s.maxActionsPerMinute}
            waiting={waits('maxActionsPerMinute')}
            onCommit={(maxActionsPerMinute) => update({ maxActionsPerMinute })}
          />
        </div>
        <p className="set-hint">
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
                aria-disabled={waits('allowedInstrumentTypes')}
                onChange={(e) =>
                  update({
                    allowedInstrumentTypes: e.target.checked
                      ? [...s.allowedInstrumentTypes, t]
                      : s.allowedInstrumentTypes.filter((x) => x !== t)
                  })
                }
              />
              {t}
            </label>
          ))}
        </div>

        </Group>
        </fieldset>

        <Group title="Recent activity">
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
        </Group>

        {err && <p className="error-box" role="alert">{err}</p>}
    </>
  )
}

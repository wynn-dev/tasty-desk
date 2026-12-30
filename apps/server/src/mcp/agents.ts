import type { AgentAuditEntry, AgentPermission, AgentSettings, AgentStatus, InstrumentType } from '@tasty-desk/core/types'
import { loosensUnapproved } from '@tasty-desk/core/agentSettings'
import { MAX_OPEN_APPROVALS, type ApprovalBroker } from '../approvals'
import { lacks, powerToSend } from '../auth'
import { DEFAULT_AGENT_SETTINGS, ENV_LABEL } from '../config'
import type { Store } from '../db'
import type { SecretBox } from '../secrets'
import type { ServerSession } from '../session'
import { VERSION } from '../version'
import { checkIntentInstruments, RateLimiter } from './guards'
import { maskToken } from './security'
import { agentTokenBlob, agentTokenMayBeKnownTo, decryptAgentToken, newAgentToken } from './token'
import { OrderError, type EnginePrincipal, type OrderEngine } from '../orders/engine'
import type { IntentRow } from '../orders/intents'
import { McpHandler } from './server'
import { orderPowers, ToolError, type AgentEngine, type ApprovalAsk, type ToolContext, type TradingSession } from './tools'

const AUDIT_KEEP = 20
const INSTRUMENT_TYPES: InstrumentType[] = ['Equity', 'Equity Option', 'Future', 'Future Option', 'Cryptocurrency']
const PERMS: AgentPermission[] = ['market:read', 'account:read', 'orders:read', 'orders:preview', 'orders:place', 'orders:modify']

const adds = (had: readonly string[], next: unknown) => Array.isArray(next) && next.some((x) => !had.includes(x))

export interface AgentServiceOptions {
  store: Store
  box: SecretBox
  session: () => ServerSession
  approvals: ApprovalBroker
  /** base URL clients use (the MCP endpoint is <base>/mcp) */
  publicUrl: () => string
  allowedHosts: () => string[] | null
  allowedOrigins: () => string[]
  forceReadOnly: boolean
  /** status changed (settings, token, audit): push to devices */
  onChange: () => void
}

/**
 * MCP for AI agents, served by the Tasty Desk server at /mcp. Same tools,
 * permissions, guards and audit as before; approvals now go to the owner's
 * connected devices. The bearer token is encrypted at rest and only revealed
 * to admin devices (which copy it to the clipboard, never into a UI).
 */
export class AgentService {
  /** the decrypted token, and the ciphertext it came from */
  private cached: { blob?: string; token: string | null } = { token: null }
  private limiter: RateLimiter
  /** requests for approval, held to as many a minute as actions */
  private asks: RateLimiter
  private engine: OrderEngine | null = null
  readonly handler: McpHandler

  constructor(private opts: AgentServiceOptions) {
    this.limiter = new RateLimiter(() => this.settings.maxActionsPerMinute)
    this.asks = new RateLimiter(() => this.settings.maxActionsPerMinute)
    this.handler = new McpHandler({
      token: () => (this.settings.enabled ? this.token : null),
      permissions: () => this.settings.permissions,
      context: (token) => this.context(principalId(token)),
      version: VERSION,
      allowedHosts: opts.allowedHosts,
      allowedOrigins: opts.allowedOrigins
    })
  }

  attachEngine(e: OrderEngine) {
    this.engine = e
  }

  get settings(): AgentSettings {
    const s = this.opts.store.getKv<Partial<AgentSettings>>('agent') ?? {}
    return {
      ...DEFAULT_AGENT_SETTINGS,
      ...s,
      permissions: { ...DEFAULT_AGENT_SETTINGS.permissions, ...(s.permissions ?? {}) },
      accounts: Array.isArray(s.accounts) ? s.accounts.filter((a) => typeof a === 'string') : []
    }
  }

  get url() {
    return `${this.opts.publicUrl()}/mcp`
  }

  /** Always the stored token: the CLI can regenerate it while the server runs. */
  private get token(): string | null {
    const blob = agentTokenBlob(this.opts.store)
    if (blob === this.cached.blob) return this.cached.token
    let token: string | null = null
    try {
      if (blob) token = decryptAgentToken(this.opts.box, blob)
    } catch (e) {
      console.error('[mcp] could not decrypt the agent token', (e as Error).message)
    }
    this.cached = { blob, token }
    return token
  }

  /** Is this the agent that has access right now? */
  private current(id: string): boolean {
    const token = this.token
    return this.settings.enabled && !!token && principalId(token) === id
  }

  private settingsVersion(): string {
    return new Bun.CryptoHasher('sha256').update(JSON.stringify(this.settings)).digest('hex').slice(0, 16)
  }

  /**
   * Would this patch, decided on the settings of `version`, loosen newer ones? Reductions always apply.
   * Lists come whole: an older one must not bring back what was taken out meanwhile, also while approval is on.
   */
  loosensNewer(patch: Partial<AgentSettings>, version: unknown): boolean {
    if (version === undefined || version === this.settingsVersion()) return false
    const { accounts, allowedInstrumentTypes } = this.settings
    return loosensUnapproved(this.settings, patch) || adds(accounts, patch.accounts) || adds(allowedInstrumentTypes, patch.allowedInstrumentTypes)
  }

  status(canAdmin = false): AgentStatus {
    const known = agentTokenMayBeKnownTo(this.opts.store)
    return {
      settings: this.settings,
      settingsVersion: this.settingsVersion(),
      running: this.settings.enabled && !!this.token,
      url: this.url,
      tokenHint: maskToken(this.token),
      tokenMayBeKnownTo: known.length ? known.map(({ id, name, revokedAt }) => ({ id, name, revokedAt })) : undefined,
      forceReadOnly: this.opts.forceReadOnly,
      audit: this.audit(),
      canAdmin
    }
  }

  private audit(): AgentAuditEntry[] {
    return this.opts.store.recentAudit('agent', AUDIT_KEEP).map(({ actor: _a, deviceId: _d, ...e }) => e)
  }

  /** The settings as `patch` would leave them. */
  private patched(patch: Partial<AgentSettings>): AgentSettings {
    const cur = this.settings
    const clean = sanitize(patch)
    return { ...cur, ...clean, permissions: { ...cur.permissions, ...(clean.permissions ?? {}) } }
  }

  /** Would `patch` let agents trade more than they may now? */
  widens(patch: Partial<AgentSettings>): boolean {
    const [cur, next] = [this.settings, this.patched(patch)]
    const added = (a: string[], b: string[]) => b.some((x) => !a.includes(x))
    return (
      (next.enabled && !cur.enabled) ||
      orderPowers(next).some((path) => !orderPowers(cur).includes(path)) ||
      (cur.requireApproval && !next.requireApproval) ||
      next.maxNotional > cur.maxNotional ||
      next.maxActionsPerMinute > cur.maxActionsPerMinute ||
      added(cur.accounts, next.accounts) ||
      added(cur.allowedInstrumentTypes, next.allowedInstrumentTypes)
    )
  }

  /** `commit` runs the writes in one transaction; nothing in memory changes and nobody is told unless it succeeds. */
  update(patch: Partial<AgentSettings>, commit: <T>(write: () => T) => T): void {
    const enabled = commit(() => {
      const next = this.patched(patch)
      this.opts.store.setKv('agent', next)
      if (next.enabled && !this.token) newAgentToken(this.opts.store, this.opts.box)
      return next.enabled
    })
    if (!enabled) this.opts.approvals.rejectAll()
    this.opts.onChange()
  }

  regenerateToken(commit: <T>(write: () => T) => T): void {
    // The handler reads the token on every request: the old one stops working now.
    commit(() => newAgentToken(this.opts.store, this.opts.box))
    this.opts.onChange()
  }

  revealToken(): { token: string; url: string } {
    const token = this.token
    if (!token || !this.settings.enabled) throw new Error('Turn on agent access first to create a token')
    return { token, url: this.url }
  }

  /** Serve /mcp. Disabled access answers 404 so the endpoint is invisible. */
  handle(req: Request): Promise<Response> | Response {
    if (!this.settings.enabled) return new Response('Not found', { status: 404 })
    return this.handler.handle(req)
  }

  // ------------------------------------------------------------ tool context

  private sessionAdapter(): TradingSession {
    const s = this.opts.session()
    const b = s.need()
    return {
      env: s.env,
      search: (q) => b.search(q),
      resolve: (i) => b.resolve(i),
      chain: (u) => b.chain(u),
      accounts: () => b.accounts,
      snapshot: (acct) => b.snapshot(acct),
      todayOrders: (acct) => b.todayOrders(acct)
    }
  }

  /**
   * The agent a call was admitted as, as an order-engine principal. Everything is re-read right
   * before dispatch, under the claim's write lock: agent access on, the permission for this operation,
   * the account still enabled for agents, instrument types, the token (by
   * principal id), and, when approval is required, an approval of THIS
   * intent by a device that still exists and still holds the permission, and
   * the actions of the last minute.
   */
  private principal(id: string): EnginePrincipal {
    const store = this.opts.store
    return {
      ref: { kind: 'agent', id, name: 'Agent (MCP)' },
      take: () => this.limiter.take(),
      owns: (row: IntentRow) => row.principal.kind === 'agent' && row.principal.id === id,
      authorize: (row: IntentRow) => {
        const st = this.settings
        if (row.principal.id !== id || !this.current(id)) throw new OrderError('forbidden', 'Agent access was turned off or its token changed; nothing was sent')
        const perm: AgentPermission = row.operation === 'place' || row.operation === 'bracket' ? 'orders:place' : 'orders:modify'
        if (st.permissions[perm] !== true) throw new OrderError('forbidden', `The ${perm} agent permission is off; nothing was sent`)
        if (!st.accounts.includes(row.account)) throw new OrderError('forbidden', `Account ${row.account} is not enabled for agents; nothing was sent`)
        const bad = checkIntentInstruments(row, st.allowedInstrumentTypes)
        if (bad) throw new OrderError('forbidden', `${bad}; nothing was sent`)
        if (st.requireApproval) {
          if (row.review !== 'approved' || !row.approval) throw new OrderError('forbidden', 'This action was not approved by the owner; nothing was sent')
          const d = store.device(row.approval.deviceId)
          if (!d || d.revokedAt || lacks(d.permissions, powerToSend(row.operation) === 'place' ? 'approve:trade' : 'approve:modify')) throw new OrderError('forbidden', 'The device that approved this was revoked or lost the permission; nothing was sent')
          if (d.tradeKeyPublic !== row.approval.tradeKey || (d.needsTradeKey && !row.approval.tradeKey))
            throw new OrderError('forbidden', 'The trade key of the device that approved this changed since; nothing was sent. Review it again and ask for a new approval.')
        }
        // The limiter only counts attempts in this process; the sends on record decide.
        if (this.engine!.intents.agentSends(row.env, Date.now() - 60_000) >= st.maxActionsPerMinute)
          throw new OrderError('rate_limited', 'Rate limit for agent order actions reached; nothing was sent. Try again in a minute.')
      }
    }
  }

  private engineAdapter(id: string): AgentEngine {
    const e = this.engine
    if (!e) throw new Error('The order engine is not ready')
    const p = this.principal(id)
    return {
      preview: (params) => e.preview(p, params),
      prepareCancel: (params) => e.prepareCancel(p, params),
      submit: (params, hooks) => e.submit(p, params, hooks),
      get: (id) => e.get(p, id),
      list: (acct) => e.list({ account: acct, principal: p.ref }),
      row: (id) => {
        const r = e.row(id)
        return r && p.owns(r) ? r : undefined
      },
      premium: (id) => e.premium(id),
      tradingBlocked: () => e.tradingBlocked(),
      approveOnce: (row, ask) => e.approveOnce(row, ask)
    }
  }

  /**
   * Ask the owner, unless the agent asks too much: every request covers the app
   * on each device until it is answered. Refused here, nothing is shown and the
   * review stays good, so the same call can be made again later. A request that
   * ends (answered, timed out, withdrawn, its devices gone) is no longer waiting.
   */
  private ask(ask: ApprovalAsk, signal?: AbortSignal) {
    const { approvals } = this.opts
    if (approvals.size >= MAX_OPEN_APPROVALS)
      throw new ToolError(`Too many requests are waiting for the owner's approval (${MAX_OPEN_APPROVALS} at most). Nothing was asked or sent. Make this call again once one of them is answered or has timed out.`, 'denied')
    if (!this.asks.take()) throw new ToolError('Rate limit for agent order actions reached: asking for approval counts too. Nothing was asked or sent. Try again in a minute.', 'denied')
    return approvals.request(ask, ENV_LABEL[this.opts.session().env], signal)
  }

  private context(id: string): ToolContext {
    return {
      session: () => this.sessionAdapter(),
      engine: () => this.engineAdapter(id),
      settings: () => this.settings,
      stillAdmitted: () => {
        if (!this.current(id)) throw new Error('Agent access was turned off or its token changed; nothing was done')
      },
      quotes: (syms, ms) => this.opts.session().hub.snapshotQuotes(syms, ms),
      approve: (ask, signal) => this.ask(ask, signal),
      audit: (e) => {
        this.opts.store.audit({ actor: 'agent', action: e.tool, permission: e.permission, args: e.args, outcome: e.outcome, detail: e.detail })
        this.opts.onChange()
      }
    }
  }
}

/** An agent is its token: a new token cannot send intents made under the old one. */
const principalId = (token: string) => `agent:${new Bun.CryptoHasher('sha256').update(token).digest('hex').slice(0, 16)}`

/** Accept only well-formed values from clients. */
export function sanitize(p: Partial<AgentSettings>): Partial<AgentSettings> {
  const out: Partial<AgentSettings> = {}
  if (typeof p.enabled === 'boolean') out.enabled = p.enabled
  if (p.permissions && typeof p.permissions === 'object') {
    const perms: Partial<Record<AgentPermission, boolean>> = {}
    for (const k of PERMS) if (typeof p.permissions[k] === 'boolean') perms[k] = p.permissions[k]
    out.permissions = perms as Record<AgentPermission, boolean>
  }
  if (typeof p.requireApproval === 'boolean') out.requireApproval = p.requireApproval
  if (p.maxNotional !== undefined) {
    if (!(typeof p.maxNotional === 'number' && Number.isFinite(p.maxNotional) && p.maxNotional >= 0)) throw new Error('The net premium cap must be 0 or more')
    out.maxNotional = p.maxNotional
  }
  if (Array.isArray(p.accounts)) out.accounts = [...new Set(p.accounts.filter((a): a is string => typeof a === 'string' && a.length > 0 && a.length <= 32))]
  if (Array.isArray(p.allowedInstrumentTypes)) out.allowedInstrumentTypes = INSTRUMENT_TYPES.filter((t) => p.allowedInstrumentTypes!.includes(t))
  if (p.maxActionsPerMinute !== undefined) {
    if (!Number.isInteger(p.maxActionsPerMinute) || p.maxActionsPerMinute < 1 || p.maxActionsPerMinute > 60)
      throw new Error('Actions per minute must be from 1 to 60')
    out.maxActionsPerMinute = p.maxActionsPerMinute
  }
  return out
}

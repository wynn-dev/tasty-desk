import type { AgentAuditEntry, AgentPermission, AgentSettings, AgentStatus, InstrumentType } from '@tasty-desk/core/types'
import type { ApprovalBroker } from '../approvals'
import { DEFAULT_AGENT_SETTINGS, ENV_LABEL } from '../config'
import type { Store } from '../db'
import type { SecretBox } from '../secrets'
import type { ServerSession } from '../session'
import { VERSION } from '../version'
import { RateLimiter } from './guards'
import { generateToken, maskToken } from './security'
import { McpHandler } from './server'
import type { ToolContext, TradingSession } from './tools'

const AUDIT_KEEP = 20
const TOKEN_SECRET = 'mcp_token'
const INSTRUMENT_TYPES: InstrumentType[] = ['Equity', 'Equity Option', 'Future', 'Future Option', 'Cryptocurrency']
const PERMS: AgentPermission[] = ['market:read', 'account:read', 'orders:read', 'orders:preview', 'orders:place', 'orders:modify']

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
  private token: string | null
  private limiter: RateLimiter
  readonly handler: McpHandler

  constructor(private opts: AgentServiceOptions) {
    this.token = this.loadToken()
    this.limiter = new RateLimiter(() => this.settings.maxActionsPerMinute)
    this.handler = new McpHandler({
      token: () => (this.settings.enabled ? this.token : null),
      permissions: () => this.settings.permissions,
      context: this.context(),
      version: VERSION,
      allowedHosts: opts.allowedHosts,
      allowedOrigins: opts.allowedOrigins
    })
  }

  get settings(): AgentSettings {
    const s = this.opts.store.getKv<Partial<AgentSettings>>('agent') ?? {}
    return { ...DEFAULT_AGENT_SETTINGS, ...s, permissions: { ...DEFAULT_AGENT_SETTINGS.permissions, ...(s.permissions ?? {}) } }
  }

  get url() {
    return `${this.opts.publicUrl()}/mcp`
  }

  private loadToken(): string | null {
    const blob = this.opts.store.getSecret(TOKEN_SECRET)
    if (!blob) return null
    try {
      return this.opts.box.decrypt(TOKEN_SECRET, blob)
    } catch (e) {
      console.error('[mcp] could not decrypt the agent token', (e as Error).message)
      return null
    }
  }

  private saveToken(t: string) {
    this.opts.store.setSecret(TOKEN_SECRET, this.opts.box.encrypt(TOKEN_SECRET, t))
    this.token = t
  }

  status(canAdmin = false): AgentStatus {
    return {
      settings: this.settings,
      running: this.settings.enabled && !!this.token,
      url: this.url,
      tokenHint: maskToken(this.token),
      forceReadOnly: this.opts.forceReadOnly,
      audit: this.audit(),
      canAdmin
    }
  }

  private audit(): AgentAuditEntry[] {
    return this.opts.store.recentAudit('agent', AUDIT_KEEP).map(({ actor: _a, deviceId: _d, ...e }) => e)
  }

  update(patch: Partial<AgentSettings>): void {
    const clean = sanitize(patch)
    const cur = this.settings
    const next = { ...cur, ...clean, permissions: { ...cur.permissions, ...(clean.permissions ?? {}) } }
    this.opts.store.setKv('agent', next)
    if (next.enabled && !this.token) this.saveToken(generateToken())
    if (!next.enabled) this.opts.approvals.rejectAll()
    this.opts.onChange()
  }

  regenerateToken(): void {
    // The handler reads the token on every request: the old one stops working now.
    this.saveToken(generateToken())
    this.opts.onChange()
  }

  revealToken(): { token: string; url: string } {
    if (!this.token || !this.settings.enabled) throw new Error('Turn on agent access first to create a token')
    return { token: this.token, url: this.url }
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
    const same = () => {
      if (s.brokerage !== b) throw new Error('The tastytrade connection changed while this was pending. Nothing was sent.')
    }
    return {
      env: s.env,
      search: (q) => b.search(q),
      resolve: (i) => b.resolve(i),
      chain: (u) => b.chain(u),
      snapshot: () => b.account.snapshot(),
      todayOrders: () => b.todayOrders(),
      dryRun: (o) => b.dryRun(o),
      dryRunBracket: (bk) => b.dryRunBracket(bk),
      submit: async (o) => (same(), b.submit(o)),
      submitBracket: async (bk) => (same(), b.submitBracket(bk)),
      replace: async (id, o) => (same(), b.replace(id, o)),
      cancel: async (id) => (same(), b.cancel(id)),
      assertCanTrade: () => {
        same()
        s.guardTrading()
      }
    }
  }

  private context(): ToolContext {
    return {
      session: () => this.sessionAdapter(),
      settings: () => this.settings,
      quotes: (syms, ms) => this.opts.session().hub.snapshotQuotes(syms, ms),
      approve: (ask, signal) => this.opts.approvals.request(ask, ENV_LABEL[this.opts.session().env], signal),
      limiter: this.limiter,
      audit: (e) => {
        this.opts.store.audit({ actor: 'agent', action: e.tool, permission: e.permission, args: e.args, outcome: e.outcome, detail: e.detail })
        this.opts.onChange()
      }
    }
  }
}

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
    if (!(typeof p.maxNotional === 'number' && Number.isFinite(p.maxNotional) && p.maxNotional >= 0)) throw new Error('Max order value must be 0 or more')
    out.maxNotional = p.maxNotional
  }
  if (Array.isArray(p.allowedInstrumentTypes)) out.allowedInstrumentTypes = INSTRUMENT_TYPES.filter((t) => p.allowedInstrumentTypes!.includes(t))
  if (p.maxActionsPerMinute !== undefined) {
    if (!Number.isInteger(p.maxActionsPerMinute) || p.maxActionsPerMinute < 1 || p.maxActionsPerMinute > 60)
      throw new Error('Actions per minute must be from 1 to 60')
    out.maxActionsPerMinute = p.maxActionsPerMinute
  }
  return out
}

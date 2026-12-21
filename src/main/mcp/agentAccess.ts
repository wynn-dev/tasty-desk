import { app, BrowserWindow, clipboard } from 'electron'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { EVT } from '@shared/ipc'
import type { AgentApproval, AgentAuditEntry, AgentPermission, AgentSettings, AgentStatus, InstrumentType } from '@shared/types'
import type { Session } from '../session'
import { dataDir, FORCE_READ_ONLY, store } from '../settings'
import { RateLimiter } from './guards'
import { generateToken, maskToken } from './security'
import { McpHttpServer } from './server'
import type { ApprovalAsk, ToolContext, TradingSession } from './tools'

const APPROVAL_TIMEOUT_MS = 60_000
const AUDIT_KEEP = 20
const AUDIT_MAX_BYTES = 5 * 1024 * 1024
const ENV_LABEL: Record<string, string> = { mock: 'SIMULATOR', sandbox: 'SANDBOX', production: 'LIVE' }
const INSTRUMENT_TYPES: InstrumentType[] = ['Equity', 'Equity Option', 'Future', 'Future Option', 'Cryptocurrency']
const PERMS: AgentPermission[] = ['market:read', 'account:read', 'orders:read', 'orders:preview', 'orders:place', 'orders:modify']

interface Pending {
  resolve(ok: boolean): void
  webContentsId: number
  cleanup(): void
}

/** Owns the MCP server, its token, the audit log and in-app approvals. Main process only. */
export class AgentAccess {
  private server: McpHttpServer | null = null
  private token: string | null = null
  private error: string | undefined
  private audit: AgentAuditEntry[] = []
  private pending = new Map<string, Pending>()
  private limiter = new RateLimiter(() => store.agent.maxActionsPerMinute)
  private applying: Promise<void> = Promise.resolve()

  constructor(
    private getSession: () => Session,
    private broadcast: (channel: string, payload: unknown) => void
  ) {
    this.token = store.loadAgentToken()
    this.audit = this.readAuditTail()
    if (process.env.TASTY_E2E === '1') {
      // Test-only hook: lets Playwright read the token from main. Never set in normal use.
      ;(globalThis as Record<string, unknown>).__tastyE2E = { agentToken: () => this.token }
    }
  }

  private get auditPath() {
    return join(dataDir(), 'mcp-audit.jsonl')
  }

  get url() {
    return `http://127.0.0.1:${store.agent.port}/mcp`
  }

  status(): AgentStatus {
    return {
      settings: store.agent,
      running: !!this.server,
      error: this.error,
      url: this.url,
      tokenHint: maskToken(this.token),
      forceReadOnly: FORCE_READ_ONLY,
      audit: this.audit
    }
  }

  private emit() {
    this.broadcast(EVT.agentStatus, this.status())
  }

  /** Start/stop/restart the server to match settings. Serialized. */
  apply(): Promise<void> {
    this.applying = this.applying.then(() => this.reconcile()).catch((e) => console.error('[mcp] apply failed', e))
    return this.applying
  }

  private async reconcile() {
    const s = store.agent
    if (!s.enabled) {
      this.error = undefined
      await this.stopServer()
      return this.emit()
    }
    if (this.server && this.server.port === s.port) return this.emit()
    await this.stopServer()
    try {
      if (!this.token) {
        const t = generateToken()
        store.saveAgentToken(t)
        this.token = t
      }
      const server = new McpHttpServer({
        port: s.port,
        token: () => this.token,
        permissions: () => store.agent.permissions,
        context: this.context(),
        version: app.getVersion()
      })
      await server.start()
      this.server = server
      this.error = undefined
    } catch (e) {
      this.error = (e as Error).message
    }
    this.emit()
  }

  private async stopServer() {
    const s = this.server
    this.server = null
    this.rejectAllPending()
    await s?.stop()
  }

  stop() {
    void this.stopServer()
  }

  update(patch: Partial<AgentSettings>): AgentStatus {
    store.updateAgent(sanitize(patch))
    void this.apply()
    return this.status()
  }

  regenerateToken(): AgentStatus {
    const t = generateToken()
    store.saveAgentToken(t)
    this.token = t // the server reads this on every request: the old token stops working now
    this.emit()
    return this.status()
  }

  copy(kind: 'token' | 'command') {
    if (!this.token) throw new Error('Turn on agent access first to create a token')
    clipboard.writeText(
      kind === 'token'
        ? this.token
        : `claude mcp add --transport http tasty-desk ${this.url} --header "Authorization: Bearer ${this.token}"`
    )
  }

  // ------------------------------------------------------------ approvals

  respond(id: string, approved: boolean, webContentsId: number) {
    const p = this.pending.get(id)
    // Only the window that was asked can answer.
    if (!p || p.webContentsId !== webContentsId) return
    this.finish(id, approved)
  }

  private finish(id: string, approved: boolean) {
    const p = this.pending.get(id)
    if (!p) return
    this.pending.delete(id)
    p.cleanup()
    this.broadcast(EVT.agentApprovalDone, id)
    p.resolve(approved)
  }

  private rejectAllPending() {
    for (const id of [...this.pending.keys()]) this.finish(id, false)
  }

  private approve(ask: ApprovalAsk, envLabel: string, signal?: AbortSignal): Promise<boolean> {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.isVisible())
    if (!win || win.isDestroyed()) return Promise.resolve(false)
    const id = randomUUID()
    const req: AgentApproval = { id, title: ask.title, lines: ask.lines, env: envLabel, expiresAt: Date.now() + APPROVAL_TIMEOUT_MS }
    return new Promise<boolean>((resolve) => {
      const wc = win.webContents
      const gone = () => this.finish(id, false)
      const timer = setTimeout(gone, APPROVAL_TIMEOUT_MS)
      const cleanup = () => {
        clearTimeout(timer)
        wc.off('destroyed', gone)
        wc.off('did-navigate', gone)
        wc.off('render-process-gone', gone)
        signal?.removeEventListener('abort', gone)
      }
      this.pending.set(id, { resolve, webContentsId: wc.id, cleanup })
      // A reload or crash loses the modal: treat it as a reject.
      wc.on('destroyed', gone)
      wc.on('did-navigate', gone)
      wc.on('render-process-gone', gone)
      if (signal?.aborted) return gone()
      signal?.addEventListener('abort', gone)
      if (win.isMinimized()) win.restore()
      if (!win.isVisible()) win.showInactive()
      win.flashFrame(true)
      wc.send(EVT.agentApproval, req)
    }).finally(() => {
      if (!win.isDestroyed()) win.flashFrame(false)
    })
  }

  // ------------------------------------------------------------ tool context

  private sessionAdapter(): TradingSession {
    const s = this.getSession()
    const same = () => {
      if (this.getSession() !== s) throw new Error('The connection changed while this was pending. Nothing was sent.')
    }
    return {
      env: s.env,
      search: (q) => s.search(q),
      resolve: (i) => s.resolve(i),
      chain: (u) => s.chain(u),
      snapshot: () => s.account?.snapshot() ?? { accounts: [], positions: [], orders: [] },
      todayOrders: () => s.todayOrders(),
      dryRun: (o) => s.dryRun(o),
      dryRunBracket: (b) => s.dryRunBracket(b),
      submit: async (o) => (same(), s.submit(o)),
      submitBracket: async (b) => (same(), s.submitBracket(b)),
      replace: async (id, o) => (same(), s.replace(id, o)),
      cancel: async (id) => (same(), s.cancel(id)),
      assertCanTrade: () => {
        same()
        s.guardTrading()
      }
    }
  }

  private context(): ToolContext {
    return {
      session: () => this.sessionAdapter(),
      settings: () => store.agent,
      quotes: (syms, ms) => this.getSession().md.snapshotQuotes(syms, ms),
      approve: (ask, signal) => this.approve(ask, ENV_LABEL[this.getSession().env] ?? this.getSession().env, signal),
      limiter: this.limiter,
      audit: (e) => this.appendAudit(e)
    }
  }

  // ------------------------------------------------------------ audit log

  private appendAudit(e: AgentAuditEntry) {
    try {
      const p = this.auditPath
      if (existsSync(p) && statSync(p).size > AUDIT_MAX_BYTES) renameSync(p, `${p}.1`)
      appendFileSync(p, `${JSON.stringify(e)}\n`, { mode: 0o600 })
    } catch (err) {
      console.error('[mcp] audit write failed', err)
    }
    this.audit = [e, ...this.audit].slice(0, AUDIT_KEEP)
    this.emit()
  }

  private readAuditTail(): AgentAuditEntry[] {
    try {
      if (!existsSync(this.auditPath)) return []
      const lines = readFileSync(this.auditPath, 'utf8').trim().split('\n').slice(-AUDIT_KEEP)
      return lines
        .flatMap((l) => {
          try {
            return [JSON.parse(l) as AgentAuditEntry]
          } catch {
            return []
          }
        })
        .reverse()
    } catch {
      return []
    }
  }
}

/** Accept only well-formed values from the renderer. */
function sanitize(p: Partial<AgentSettings>): Partial<AgentSettings> {
  const out: Partial<AgentSettings> = {}
  if (typeof p.enabled === 'boolean') out.enabled = p.enabled
  if (p.port !== undefined) {
    if (!Number.isInteger(p.port) || p.port < 1024 || p.port > 65535) throw new Error('Port must be a whole number from 1024 to 65535')
    out.port = p.port
  }
  if (p.permissions) {
    const perms: Partial<Record<AgentPermission, boolean>> = {}
    for (const k of PERMS) if (typeof p.permissions[k] === 'boolean') perms[k] = p.permissions[k]
    out.permissions = perms as Record<AgentPermission, boolean>
  }
  if (typeof p.requireApproval === 'boolean') out.requireApproval = p.requireApproval
  if (p.maxNotional !== undefined) {
    if (!(typeof p.maxNotional === 'number' && Number.isFinite(p.maxNotional) && p.maxNotional >= 0)) throw new Error('Max order value must be 0 or more')
    out.maxNotional = p.maxNotional
  }
  if (p.allowedInstrumentTypes) out.allowedInstrumentTypes = INSTRUMENT_TYPES.filter((t) => p.allowedInstrumentTypes!.includes(t))
  if (p.maxActionsPerMinute !== undefined) {
    if (!Number.isInteger(p.maxActionsPerMinute) || p.maxActionsPerMinute < 1 || p.maxActionsPerMinute > 60)
      throw new Error('Actions per minute must be from 1 to 60')
    out.maxActionsPerMinute = p.maxActionsPerMinute
  }
  return out
}

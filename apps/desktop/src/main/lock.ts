import { app, powerMonitor, systemPreferences } from 'electron'
import type { LockSettings, LockState } from '@shared/desktop'
import type { Order, OrderIntent, OrderRequest } from '@shared/types'

export const DEFAULT_LOCK: LockSettings = { enabled: true, idleMinutes: 5, orderAuth: 'every' }

type AuthResult = { ok: true } | { ok: false; error: string; unavailable?: boolean }
export type Authenticator = (reason: string) => Promise<AuthResult>

/**
 * macOS user presence through Touch ID. Electron's promptTouchID asks for
 * "user presence" (kSecAccessControlUserPresence), so macOS offers the
 * account password when Touch ID is unavailable, not enrolled, or failed.
 */
export const touchIdAuthenticator: Authenticator = async (reason) => {
  if (process.platform !== 'darwin') return { ok: false, error: 'App lock needs macOS', unavailable: true }
  try {
    await systemPreferences.promptTouchID(reason)
    return { ok: true }
  } catch (e) {
    const msg = (e as Error)?.message || String(e)
    // A Mac without a login password has nothing to check against.
    return { ok: false, error: /cancel/i.test(msg) ? 'Cancelled' : msg, unavailable: /passcode not set/i.test(msg) }
  }
}

/**
 * Locks the windows (they show a lock screen and no account data) on launch,
 * on sleep or screen lock, and after `idleMinutes` without keyboard or mouse
 * input anywhere on the Mac; unlocking takes Touch ID or the account
 * password. Order actions ask again (every time, or once per unlock).
 * Enforced here in main: a renderer cannot skip it.
 */
export class AppLock {
  private locked = false
  private reason: string | undefined
  private error: string | undefined
  private prompt: Promise<AuthResult> | null = null
  private lastAuthAt = 0
  private idleTimer: NodeJS.Timeout | null = null

  constructor(
    private settings: LockSettings,
    private save: (s: LockSettings) => void,
    private onChange: (s: LockState) => void,
    private authenticate: Authenticator = touchIdAuthenticator
  ) {}

  /** Call once the app is ready. Locks at launch when enabled. */
  start() {
    if (this.settings.enabled) this.lockNow('launch')
    const sys = (why: string) => () => this.settings.enabled && this.lockNow(why)
    powerMonitor.on('suspend', sys('sleep'))
    powerMonitor.on('lock-screen', sys('screen'))
    this.idleTimer = setInterval(() => this.checkIdle(), 10_000)
    this.idleTimer.unref?.()
  }

  setAuthenticator(a: Authenticator) {
    this.authenticate = a
  }

  get isLocked() {
    return this.locked
  }

  state(): LockState {
    return {
      locked: this.locked,
      settings: { ...this.settings },
      touchId: process.platform === 'darwin' && safeCanPromptTouchID(),
      authenticating: !!this.prompt,
      reason: this.reason,
      error: this.error
    }
  }

  private emit() {
    this.onChange(this.state())
  }

  private checkIdle() {
    if (!this.settings.enabled || this.locked || this.settings.idleMinutes <= 0) return
    if (powerMonitor.getSystemIdleTime() >= this.settings.idleMinutes * 60) this.lockNow('idle')
  }

  lockNow(reason = 'manual') {
    if (this.locked) return
    this.locked = true
    this.reason = reason
    this.error = undefined
    this.lastAuthAt = 0
    this.emit()
  }

  /** Show the Touch ID / password prompt; unlock on success. */
  async unlock(): Promise<LockState> {
    if (!this.locked) return this.state()
    const r = await this.ask('unlock Tasty Desk')
    if (r.ok || r.unavailable) {
      this.locked = false
      this.reason = undefined
      this.error = r.ok ? undefined : `${r.error}: app lock cannot protect this Mac`
      this.lastAuthAt = Date.now()
    } else this.error = r.error
    this.emit()
    return this.state()
  }

  /**
   * Before an order is sent, changed or cancelled. Throws when the user
   * declines (or the app is locked).
   */
  async authorizeOrder(what: string): Promise<void> {
    if (this.locked) throw new Error('Tasty Desk is locked. Unlock it first.')
    if (this.settings.orderAuth === 'unlock' && this.lastAuthAt && Date.now() - this.lastAuthAt < Math.max(1, this.settings.idleMinutes) * 60_000) return
    const r = await this.ask(what)
    if (r.ok || r.unavailable) {
      this.lastAuthAt = Date.now()
      return
    }
    throw new Error(r.error === 'Cancelled' ? 'Not sent: Touch ID was cancelled.' : `Not sent: ${r.error}`)
  }

  update(patch: Partial<LockSettings>): LockState {
    const next: LockSettings = { ...this.settings }
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled
    if (Number.isFinite(patch.idleMinutes)) next.idleMinutes = Math.max(0, Math.min(240, Math.round(patch.idleMinutes!)))
    if (patch.orderAuth === 'every' || patch.orderAuth === 'unlock') next.orderAuth = patch.orderAuth
    this.settings = next
    this.save(next)
    this.emit()
    return this.state()
  }

  /** One prompt at a time; concurrent callers share it. */
  private ask(reason: string): Promise<AuthResult> {
    if (this.prompt) return this.prompt
    this.prompt = this.authenticate(reason).finally(() => {
      this.prompt = null
      this.emit()
    })
    this.emit()
    return this.prompt
  }
}

function safeCanPromptTouchID() {
  try {
    return systemPreferences.canPromptTouchID()
  } catch {
    return false
  }
}

/** Test builds only: an authenticator the e2e suite drives (never in a packaged app). */
export function testHooksEnabled() {
  return process.env.TASTY_DESK_TEST_HOOKS === '1' && !app.isPackaged
}

/** "buy 100 AAPL limit 190.5": what the order does, for the Touch ID prompt. */
export function describeOrder(o: Pick<OrderRequest, 'legs' | 'orderType' | 'price' | 'stopTrigger'>): string {
  const legs = (o.legs ?? []).map((l) => `${String(l.action).replace(/ to (Open|Close)$/, '').toLowerCase()} ${l.quantity} ${l.symbol}`).join(', ')
  const px = o.orderType === 'Market' ? 'at market' : [o.price !== undefined && `limit ${o.price}`, o.stopTrigger !== undefined && `stop ${o.stopTrigger}`].filter(Boolean).join(' ')
  return `${legs} ${px}`.trim()
}

/** macOS shows: "Tasty Desk" is trying to <prompt>. */
export function orderPrompt(method: string, params: unknown, orders: Order[], intents: ReadonlyMap<string, OrderIntent>): string {
  const p = (params ?? {}) as { intentId?: string; accountNumber?: string; orderId?: string; complexOrderId?: string }
  switch (method) {
    case 'orders.submit': {
      // Show exactly what the server will send: the frozen, reviewed request.
      const it = p.intentId ? intents.get(p.intentId) : undefined
      if (!it) return `send a reviewed order on ${p.accountNumber ?? 'your account'}`
      const what = it.operation === 'replace' ? 'change an order' : it.operation === 'bracket' ? 'send a bracket order' : 'send an order'
      // The server's summary already names the account and environment.
      return `${what}: ${it.summary.join(', ')}`
    }
    case 'orders.cancel': {
      if (p.complexOrderId) return `cancel a bracket order on ${p.accountNumber ?? 'your account'}`
      const known = p.orderId ? orders.find((o) => o.id === p.orderId) : undefined
      return known ? `cancel an order on ${p.accountNumber}: ${describeOrder(known as unknown as OrderRequest)}` : `cancel an order on ${p.accountNumber ?? 'your account'}`
    }
    default:
      return 'send an order action'
  }
}

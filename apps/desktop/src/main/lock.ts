import { app, powerMonitor, systemPreferences } from 'electron'
import type { LockSettings, LockState } from '@shared/desktop'
import type { Order, OrderIntent, OrderRequest } from '@shared/types'

export const DEFAULT_LOCK: LockSettings = { enabled: true, idleMinutes: 5, orderAuth: 'every' }

type AuthResult = { ok: true } | { ok: false; error: string; unavailable?: boolean }
export type Authenticator = (reason: string) => Promise<AuthResult>

/**
 * Permission for ONE order action (an intent, a cancel, an enumerated
 * Cancel All batch, an approval). It dies when the app locks: retries after
 * a reconnect check it before going out again (finding H4).
 */
export interface OrderGrant {
  readonly scope: string
  valid(): boolean
  /** throws when the grant is no longer valid (locked since) */
  assertValid(): void
}

const LOCKED = 'Tasty Desk is locked. Unlock it first.'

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
  /** bumps on every lock: grants from before are dead */
  private epoch = 0
  /** order prompts run one after another, never shared between actions */
  private chain: Promise<unknown> = Promise.resolve()
  private pendingOrderPrompts = 0
  /** seconds the Mac has been idle (tests replace it) */
  private idleSeconds: () => number = () => powerMonitor.getSystemIdleTime()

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

  /** Tests: where idle time comes from (the real one is the whole Mac's). */
  setIdleSource(f: () => number) {
    this.idleSeconds = f
  }

  get isLocked() {
    return this.locked
  }

  state(): LockState {
    return {
      locked: this.locked,
      settings: { ...this.settings },
      touchId: process.platform === 'darwin' && safeCanPromptTouchID(),
      authenticating: !!this.prompt || this.pendingOrderPrompts > 0,
      reason: this.reason,
      error: this.error
    }
  }

  private emit() {
    this.onChange(this.state())
  }

  private checkIdle() {
    if (!this.settings.enabled || this.locked || this.settings.idleMinutes <= 0) return
    if (this.idleSeconds() >= this.settings.idleMinutes * 60) this.lockNow('idle')
  }

  lockNow(reason = 'manual') {
    if (this.locked) return
    this.locked = true
    this.epoch++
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
   * Before an order is sent, changed or cancelled: a grant for exactly this
   * action (`scope`: an intent id, a cancel target, an enumerated batch).
   * - prompts are serialized: concurrent actions each get their own prompt
   *   (or, with "once per unlock", none), never someone else's answer;
   * - the lock is checked before AND after the prompt; locking kills grants;
   * - when user presence cannot be established (no Touch ID and no password)
   *   it fails closed, except against the simulator (`env` 'mock').
   * Throws when the user declines or the app is locked.
   */
  authorize(scope: string, what: string, env: string | undefined): Promise<OrderGrant> {
    const run = async (): Promise<OrderGrant> => {
      if (this.locked) throw new Error(LOCKED)
      const epoch = this.epoch
      const recent = this.settings.orderAuth === 'unlock' && this.lastAuthAt && Date.now() - this.lastAuthAt < Math.max(1, this.settings.idleMinutes) * 60_000
      if (!recent) {
        this.pendingOrderPrompts++
        this.emit()
        let r: AuthResult
        try {
          r = await this.authenticate(what)
        } finally {
          this.pendingOrderPrompts--
          this.emit()
        }
        if (this.locked || this.epoch !== epoch) throw new Error(LOCKED)
        if (!r.ok) {
          if (!(r.unavailable && env === 'mock'))
            throw new Error(
              r.unavailable
                ? `Not sent: user presence could not be established (${r.error}). Set a login password (and Touch ID) on this Mac to trade.`
                : r.error === 'Cancelled'
                  ? 'Not sent: Touch ID was cancelled.'
                  : `Not sent: ${r.error}`
            )
        }
        this.lastAuthAt = Date.now()
      }
      if (this.locked || this.epoch !== epoch) throw new Error(LOCKED)
      const valid = () => !this.locked && this.epoch === epoch
      return {
        scope,
        valid,
        assertValid: () => {
          if (!valid()) throw new Error(`${LOCKED} (locked while "${what}" was in progress; it was not retried)`)
        }
      }
    }
    const p = this.chain.then(run, run)
    this.chain = p.catch(() => undefined)
    return p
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

import { app, powerMonitor, systemPreferences } from 'electron'
import { plainWords } from '@tasty-desk/core/orderWords'
import type { LockSettings, LockState } from '@shared/desktop'
import type { OrderIntent } from '@shared/types'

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

/** When a button that sends was pressed, for `authorize`: a lock since then ends that send, however far it got. */
export type Press = { epoch: number | undefined }

const LOCKED = 'Tasty Desk is locked. Unlock it first.'
const VOIDED = 'Tasty Desk was locked, its lock settings changed, or an update was started, after this was requested. Try again.'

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
 * password. Order actions ask again (every time, or once per unlock), and so
 * does weakening the protection. Only a check that succeeded counts.
 * Enforced here in main: a renderer cannot skip it.
 */
export class AppLock {
  private locked = false
  private reason: string | undefined
  private error: string | undefined
  private prompt: Promise<AuthResult> | null = null
  /** when a check last SUCCEEDED since the last lock (never set by a fallback); 0 = none */
  private lastAuthAt = 0
  private idleTimer: NodeJS.Timeout | null = null
  /** bumps on every lock, policy change and `revoke`: requests and grants from before are dead */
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
    // Turning off automatic locking leaves the desk visible, but a system
    // lock still ends any authorization (including a manual unlock in progress).
    const sys = (why: string) => () => this.settings.enabled || this.locked ? this.lockNow(why) : this.invalidate()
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

  private invalidate() {
    this.epoch++
    this.prompt = null
    this.lastAuthAt = 0
  }

  /** Ends what was asked for and has not gone out yet, without locking. */
  revoke() {
    this.epoch++
  }

  lockNow(reason = 'manual') {
    this.invalidate()
    this.locked = true
    this.reason = reason
    this.error = undefined
    this.emit()
  }

  /** Show the Touch ID / password prompt; unlock on success. */
  async unlock(): Promise<LockState> {
    if (!this.locked) return this.state()
    const epoch = this.epoch
    const r = await this.ask('unlock Tasty Desk')
    if (this.epoch !== epoch) return this.state()
    if (r.ok || r.unavailable) {
      this.locked = false
      this.reason = undefined
      this.error = r.ok ? undefined : `${r.error}: app lock cannot protect this Mac`
      // Without a working check the desk is shown, but nobody proved presence.
      if (r.ok) this.lastAuthAt = Date.now()
    } else this.error = r.error
    this.emit()
    return this.state()
  }

  /** Taken when a button is pressed whose send needs something else first. One made while locked never sends. */
  press(): Press {
    return { epoch: this.locked ? undefined : this.epoch }
  }

  /**
   * Before an order is sent, changed or cancelled: a grant for exactly this
   * action (`scope`: an intent id, a cancel target, an enumerated batch).
   * - prompts are serialized: concurrent actions each get their own prompt
   *   (or, with "once per unlock", none), never someone else's answer;
   * - refused at once while locked; a lock (or policy change) at any time after
   *   the request, queued or prompting, voids it and any grant it got;
   * - when user presence cannot be established (no Touch ID and no password)
   *   it fails closed, except against the simulator (`env` 'mock'), and that
   *   exception covers this one action only.
   * `pressed`: when the action was asked for, if that is not now.
   * Throws when the user declines or the app is locked.
   */
  authorize(scope: string, what: string, env: string | undefined, pressed = this.press()): Promise<OrderGrant> {
    return this.request(scope, what, pressed, async () => {
      const recent = this.settings.orderAuth === 'unlock' && this.lastAuthAt && Date.now() - this.lastAuthAt < reuseMs(this.settings)
      if (recent) return () => {}
      const r = await this.promptFor(what)
      if (!r.ok && !(r.unavailable && env === 'mock'))
        throw new Error(
          r.unavailable
            ? `Not sent: user presence could not be established (${r.error}). Set a login password (and Touch ID) on this Mac to trade.`
            : r.error === 'Cancelled'
              ? 'Not sent: Touch ID was cancelled.'
              : `Not sent: ${r.error}`
        )
      return () => {
        if (r.ok) this.lastAuthAt = Date.now()
      }
    })
  }

  /**
   * Before a protection is weakened (this lock, the server's read-only mode,
   * agent approval): always a prompt of its own that must succeed, whatever
   * the order policy or environment. It never counts as an order's check.
   */
  confirm(what: string): Promise<OrderGrant> {
    return this.request(`confirm:${what}`, what, this.press(), async () => {
      const r = await this.promptFor(what)
      if (!r.ok) throw new Error(`Not changed: ${r.error === 'Cancelled' ? 'authentication was cancelled.' : r.error}`)
      return () => {}
    })
  }

  /** Protection settings do not change while locked. */
  assertUnlocked() {
    if (this.locked) throw new Error(LOCKED)
  }

  /**
   * Queue `check` behind earlier prompts and turn its success into a grant.
   * Lock and epoch are those of when the action was requested, not of when its
   * turn comes. `check` returns what to record once the grant holds.
   */
  private async request(scope: string, what: string, { epoch }: Press, check: () => Promise<() => void>): Promise<OrderGrant> {
    this.assertUnlocked()
    const valid = () => !this.locked && this.epoch === epoch
    const alive = () => {
      if (!valid()) throw new Error(this.locked ? LOCKED : VOIDED)
    }
    const run = async (): Promise<OrderGrant> => {
      alive()
      const record = await check()
      alive()
      record()
      return {
        scope,
        valid,
        assertValid: () => {
          if (!valid()) throw new Error(`${this.locked ? LOCKED : VOIDED} ("${what}" was in progress; it was not retried)`)
        }
      }
    }
    const p = this.chain.then(run, run)
    this.chain = p.catch(() => undefined)
    return p
  }

  private async promptFor(what: string): Promise<AuthResult> {
    this.pendingOrderPrompts++
    this.emit()
    try {
      return await this.authenticate(what)
    } finally {
      this.pendingOrderPrompts--
      this.emit()
    }
  }

  /**
   * Change the lock policy: never while locked, and weakening it takes a fresh
   * check. A change voids everything the old policy had allowed.
   */
  async update(patch: Partial<LockSettings>): Promise<LockState> {
    this.assertUnlocked()
    const next: LockSettings = { ...this.settings }
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled
    if (Number.isFinite(patch.idleMinutes)) next.idleMinutes = Math.max(0, Math.min(240, Math.round(patch.idleMinutes!)))
    if (patch.orderAuth === 'every' || patch.orderAuth === 'unlock') next.orderAuth = patch.orderAuth
    const cur = this.settings
    if (next.enabled === cur.enabled && next.idleMinutes === cur.idleMinutes && next.orderAuth === cur.orderAuth) return this.state()
    const weaker = weakened(cur, next)
    // A grant that still holds also means `cur` is still the policy.
    if (weaker) (await this.confirm(weaker)).assertValid()
    // Saved first: a policy that would be gone at the next launch is refused, not shown as set.
    this.save(next)
    this.settings = next
    this.invalidate()
    this.emit()
    return this.state()
  }

  /** One prompt at a time; concurrent callers share it. */
  private ask(reason: string): Promise<AuthResult> {
    if (this.prompt) return this.prompt
    const prompt = this.authenticate(reason).finally(() => {
      if (this.prompt !== prompt) return
      this.prompt = null
      this.emit()
    })
    this.prompt = prompt
    this.emit()
    return prompt
  }
}

/** "Once per unlock": how long one successful check covers orders. */
const reuseMs = (s: LockSettings) => Math.max(1, s.idleMinutes) * 60_000

/** What a policy change gives up, for the Touch ID prompt; undefined when nothing gets weaker. */
function weakened(cur: LockSettings, next: LockSettings): string | undefined {
  const idle = (s: LockSettings) => (s.idleMinutes > 0 ? s.idleMinutes : Infinity)
  const lost = [
    cur.enabled && !next.enabled && 'turn off the app lock',
    cur.orderAuth === 'every' && next.orderAuth === 'unlock' && 'stop asking for every order',
    cur.enabled && next.enabled && idle(next) > idle(cur) && 'wait longer before locking',
    cur.orderAuth === 'unlock' && next.orderAuth === 'unlock' && reuseMs(next) > reuseMs(cur) && 'let one unlock cover orders for longer'
  ].filter(Boolean)
  return lost.length ? lost.join(' and ') : undefined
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

/** macOS shows: "Tasty Desk" is trying to <prompt>. */
export function orderPrompt(method: string, params: unknown, intents: ReadonlyMap<string, OrderIntent>): string {
  const p = (params ?? {}) as { intentId?: string; accountNumber?: string }
  switch (method) {
    case 'orders.submit': {
      // Show exactly what the server will send: the frozen, reviewed request.
      const it = p.intentId ? intents.get(p.intentId) : undefined
      if (!it) return `send a reviewed order on ${p.accountNumber ?? 'your account'}`
      const what = it.operation === 'replace' ? 'change an order' : it.operation === 'cancel' ? 'cancel an order' : it.operation === 'bracket' ? 'send a bracket order' : 'send an order'
      // The server's summary already names the account and environment.
      return `${what}: ${plainWords(it.summary.join(', '))}`
    }
    default:
      return 'send an order action'
  }
}

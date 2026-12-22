// App lock: Face ID / Touch ID on open and after N idle minutes. Never a
// password. If the phone has no biometrics enrolled, the lock cannot be
// enforced and Settings says so (the trade key still needs biometrics).
//
// While locked:
// - nothing but the lock screen can be seen, tapped or read by VoiceOver
//   (native/DeskKeys/LockWindow.swift: a window above every sheet, dialog and
//   keyboard). What was open beneath stays open: the staged order and the
//   sheet are there after unlocking.
// - nothing that acts runs, wherever it was asked from: `assertUnlocked` stands
//   in front of every order, approval, pairing and settings change
//   (lib/deskClient.ts, lib/conn.ts, changeSettings).
import { getSystemScheme, onUserSchemeChange, One } from 'one'
import { authenticate, biometry, type UnlockResult } from './device'
import { LockWindow } from './lockWindow'
import { readJson, writeJson } from './persist'
import { settings, type Settings } from './state'
import { createStore } from './store'

export interface LockState {
  locked: boolean
  prompting: boolean
  message?: string
}

export const lock = createStore<LockState>({ locked: false, prompting: false })

export class LockedError extends Error {
  constructor() {
    super('Tasty Desk is locked. Nothing was sent or changed.')
  }
}

/** Stands in front of everything that acts. */
export function assertUnlocked() {
  if (lock.get().locked) throw new LockedError()
}

export function changeSettings(patch: Partial<Settings>) {
  assertUnlocked()
  settings.set((s) => ({ ...s, ...patch }))
}

// ------------------------------------------------------------------ when it locks

/** This phone has unlocked the app with Face ID / Touch ID before. */
const PROVEN = 'td.lock.proven'

/**
 * Whether the lock holds although no face or finger matched. Too many failed
 * attempts, or Face ID turned off for this app in iPhone Settings, are no way
 * around it; with nothing enrolled (iOS asks for the passcode to get there)
 * nothing could ever open it again.
 */
const holds = (r: UnlockResult | 'ready') => r !== 'none' && (r !== 'off' || !!readJson(PROVEN))

/** There is a desk to lock, and a way to open it again. */
const canLock = () => !!readJson('td.pairing') && holds(biometry().state)

let lastActivity = Date.now()
/** Ask for Face ID / Touch ID as soon as the app is active: it was away, or locked while it was not. */
let askOnActive = false

const idleLimitMs = () => {
  const m = settings.get().lockAfterMinutes
  return m > 0 ? m * 60_000 : Infinity
}
const idle = () => Date.now() - lastActivity >= idleLimitMs()

/** Cold start, before the first frame. */
export function initLock() {
  lock.set({ locked: settings.get().lockOnOpen && canLock(), prompting: false })
  void drawLock()
}

export function noteActivity() {
  lastActivity = Date.now()
}

/** Lock, and ask for Face ID / Touch ID. */
export function lockNow() {
  if (!canLock()) return
  if (!lock.get().locked) lock.set({ locked: true, prompting: false })
  ask()
}

function ask() {
  if (One.AppState.current() === 'active') void unlock()
  else askOnActive = true
}

export async function unlock(): Promise<void> {
  const s = lock.get()
  if (!s.locked || s.prompting) return
  lock.set({ locked: true, prompting: true })
  const r = await authenticate('Unlock Tasty Desk')
  if (r === 'ok') writeJson(PROVEN, true)
  if (r === 'ok' || !holds(r)) {
    lastActivity = Date.now()
    lock.set({ locked: false, prompting: false })
    return
  }
  const message =
    r === 'failed'
      ? 'Not recognized. Try again.'
      : r === 'lockedOut'
        ? 'Too many attempts. Lock this iPhone, unlock it with its passcode, then try again.'
        : r === 'off'
          ? `${biometry().name} is off for Tasty Desk. Turn it on in iPhone Settings, then try again.`
          : undefined
  lock.set({ locked: true, prompting: false, message })
}

/** Lock after idle time in the foreground or in the background. */
export function watchLock(): () => void {
  if (lock.get().locked) ask()
  const timer = setInterval(() => {
    if (!lock.get().locked && One.AppState.current() === 'active' && idle()) lockNow()
  }, 15_000)
  const off = One.AppState.subscribe((state) => {
    if (state === 'background') askOnActive = true
    if (state !== 'active') return
    const back = askOnActive
    askOnActive = false
    if (!lock.get().locked && idle()) lockNow()
    else if (back && lock.get().locked) void unlock()
    else if (back) noteActivity()
    void drawLock()
      .then(() => LockWindow?.cameBack())
      .catch((e) => console.error('lock screen', e))
  })
  // the cover for the app switcher is drawn before the app leaves
  const offScheme = onUserSchemeChange(() => void drawLock())
  return () => {
    clearInterval(timer)
    off()
    offScheme()
  }
}

// ------------------------------------------------------------------ the lock screen

/** One update at a time, in order: each says all there is to know. */
let drawn: Promise<unknown> = Promise.resolve()

/** Bring the lock screen up to date (it reads the lock, the settings, the pairing and Face ID itself). */
export function drawLock(): Promise<unknown> {
  const w = LockWindow
  if (!w) return drawn
  drawn = drawn
    .then(() => {
      const { locked, prompting, message } = lock.get()
      const { lockOnOpen, lockAfterMinutes, appearance } = settings.get()
      const { name } = biometry()
      const dark = appearance === 'dark' || (appearance === 'system' && getSystemScheme() !== 'light')
      // The app switcher shows no more than the lock would.
      const coverAway = (lockOnOpen || lockAfterMinutes > 0) && canLock()
      return w.update(locked, coverAway, prompting ? `${name}…` : `Unlock with ${name}`, message ?? '', prompting, dark)
    })
    .catch((e) => console.error('lock screen', e))
  return drawn
}

if (LockWindow) {
  LockWindow.onUnlock(() => void unlock())
  // touches in a sheet never reach the page beneath it
  LockWindow.onUse(noteActivity)
  lock.subscribe(() => void drawLock())
  settings.subscribe(() => void drawLock())
}

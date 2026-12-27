// A position right after a fill: the server reads it again, and says so
// (`Position.stale`). One place decides when that takes too long, so the chart's
// tag, the portfolio's row and the ticket all say the same.
import { call, getClient } from './conn'
import { account, applyAccount } from './data'
import { createStore, useStore } from './store'

/** Then this phone asks the server for what it has now, in case its word was missed. Reads only. */
export const ASK_MS = 5_000
/** Then the wait is said in words. */
export const LONG_MS = 15_000

export type Settling = 'updating' | 'late' | undefined
export const SETTLING_WORDS = { updating: 'Updating', late: 'Position not confirmed yet' } as const

const late = createStore<ReadonlySet<string>>(new Set())
const waits = new Map<string, ReturnType<typeof setTimeout>[]>()

async function ask(accountNumber: string) {
  const c = getClient()
  try {
    const s = await call('account.snapshot', { accountNumber })
    if (c === getClient()) applyAccount(s)
  } catch (e) {
    console.warn('account.snapshot', e)
  }
}

function look() {
  const a = account.get()
  const stale = new Map((a?.positions ?? []).filter((p) => p.stale).map((p) => [`${p.accountNumber} ${p.symbol}`, p.accountNumber]))
  for (const [key, timers] of waits)
    if (!stale.has(key)) {
      timers.forEach(clearTimeout)
      waits.delete(key)
      if (late.get().has(key)) late.set((s) => new Set([...s].filter((k) => k !== key)))
    }
  for (const [key, accountNumber] of stale)
    if (!waits.has(key))
      waits.set(key, [setTimeout(() => void ask(accountNumber), ASK_MS), setTimeout(() => late.set((s) => new Set(s).add(key)), LONG_MS)])
}
account.subscribe(look)

/** Undefined once what is held is known. */
export const settlingOf = (symbol: string, positions = account.get()?.positions, l = late.get()): Settling => {
  const p = positions?.find((x) => x.symbol === symbol && x.stale)
  return p && (l.has(`${p.accountNumber} ${symbol}`) ? 'late' : 'updating')
}
export const useSettling = (symbol: string): Settling =>
  settlingOf(
    symbol,
    useStore(account, (a) => a?.positions),
    useStore(late)
  )

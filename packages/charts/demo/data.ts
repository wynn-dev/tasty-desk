/**
 * Synthetic market for the demo: a seeded random walk on 1-minute bars with a US-session
 * volatility/volume profile (busy open/close, quiet overnight), plus a correlated
 * second symbol for the compare overlay, and a daily history for D/W intervals.
 */
import type { Bar } from '../src/index.ts'

export function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function gauss(r: () => number): number {
  return Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r())
}

/** Minutes after midnight in New York (approximate: fixed −5h, fine for a demo). */
function nyMinute(t: number): number {
  return ((((t - 5 * 3600) % 86400) + 86400) % 86400) / 60
}

function activity(t: number): number {
  const m = nyMinute(t)
  if (m < 570 || m >= 960) return 0.25 // extended hours
  const x = (m - 570) / 390 // 0..1 through RTH
  return 0.7 + 1.6 * (Math.exp(-x * 9) + Math.exp(-(1 - x) * 12))
}

export interface Market {
  base: Bar[]
  compare: Bar[]
  daily: Bar[]
  last: number
  lastCompare: number
  r: () => number
}

export function makeMarket(minutes: number, endTime: number, seed = 42): Market {
  const r = rng(seed)
  // walk back over weekdays (New York) so the history has real weekend gaps
  const times: number[] = []
  for (let t = Math.floor(endTime / 60) * 60; times.length < minutes; t -= 60) {
    const wd = new Date((t - 5 * 3600) * 1000).getUTCDay()
    if (wd !== 0 && wd !== 6) times.push(t)
  }
  times.reverse()
  const start = times[0]!
  const base: Bar[] = []
  const compare: Bar[] = []
  let p = 592.4
  let q = 512.8
  let drift = 0
  for (let k = 0; k < minutes; k++) {
    const t = times[k]!
    const act = activity(t)
    if (k % 180 === 0) drift = (r() - 0.5) * 0.012
    const o = p
    let hi = o, lo = o
    for (let s = 0; s < 6; s++) {
      p = Math.max(1, p + drift + gauss(r) * 0.055 * act)
      hi = Math.max(hi, p)
      lo = Math.min(lo, p)
    }
    const qo = q
    const qMove = (p - o) * 0.95 + gauss(r) * 0.04 * act
    q = Math.max(1, q + qMove)
    const vol = Math.round((800 + r() * 900) * act * act * (1 + Math.abs(p - o) * 4)) * 10
    base.push({ time: t, open: o, high: hi + r() * 0.03 * act, low: lo - r() * 0.03 * act, close: p, volume: vol })
    compare.push({ time: t, open: qo, high: Math.max(qo, q) + r() * 0.04, low: Math.min(qo, q) - r() * 0.04, close: q, volume: Math.round(vol * 0.7) })
  }
  // daily history ending at the first base bar's day
  const daily: Bar[] = []
  let d = 410
  const day0 = Math.floor(start / 86400) * 86400 - 700 * 86400
  for (let k = 0; k < 700; k++) {
    const t = day0 + k * 86400
    const wd = new Date(t * 1000).getUTCDay()
    if (wd === 0 || wd === 6) continue
    const o = d
    const c = Math.max(1, o * (1 + 0.0004 + gauss(r) * 0.011))
    daily.push({ time: t, open: o, high: Math.max(o, c) * (1 + r() * 0.007), low: Math.min(o, c) * (1 - r() * 0.007), close: c, volume: Math.round(5e7 + r() * 6e7) })
    d = c
  }
  // scale daily to meet the intraday price
  const f = base[0]!.open / daily[daily.length - 1]!.close
  for (const b of daily) {
    b.open *= f
    b.high *= f
    b.low *= f
    b.close *= f
  }
  return { base, compare, daily, last: p, lastCompare: q, r }
}

/** Aggregate 1-minute bars into `sec`-second bars. */
export function aggregate(bars: Bar[], sec: number): Bar[] {
  if (sec <= 60) return bars.map((b) => ({ ...b }))
  const out: Bar[] = []
  for (const b of bars) {
    const t = Math.floor(b.time / sec) * sec
    const last = out[out.length - 1]
    if (last && last.time === t) {
      last.high = Math.max(last.high, b.high)
      last.low = Math.min(last.low, b.low)
      last.close = b.close
      last.volume = (last.volume ?? 0) + (b.volume ?? 0)
    } else out.push({ ...b, time: t })
  }
  return out
}

/** Next tick: returns updated 1m bar for wall-clock time `t` (seconds). */
export function tick(m: Market, t: number): { base: Bar; compare: Bar } {
  const r = m.r
  const minute = Math.floor(t / 60) * 60
  const act = activity(t)
  const step = gauss(r) * 0.03 * act
  m.last = Math.max(1, m.last + step)
  m.lastCompare = Math.max(1, m.lastCompare + step * 0.9 + gauss(r) * 0.01)
  const upd = (arr: Bar[], price: number, vol: number): Bar => {
    let b = arr[arr.length - 1]!
    if (b.time < minute) {
      b = { time: minute, open: b.close, high: b.close, low: b.close, close: b.close, volume: 0 }
      arr.push(b)
    }
    b.close = price
    b.high = Math.max(b.high, price)
    b.low = Math.min(b.low, price)
    b.volume = (b.volume ?? 0) + vol
    return b
  }
  const v = Math.round((20 + r() * 80) * act) * 10
  return { base: { ...upd(m.base, m.last, v) }, compare: { ...upd(m.compare, m.lastCompare, Math.round(v * 0.7)) } }
}

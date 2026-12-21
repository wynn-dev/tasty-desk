/**
 * Rolling-window limiter keyed by client IP or device id. Every attempt
 * counts, including refused ones. Memory is bounded: idle keys are swept.
 */
export class KeyedRateLimiter {
  private hits = new Map<string, number[]>()
  private lastSweep = 0

  constructor(
    private max: () => number,
    private windowMs = 60_000,
    private maxKeys = 10_000
  ) {}

  take(key: string, now = Date.now()): boolean {
    this.sweep(now)
    const cutoff = now - this.windowMs
    let h = this.hits.get(key)
    if (!h) {
      if (this.hits.size >= this.maxKeys) return false
      this.hits.set(key, (h = []))
    }
    while (h.length && h[0] <= cutoff) h.shift()
    if (h.length >= this.max()) return false
    h.push(now)
    return true
  }

  private sweep(now: number) {
    if (now - this.lastSweep < this.windowMs) return
    this.lastSweep = now
    const cutoff = now - this.windowMs
    for (const [k, h] of this.hits) if (!h.length || h[h.length - 1] <= cutoff) this.hits.delete(k)
  }
}

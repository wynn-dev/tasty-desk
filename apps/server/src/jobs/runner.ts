import { candleKey } from '@tasty-desk/core/quoteCodec'
import type { Candle, JobUpdate } from '@tasty-desk/core/types'
import type { Store } from '../db'
import type { ServerSession } from '../session'

// Heavy compute ("jobs") runs in Bun workers so quant work never stalls the
// streams. A job kind prepares its input on the main thread (data access:
// cached candles, quotes) and the worker does the math, streaming progress.
// Add a kind: a `prepare` here plus a compute function in worker.ts.

export interface JobContext {
  session: ServerSession
  store: Store
}

export interface JobKind {
  kind: string
  description: string
  prepare(ctx: JobContext, params: Record<string, unknown>, progress: (p: number, msg: string) => void): Promise<unknown>
}

const DAY = 86400

/** Daily candles for a streamer symbol: cache first, then DXLink history. */
export async function dailyCandles(ctx: JobContext, streamerSymbol: string, days: number): Promise<Candle[]> {
  const key = candleKey(streamerSymbol, '1d', false)
  const from = Math.floor(Date.now() / 1000) - days * DAY
  // Through the store, never a cache handle of our own: a damaged cache is replaced while the bars are fetched.
  const cached = ctx.store.keptCandles(ctx.session.env, key, from)
  const fresh = cached.length > days * 0.6 && Date.now() / 1000 - cached[cached.length - 1].time < 4 * DAY
  if (fresh) return cached
  const bars = await ctx.session.hub.fetchCandles(streamerSymbol, '1d', from * 1000, false, 15_000)
  if (bars.length) ctx.store.keepCandles(ctx.session.env, key, bars, from)
  return bars.filter((b) => b.time >= from)
}

export const JOB_KINDS: JobKind[] = [
  {
    kind: 'volatility',
    description: 'Historical volatility (10/20/30/60-day), HV rank and IV rank for a symbol from daily candles.',
    async prepare(ctx, params, progress) {
      const symbol = String(params.symbol ?? '').trim()
      if (!symbol) throw new Error('symbol is required')
      const days = Math.min(1100, Math.max(60, Number(params.days ?? 365) || 365))
      const inst = await ctx.session.need().resolve(symbol)
      progress(0.05, 'loading daily candles')
      const bars = await dailyCandles(ctx, inst.streamerSymbol, days)
      if (bars.length < 12) throw new Error(`Not enough daily history for ${inst.symbol} (${bars.length} bars)`)
      return { symbol: inst.symbol, bars }
    }
  }
]

interface Running {
  update: JobUpdate
  owner: unknown
  worker: Worker | null
  timer: ReturnType<typeof setTimeout>
  emit?: (p: Partial<JobUpdate>) => void
}

/**
 * From source the worker sits next to this file. In a `bun build --compile`
 * binary everything is bundled into the entrypoint at the root of the
 * embedded filesystem, and the worker (a second entrypoint) keeps its path
 * relative to src/: jobs/worker.ts.
 */
export function workerUrl(): string {
  const compiled = import.meta.url.includes('$bunfs') || import.meta.url.includes('~BUN')
  return new URL(compiled ? './jobs/worker.ts' : './worker.ts', import.meta.url).href
}

export function createWorker(): Worker {
  return new Worker(workerUrl())
}

export class JobRunner {
  private running = new Map<string, Running>()

  constructor(
    private ctx: () => JobContext,
    private opts: { maxConcurrent?: number; maxPerOwner?: number; timeoutMs?: number; workerFactory?: () => Worker } = {}
  ) {}

  kinds() {
    return JOB_KINDS.map((k) => ({ kind: k.kind, description: k.description }))
  }

  start(kind: string, params: Record<string, unknown>, owner: unknown, emit: (u: JobUpdate) => void): string {
    const def = JOB_KINDS.find((k) => k.kind === kind)
    if (!def) throw new Error(`Unknown job kind "${kind}". Known: ${JOB_KINDS.map((k) => k.kind).join(', ')}`)
    if (this.running.size >= (this.opts.maxConcurrent ?? 4)) throw new Error('The server is busy with other jobs; try again shortly')
    const mine = [...this.running.values()].filter((r) => r.owner === owner).length
    if (mine >= (this.opts.maxPerOwner ?? 2)) throw new Error('Too many jobs running for this device')
    const jobId = `job_${crypto.randomUUID().slice(0, 8)}`
    const r: Running = {
      update: { jobId, kind, state: 'running', progress: 0 },
      owner,
      worker: null,
      timer: setTimeout(() => this.finish(jobId, { state: 'error', error: 'Job timed out' }), this.opts.timeoutMs ?? 120_000)
    }
    this.running.set(jobId, r)
    const send = (p: Partial<JobUpdate>) => {
      if (!this.running.has(jobId) && (p.state ?? 'running') === 'running') return
      r.update = { ...r.update, ...p }
      emit(r.update)
    }
    r.emit = send
    send({})
    void (async () => {
      try {
        const input = await def.prepare(this.ctx(), params, (progress, message) => send({ progress: progress * 0.5, message }))
        if (!this.running.has(jobId)) return
        const w = (this.opts.workerFactory ?? createWorker)()
        r.worker = w
        w.onmessage = (ev: MessageEvent<{ type: string; progress?: number; message?: string; result?: unknown; error?: string }>) => {
          const m = ev.data
          if (m.type === 'progress') send({ progress: 0.5 + (m.progress ?? 0) * 0.5, message: m.message })
          else if (m.type === 'result') this.finish(jobId, { state: 'done', progress: 1, result: m.result, message: undefined })
          else if (m.type === 'error') this.finish(jobId, { state: 'error', error: m.error })
        }
        w.onerror = (e) => this.finish(jobId, { state: 'error', error: e.message || 'worker failed' })
        w.postMessage({ kind, input })
      } catch (e) {
        this.finish(jobId, { state: 'error', error: (e as Error).message })
      }
    })()
    return jobId
  }

  cancel(jobId: string, owner: unknown) {
    const r = this.running.get(jobId)
    if (!r || r.owner !== owner) throw new Error('No such job')
    this.finish(jobId, { state: 'cancelled' })
  }

  cancelOwner(owner: unknown) {
    for (const [id, r] of this.running) if (r.owner === owner) this.finish(id, { state: 'cancelled' }, false)
  }

  get size() {
    return this.running.size
  }

  private finish(jobId: string, p: Partial<JobUpdate>, notify = true) {
    const r = this.running.get(jobId)
    if (!r) return
    this.running.delete(jobId)
    clearTimeout(r.timer)
    r.worker?.terminate()
    if (notify) r.emit?.(p)
  }
}

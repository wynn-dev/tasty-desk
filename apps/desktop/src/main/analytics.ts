import type { WebContents } from 'electron'
import { EVT } from '@shared/ipc'
import type { MarketMetrics, VolSurface } from '@shared/types'
import type { TastyDeskClient } from '@tasty-desk/protocol'
import { onDocumentEnd } from './document'

interface WindowInterest {
  wc: WebContents
  dispose: () => void
  metrics: Map<string, number>
  surfaces: Map<string, number>
}

/**
 * Options analytics between the server and the windows: market metrics and
 * volatility surfaces. Interest is reference-counted per window; the union
 * goes to the server client (which replays it after a reconnect). Events go
 * only to windows that asked, and the latest value is kept so a second
 * window (or a remount) gets it at once. When the server goes away the
 * surfaces are sent again as stale, until it sends a new one.
 */
export class DesktopAnalytics {
  private client: TastyDeskClient | null = null
  private offs: (() => void)[] = []
  private windows = new Map<number, WindowInterest>()
  private metrics = new Map<string, MarketMetrics>()
  private surfaces = new Map<string, VolSurface>()

  constructor(private syncVisibility?: (webContentsId: number) => void) {}

  detach() {
    for (const off of this.offs) off()
    this.offs = []
    this.client = null
  }

  reset() {
    for (const id of this.windows.keys()) this.dropWindow(id)
    this.metrics.clear()
    this.surfaces.clear()
  }

  attach(c: TastyDeskClient) {
    this.detach()
    this.client = c
    this.offs = [
      c.on('metrics', (m) => {
        if (!this.othersWant('metrics', m.symbol)) return
        this.metrics.set(m.symbol, m)
        for (const w of this.windows.values()) if (w.metrics.has(m.symbol)) w.wc.send(EVT.metrics, m)
      }),
      c.on('surface', (s) => this.pushSurface(s)),
      c.on('state', ({ state }) => {
        if (state === 'ready') return
        for (const s of [...this.surfaces.values()]) if (s.state === 'live') this.pushSurface({ ...s, state: 'stale' })
      })
    ]
    // a new client: hand it every window's interest
    const m = new Set<string>()
    const s = new Set<string>()
    for (const w of this.windows.values()) {
      for (const k of w.metrics.keys()) m.add(k)
      for (const k of w.surfaces.keys()) s.add(k)
    }
    if (m.size) c.subscribeMetrics([...m])
    for (const k of s) c.subscribeSurface(k)
  }

  private pushSurface(s: VolSurface) {
    if (!this.othersWant('surfaces', s.symbol)) return
    this.surfaces.set(s.symbol, s)
    for (const w of this.windows.values()) if (w.surfaces.has(s.symbol)) this.sendSurface(w.wc, s)
  }

  private sendSurface(wc: WebContents, s: VolSurface) {
    // macOS can omit the hide event. Deliver native visibility before the data that could draw.
    this.syncVisibility?.(wc.id)
    wc.send(EVT.surface, s)
  }

  private win(wc: WebContents): WindowInterest {
    let w = this.windows.get(wc.id)
    if (!w) {
      w = { wc, dispose: onDocumentEnd(wc, (id) => this.dropWindow(id)), metrics: new Map(), surfaces: new Map() }
      this.windows.set(wc.id, w)
    }
    return w
  }

  subscribeMetrics(wc: WebContents, symbols: string[]) {
    const w = this.win(wc)
    const fresh: string[] = []
    for (const raw of symbols) {
      const s = String(raw).toUpperCase()
      const c = w.metrics.get(s) ?? 0
      w.metrics.set(s, c + 1)
      if (c > 0) continue
      if (this.metrics.has(s)) wc.send(EVT.metrics, this.metrics.get(s))
      if (!this.othersWant('metrics', s, wc.id)) fresh.push(s)
    }
    if (fresh.length) this.client?.subscribeMetrics(fresh)
  }

  unsubscribeMetrics(wc: WebContents, symbols: string[]) {
    const w = this.windows.get(wc.id)
    if (!w) return
    const gone: string[] = []
    for (const raw of symbols) {
      const s = String(raw).toUpperCase()
      const c = w.metrics.get(s) ?? 0
      if (c > 1) w.metrics.set(s, c - 1)
      else if (c === 1) {
        w.metrics.delete(s)
        if (!this.othersWant('metrics', s, wc.id)) {
          this.metrics.delete(s)
          gone.push(s)
        }
      }
    }
    if (gone.length) this.client?.unsubscribeMetrics(gone)
  }

  subscribeSurface(wc: WebContents, raw: string) {
    const s = String(raw).toUpperCase()
    const w = this.win(wc)
    const c = w.surfaces.get(s) ?? 0
    w.surfaces.set(s, c + 1)
    if (c > 0) return
    const cached = this.surfaces.get(s)
    if (cached) this.sendSurface(wc, cached)
    if (!this.othersWant('surfaces', s, wc.id)) this.client?.subscribeSurface(s)
  }

  unsubscribeSurface(wc: WebContents, raw: string) {
    const s = String(raw).toUpperCase()
    const w = this.windows.get(wc.id)
    if (!w) return
    const c = w.surfaces.get(s) ?? 0
    if (c > 1) return void w.surfaces.set(s, c - 1)
    if (c === 0) return
    w.surfaces.delete(s)
    if (!this.othersWant('surfaces', s, wc.id)) {
      this.client?.unsubscribeSurface(s)
      this.surfaces.delete(s)
    }
  }

  private othersWant(kind: 'metrics' | 'surfaces', sym: string, except?: number) {
    for (const [id, w] of this.windows) if (id !== except && w[kind].has(sym)) return true
    return false
  }

  private dropWindow(id: number) {
    const w = this.windows.get(id)
    if (!w) return
    w.dispose()
    this.windows.delete(id)
    const gone = [...w.metrics.keys()].filter((s) => !this.othersWant('metrics', s))
    for (const s of gone) this.metrics.delete(s)
    if (gone.length) this.client?.unsubscribeMetrics(gone)
    for (const s of w.surfaces.keys()) {
      if (this.othersWant('surfaces', s)) continue
      this.surfaces.delete(s)
      this.client?.unsubscribeSurface(s)
    }
  }
}

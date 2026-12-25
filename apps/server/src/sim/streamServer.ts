import type { Server, ServerWebSocket } from 'bun'
import { EVENT_FIELDS } from '@tasty-desk/core'
import type { MockMarket, Underlying } from './market'

interface Client {
  ws: ServerWebSocket<SockData>
  fields: Record<string, string[]>
  quotes: Set<string> // streamer symbols subscribed for Quote
  types: Map<string, Set<string>> // eventType -> symbols
  candles: Map<string, { base: string; periodSec: number; eventSymbol: string }>
}

interface SockData {
  kind: 'dx' | 'acct'
  client?: Client
  sequence: number
}

const OPEN = 1
const PERIODS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800, mo: 2_592_000 }

export function parseCandleSymbol(s: string) {
  const m = /^(.*)\{=(\d*)(mo|[smhdw])(?:,[^}]*)?\}$/.exec(s)
  if (!m) return undefined
  // dxFeed omits a period of one in events. Adds and removes still use the requested symbol.
  const eventSymbol = s.replace(/\{=1(?=[a-z])/, '{=')
  return { base: m[1], periodSec: (Number(m[2] || 1) || 1) * PERIODS[m[3]], eventSymbol }
}

/**
 * Local stand-in for both tastytrade streamers: DXLink on /dxlink and the
 * account streamer on /account. Speaks the real wire protocols so the
 * production stream code in @tasty-desk/core is what gets exercised.
 * Listens on 127.0.0.1 only.
 */
export class MockStreamServer {
  private server: Server<SockData> | null = null
  private clients = new Set<Client>()
  private accountSockets = new Set<ServerWebSocket<SockData>>()
  private timer: ReturnType<typeof setInterval> | null = null
  port = 0
  /** updates per second per subscribed symbol */
  rate = Number(process.env.TASTY_MOCK_RATE || 3)
  onTick?: () => void

  constructor(private market: MockMarket) {}

  /** false: quotes carry bidTime and askTime 0, as a feed that supplies no exchange times does */
  quoteTimes = true
  private quoteTime = () => (this.quoteTimes ? Date.now() : 0)

  async start() {
    this.server = Bun.serve<SockData>({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (req, server) => {
        const path = new URL(req.url).pathname
        const kind = path.startsWith('/account') ? 'acct' : 'dx'
        if (server.upgrade(req, { data: { kind, sequence: 0 } })) return undefined
        return new Response('websocket only', { status: 400 })
      },
      websocket: {
        perMessageDeflate: false,
        open: (ws) => {
          if (ws.data.kind === 'acct') this.accountSockets.add(ws)
          else {
            const c: Client = { ws, fields: EVENT_FIELDS, quotes: new Set(), types: new Map(), candles: new Map() }
            ws.data.client = c
            this.clients.add(c)
          }
        },
        message: (ws, raw) => {
          let m: any
          try {
            m = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw))
          } catch {
            return
          }
          if (ws.data.kind === 'acct') this.handleAccount(ws, m)
          else if (ws.data.client) this.handleDx(ws.data.client, m)
        },
        close: (ws) => {
          this.accountSockets.delete(ws)
          if (ws.data.client) this.clients.delete(ws.data.client)
        }
      }
    })
    this.port = this.server.port ?? 0
    const TICK_MS = 100
    this.timer = setInterval(() => this.tick(TICK_MS / 1000), TICK_MS)
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.server?.stop(true)
    this.server = null
    this.clients.clear()
    this.accountSockets.clear()
  }

  /** Drop every streamer connection (tests use it to exercise reconnects). */
  dropConnections() {
    for (const c of this.clients) c.ws.close(1012, 'restart')
    for (const s of this.accountSockets) s.close(1012, 'restart')
  }

  /** Send one Quote event to every client subscribed to its symbol, in order with the ticks (tests). */
  pushQuote(quote: { eventSymbol: string } & Record<string, unknown>) {
    for (const c of this.clients) {
      if (!c.quotes.has(quote.eventSymbol)) continue
      const row = c.fields.Quote.map((name) => (name === 'eventType' ? 'Quote' : quote[name] ?? 'NaN'))
      this.send(c, { type: 'FEED_DATA', channel: 1, data: ['Quote', row] })
    }
  }

  /** Send one Trade event to every client subscribed to it (tests). */
  pushTrade(trade: { eventSymbol: string; price: number | 'NaN'; time?: number }) {
    for (const c of this.clients) {
      if (!c.types.get('Trade')?.has(trade.eventSymbol)) continue
      const row = c.fields.Trade.map((name) => (name === 'eventType' ? 'Trade' : (trade as Record<string, unknown>)[name] ?? 'NaN'))
      this.send(c, { type: 'FEED_DATA', channel: 1, data: ['Trade', row] })
    }
  }

  pushAccount(msg: unknown) {
    const s = JSON.stringify(msg)
    for (const ws of this.accountSockets) if (ws.readyState === OPEN) ws.send(s)
  }

  // ------------------------------------------------------------- account

  private handleAccount(ws: ServerWebSocket<SockData>, m: any) {
    if (!String(m['auth-token'] ?? '').startsWith('Bearer ')) {
      ws.send(JSON.stringify({ status: 'error', action: m.action, message: 'Unknown domain' }))
      return
    }
    const ack = { status: 'ok', action: m.action, 'web-socket-session-id': 'mock' }
    const id = m['request-id']
    // tastytrade-api-js#71 captured connect without value and with a string request id.
    if (m.action === 'connect') {
      ws.send(JSON.stringify({ ...ack, 'request-id': id == null ? undefined : String(id), 'ws-sequence': ++ws.data.sequence }))
    } else {
      ws.send(JSON.stringify({ ...ack, 'request-id': id, value: m.value }))
    }
  }

  // ------------------------------------------------------------- dxlink

  private send(c: Client, m: unknown) {
    if (c.ws.readyState === OPEN) c.ws.send(JSON.stringify(m))
  }

  private handleDx(c: Client, m: any) {
    switch (m.type) {
      case 'SETUP':
        this.send(c, { type: 'SETUP', channel: 0, keepaliveTimeout: 60, acceptKeepaliveTimeout: 60, version: 'mock' })
        this.send(c, { type: 'AUTH_STATE', channel: 0, state: 'UNAUTHORIZED' })
        return
      case 'AUTH':
        this.send(c, { type: 'AUTH_STATE', channel: 0, state: m.token ? 'AUTHORIZED' : 'UNAUTHORIZED' })
        return
      case 'CHANNEL_REQUEST':
        this.send(c, { type: 'CHANNEL_OPENED', channel: m.channel, service: 'FEED', parameters: m.parameters })
        return
      case 'FEED_SETUP':
        if (m.acceptEventFields) c.fields = { ...EVENT_FIELDS, ...m.acceptEventFields }
        this.send(c, { type: 'FEED_CONFIG', channel: m.channel, dataFormat: 'COMPACT', aggregationPeriod: 0.1, eventFields: c.fields })
        return
      case 'FEED_SUBSCRIPTION':
        if (m.reset) {
          c.quotes.clear()
          c.types.clear()
          c.candles.clear()
        }
        for (const s of m.remove ?? []) {
          c.types.get(s.type)?.delete(s.symbol)
          if (s.type === 'Quote') c.quotes.delete(s.symbol)
          if (s.type === 'Candle') c.candles.delete(s.symbol)
        }
        this.subscribe(c, m.channel, m.add ?? [])
        return
      case 'KEEPALIVE':
        this.send(c, { type: 'KEEPALIVE', channel: 0 })
        return
    }
  }

  private subscribe(c: Client, channel: number, add: { type: string; symbol: string; fromTime?: number }[]) {
    const initial: Record<string, unknown[]> = {}
    const push = (type: string, values: Record<string, unknown>) => {
      const f = c.fields[type]
      if (!f) return
      const row = initial[type] ?? (initial[type] = [])
      for (const name of f) row.push(name === 'eventType' ? type : values[name] ?? 'NaN')
    }
    for (const s of add) {
      let set = c.types.get(s.type)
      if (!set) c.types.set(s.type, (set = new Set()))
      set.add(s.symbol)
      if (s.type === 'Quote') c.quotes.add(s.symbol)
      if (s.type === 'Candle') {
        const cs = parseCandleSymbol(s.symbol)
        const u = cs && this.market.underlyingByStreamer(cs.base)
        if (!cs || !u) continue
        c.candles.set(s.symbol, cs)
        const bars = this.market.candles(u, cs.periodSec, s.fromTime ?? Date.now() - 86400_000)
        // DXLink sends history newest-first; mimic it, chunked, SNAPSHOT_END on the last.
        const rows: unknown[] = []
        for (let i = bars.length - 1; i >= 0; i--) {
          const b = bars[i]
          const flags = i === bars.length - 1 ? 0x04 : i === 0 ? 0x08 : 0
          for (const name of c.fields.Candle) {
            rows.push(
              name === 'eventType' ? 'Candle' : name === 'eventSymbol' ? cs.eventSymbol : name === 'eventFlags' ? flags : (b as any)[name] ?? 'NaN'
            )
          }
        }
        const stride = c.fields.Candle.length
        const chunk = stride * 500
        for (let i = 0; i < rows.length; i += chunk) this.send(c, { type: 'FEED_DATA', channel, data: ['Candle', rows.slice(i, i + chunk)] })
        continue
      }
      const ev = this.eventsFor(s.symbol)
      if (!ev) continue
      if (s.type === 'Quote') push('Quote', ev.quote)
      if (s.type === 'Trade') push('Trade', ev.trade)
      if (s.type === 'Summary') push('Summary', ev.summary)
      if (s.type === 'Greeks' && ev.greeks) push('Greeks', ev.greeks)
    }
    const data: unknown[] = []
    for (const [type, rows] of Object.entries(initial)) data.push(type, rows)
    if (data.length) this.send(c, { type: 'FEED_DATA', channel, data })
  }

  private eventsFor(sym: string) {
    const opt = sym.startsWith('.') ? this.market.parseOptionStreamer(sym) : undefined
    if (opt) {
      const q = this.market.optionQuote(opt)
      if (!q) return undefined
      const activity = this.market.optionActivity(opt)
      return {
        quote: { eventSymbol: sym, bidTime: this.quoteTime(), askTime: this.quoteTime(), bidPrice: q.bid, askPrice: q.ask, bidSize: 10 + Math.floor(Math.random() * 90), askSize: 10 + Math.floor(Math.random() * 90) },
        trade: { eventSymbol: sym, price: q.theo, change: 0, size: 1, dayVolume: activity.volume, time: Date.now() },
        summary: { eventSymbol: sym, dayOpenPrice: q.theo, dayHighPrice: q.theo * 1.05, dayLowPrice: q.theo * 0.95, prevDayClosePrice: q.theo, dayClosePrice: 'NaN', openInterest: activity.openInterest },
        greeks: { eventSymbol: sym, volatility: q.iv, delta: q.delta, gamma: q.gamma, theta: q.theta, rho: q.rho, vega: q.vega, price: q.theo },
        u: q.u
      }
    }
    const u = this.market.underlyingByStreamer(sym)
    if (!u) return undefined
    const { bid, ask } = this.market.equityQuote(u)
    return {
      quote: { eventSymbol: sym, bidTime: this.quoteTime(), askTime: this.quoteTime(), bidPrice: bid, askPrice: ask, bidSize: 1 + Math.floor(Math.random() * 20), askSize: 1 + Math.floor(Math.random() * 20) },
      trade: { eventSymbol: sym, price: u.price, change: u.price - u.prevClose, size: 1 + Math.floor(Math.random() * 300), dayVolume: u.volume, time: Date.now() },
      summary: { eventSymbol: sym, dayOpenPrice: u.open, dayHighPrice: u.high, dayLowPrice: u.low, prevDayClosePrice: u.prevClose, dayClosePrice: 'NaN', openInterest: 'NaN' },
      greeks: undefined,
      u
    }
  }

  private tick(dt: number) {
    this.market.step(dt)
    this.onTick?.()
    const p = Math.min(1, this.rate * dt)
    for (const c of this.clients) {
      if (c.ws.readyState !== OPEN) continue
      const rows: Record<string, unknown[]> = {}
      const push = (type: string, values: Record<string, unknown>) => {
        const f = c.fields[type]
        if (!f || !c.types.get(type)?.has(values.eventSymbol as string)) return
        const row = rows[type] ?? (rows[type] = [])
        for (const name of f) row.push(name === 'eventType' ? type : values[name] ?? 'NaN')
      }
      const moved = new Map<string, Underlying>()
      for (const sym of c.quotes) {
        if (Math.random() > p) continue
        const ev = this.eventsFor(sym)
        if (!ev) continue
        push('Quote', ev.quote)
        if (Math.random() < 0.4) {
          push('Trade', ev.trade)
          const ts = c.types.get('TimeAndSale')
          if (ts?.has(sym)) {
            const f = c.fields.TimeAndSale
            const row = rows.TimeAndSale ?? (rows.TimeAndSale = [])
            const side = ev.trade.price >= ev.quote.askPrice ? 'BUY' : ev.trade.price <= ev.quote.bidPrice ? 'SELL' : 'UNDEFINED'
            const vals: Record<string, unknown> = {
              eventSymbol: sym, eventFlags: 0, time: Date.now(), price: ev.trade.price, size: ev.trade.size,
              bidPrice: ev.quote.bidPrice, askPrice: ev.quote.askPrice, aggressorSide: side, exchangeCode: 'Q'
            }
            for (const name of f) row.push(name === 'eventType' ? 'TimeAndSale' : vals[name] ?? 'NaN')
          }
        }
        if (ev.greeks && Math.random() < 0.5) push('Greeks', ev.greeks)
        if (!sym.startsWith('.')) moved.set(sym, ev.u)
      }
      for (const [csym, cs] of c.candles) {
        const u = moved.get(cs.base) ?? (Math.random() < p ? this.market.underlyingByStreamer(cs.base) : undefined)
        if (!u) continue
        const now = Math.floor(Date.now() / 1000)
        const t = (now - (now % cs.periodSec)) * 1000
        const f = c.fields.Candle
        const row = rows.Candle ?? (rows.Candle = [])
        const vals: Record<string, unknown> = { eventSymbol: cs.eventSymbol, eventFlags: 0, time: t, open: u.price, high: u.price, low: u.price, close: u.price, volume: 100 }
        // Let the hub merge OHLC: send a bar that only reflects the latest price;
        // the mock keeps the running bar so the chart looks right.
        const key = `${csym}@${t}`
        const bar = this.bars.get(key) ?? { open: u.price, high: u.price, low: u.price, volume: 0 }
        bar.high = Math.max(bar.high, u.price)
        bar.low = Math.min(bar.low, u.price)
        bar.volume += 50 + Math.floor(Math.random() * 500)
        this.bars.set(key, bar)
        Object.assign(vals, bar, { close: u.price })
        for (const name of f) row.push(name === 'eventType' ? 'Candle' : vals[name] ?? 'NaN')
      }
      const data: unknown[] = []
      for (const [type, r] of Object.entries(rows)) data.push(type, r)
      if (data.length) this.send(c, { type: 'FEED_DATA', channel: 1, data })
    }
    if (this.bars.size > 5000) this.bars.clear()
  }

  private bars = new Map<string, { open: number; high: number; low: number; volume: number }>()
}

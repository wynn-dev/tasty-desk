/**
 * Live read-only probe against a real tastytrade account.
 *
 *   TASTY_LIVE_SECRET_FILE=... TASTY_LIVE_REFRESH_FILE=... [TASTY_LIVE_ENV=sandbox] npm run test:live
 *
 * Safety: the transport is wrapped so only GETs and POSTs to `.../dry-run`
 * reach the server. Nothing here can place, replace or cancel an order.
 * Account numbers are masked in output; credentials are never printed.
 */
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { toApiBracket, toApiOrder, roundToTick } from '../../src/orders'
import { HOSTS, HttpTransport, type Query, type Transport } from '../../src/api/http'
import { TastyApi } from '../../src/api/tasty'
import { AccountStore } from '../../src/account'
import { SymbolResolver } from '../../src/symbolResolver'
import { DxLinkClient, type DxSub } from '../../src/stream/dxlink'
import { AccountStreamer } from '../../src/stream/accountStreamer'
import type { Instrument, OptionChain, Position } from '../../src/types'

const env = (process.env.TASTY_LIVE_ENV === 'sandbox' ? 'sandbox' : 'production') as 'production' | 'sandbox'
const read = (v?: string) => (v ? readFileSync(v, 'utf8').trim() : '')
const clientSecret = read(process.env.TASTY_LIVE_SECRET_FILE)
const refreshToken = read(process.env.TASTY_LIVE_REFRESH_FILE)
const haveCreds = !!clientSecret && !!refreshToken

const mask = (a?: string) => (a ? `…${a.slice(-3)}` : '?')
const log = (...a: unknown[]) => console.log('[live]', ...a)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Refuses anything that could change account state. */
class GuardedTransport implements Transport {
  readonly calls: string[] = []
  constructor(private inner: Transport) {}
  request<T>(method: string, path: string, opts?: { query?: Query; body?: unknown }): Promise<T> {
    const safe = method === 'GET' || (method === 'POST' && path.endsWith('/dry-run'))
    if (!safe) return Promise.reject(new Error(`BLOCKED by live probe: ${method} ${path}`))
    this.calls.push(`${method} ${path.replace(/\/accounts\/[^/]+/, '/accounts/:a')}`)
    return this.inner.request<T>(method, path, opts)
  }
  accessToken() {
    return this.inner.accessToken()
  }
  close() {
    this.inner.close()
  }
}

describe.skipIf(!haveCreds)(`live ${env} (read-only)`, () => {
  let authError: Error | null = null
  const http = new HttpTransport(env, { clientSecret, refreshToken }, (e) => (authError = e))
  const t = new GuardedTransport(http)
  const api = new TastyApi(t)
  const resolver = new SymbolResolver(api)
  let acct = ''
  let positions: Position[] = []
  const instruments = new Map<string, Instrument>()
  let spyChain: OptionChain | undefined
  let esChain: OptionChain | undefined
  const optionSyms: { label: string; symbol: string; streamer: string; type: 'Equity Option' | 'Future Option' }[] = []

  afterAll(() => {
    log('REST calls made:', [...new Set(t.calls)].sort().join('\n  '))
    http.close()
  })

  it('guard blocks order placement', async () => {
    await expect(api.submit('X', {})).rejects.toThrow(/BLOCKED/)
    await expect(api.cancel('X', '1')).rejects.toThrow(/BLOCKED/)
    await expect(api.replace('X', '1', {})).rejects.toThrow(/BLOCKED/)
  })

  it('refreshes an OAuth access token', async () => {
    const tok = await http.accessToken()
    expect(authError).toBeNull()
    expect(tok.length).toBeGreaterThan(20)
    log('access token ok (len', tok.length, ')')
  })

  it('loads accounts, balances, positions, orders through AccountStore', async () => {
    const accounts = await api.accounts()
    expect(accounts.length).toBeGreaterThan(0)
    log('accounts:', accounts.map((a) => `${mask(a.accountNumber)} ${a.accountType ?? ''} ${a.marginOrCash ?? ''}`).join(', '))

    let snap: any
    acct = accounts[0].accountNumber
    log('authority levels:', accounts.map((a) => `${mask(a.accountNumber)} ${a.authorityLevel ?? '?'} canTrade=${a.canTrade}`).join(', '))
    const store = new AccountStore(acct, api, resolver, () => accounts, (s) => (snap = s))
    await store.resync()
    await sleep(120)
    store.dispose()
    expect(snap?.balances).toBeTruthy()
    const b = snap.balances
    for (const k of ['netLiq', 'cash', 'equityBp', 'derivativeBp', 'maintenanceReq'] as const)
      expect(Number.isFinite(b[k]), `balances.${k}`).toBe(true)
    log('balances: netLiq>0', b.netLiq > 0, 'fields finite ok')

    positions = snap.positions
    log(`positions: ${positions.length}`)
    const byType: Record<string, number> = {}
    for (const p of positions) {
      byType[p.instrumentType] = (byType[p.instrumentType] ?? 0) + 1
      expect(p.quantity, p.symbol).not.toBe(0)
      expect(Number.isFinite(p.averageOpenPrice), `${p.symbol} avg`).toBe(true)
      expect(p.multiplier, `${p.symbol} multiplier`).toBeGreaterThan(0)
      log(`  ${p.instrumentType.padEnd(14)} ${p.symbol.padEnd(28)} qty ${String(p.quantity).padStart(5)} streamer=${p.streamerSymbol}`)
    }
    log('position types:', JSON.stringify(byType))

    log(`live orders: ${snap.orders.length}`)
    for (const o of snap.orders) log(`  ${o.status} ${o.orderType} ${o.underlying} legs=${o.legs.length} complex=${o.complexOrderId ?? '-'}`)

    // History mapping across every account (orders over 30 days).
    const since = new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10)
    for (const a of accounts) {
      const scan = await api.ordersSince(a.accountNumber, since)
      const hist = scan.orders
      const bad = hist.filter((o) => !o.id || !o.status || !o.legs.length)
      log(`orders since ${since} for ${mask(a.accountNumber)}: ${hist.length} (complete ${scan.complete}, malformed ${bad.length})`)
      expect(scan.complete).toBe(true)
      expect(bad.length).toBe(0)
    }
  })

  it('resolves symbols of every kind', async () => {
    const inputs = ['SPY', 'AAPL', 'QQQ', '/ES', '/MES', '/NQ', '/CL', '/GC', '/ZB', 'BTC/USD']
    for (const s of inputs) {
      try {
        const i = await resolver.resolve(s)
        instruments.set(s, i)
        log(`resolve ${s.padEnd(8)} → ${i.symbol.padEnd(10)} streamer=${i.streamerSymbol} mult=${i.multiplier} tick=${i.tickSize ?? '-'}`)
      } catch (e) {
        log(`resolve ${s} FAILED: ${(e as Error).message}`)
      }
    }
    expect(instruments.get('SPY')?.streamerSymbol).toBe('SPY')
    expect(instruments.get('/ES')?.streamerSymbol).toMatch(/^\/ES[FGHJKMNQUVXZ]\d{2}:XCME$/)
  })

  it('loads equity and futures option chains', async () => {
    spyChain = await api.equityChain('SPY')
    expect(spyChain.expirations.length).toBeGreaterThan(5)
    const e = spyChain.expirations.find((x) => x.dte >= 7) ?? spyChain.expirations[0]
    const mid = e.strikes[Math.floor(e.strikes.length / 2)]
    log(`SPY chain: ${spyChain.expirations.length} expirations; sample ${e.date} (${e.root}) strike ${mid.strike} call=${mid.call} → ${mid.callStreamer}`)
    optionSyms.push({ label: 'SPY call', symbol: mid.call, streamer: mid.callStreamer, type: 'Equity Option' })
    optionSyms.push({ label: 'SPY put', symbol: mid.put, streamer: mid.putStreamer, type: 'Equity Option' })

    // Our OCC→streamer conversion must match what the server says.
    const { occToStreamer } = await import('../../src/symbols')
    let mismatches = 0
    for (const x of spyChain.expirations.slice(0, 6))
      for (const s of x.strikes) {
        if (occToStreamer(s.call) !== s.callStreamer) mismatches++
        if (occToStreamer(s.put) !== s.putStreamer) mismatches++
      }
    log('OCC→streamer mismatches in first 6 SPY expirations:', mismatches)
    expect(mismatches).toBe(0)

    esChain = await api.futuresChain('/ES')
    expect(esChain.expirations.length).toBeGreaterThan(3)
    const fe = esChain.expirations.find((x) => x.dte >= 5) ?? esChain.expirations[0]
    const fm = fe.strikes[Math.floor(fe.strikes.length / 2)]
    log(`/ES chain: ${esChain.expirations.length} expirations; sample ${fe.date} root=${fe.root} und=${fe.underlying} strike ${fm.strike} call=${fm.call} → ${fm.callStreamer}`)
    optionSyms.push({ label: '/ES call', symbol: fm.call, streamer: fm.callStreamer, type: 'Future Option' })

    // Future option symbol must resolve through the instruments endpoint too.
    const fo = await resolver.resolve(fm.call)
    log(`resolve future option ${fm.call} → streamer ${fo.streamerSymbol} mult ${fo.multiplier} ticks ${JSON.stringify(fo.tickSizes)}`)
    expect(fo.streamerSymbol).toBe(fm.callStreamer)
    expect(fo.multiplier).toBe(50)
    expect(fe.multiplier).toBe(50)
    expect(fo.tickSizes?.length).toBeGreaterThan(1)
    expect(fe.tickSizes?.length).toBeGreaterThan(1)
    expect(spyChain.tickSizes?.length).toBeGreaterThan(0)

    // Every futures-option product: chain multiplier must equal the future's point value.
    for (const prod of ['/CL', '/GC', '/ZB', '/NQ', '/MES']) {
      const fut = instruments.get(prod)
      const ch = await api.futuresChain(prod)
      const ex = ch.expirations.find((x) => x.underlying === fut?.symbol) ?? ch.expirations[0]
      const st = ex?.strikes[Math.floor((ex?.strikes.length ?? 0) / 2)]
      const r = st ? await resolver.resolve(st.call) : undefined
      log(`${prod} options: chain mult ${ex?.multiplier} resolved mult ${r?.multiplier} future mult ${fut?.multiplier} (${ex?.underlying})`)
      if (ex?.underlying === fut?.symbol) expect(ex?.multiplier).toBe(fut?.multiplier)
      expect(r?.multiplier).toBe(ex?.multiplier)
    }

    // Position options get a tick table too.
    for (const p of positions.filter((x) => x.instrumentType === 'Equity Option')) {
      const i = await resolver.resolveTyped(p.symbol, p.instrumentType)
      log(`position ${p.symbol} ticks ${JSON.stringify(i.tickSizes)}`)
      expect(i.tickSizes?.length).toBeGreaterThan(0)
    }
  })

  it('streams live market data over DXLink', async () => {
    const seen = new Map<string, Set<string>>()
    const quotes = new Map<string, { bid: number; ask: number }>()
    let candles = 0
    let candleSnapEnd = false
    let tns = 0
    const states: string[] = []
    let level = ''
    const dx = new DxLinkClient(
      async () => {
        const q = await api.quoteToken()
        level = q.level
        return q
      },
      (type, row, o, col) => {
        const sym = String(row[o + col.eventSymbol])
        if (!seen.has(sym)) seen.set(sym, new Set())
        seen.get(sym)!.add(type)
        if (type === 'Quote') quotes.set(sym, { bid: Number(row[o + col.bidPrice]), ask: Number(row[o + col.askPrice]) })
        if (type === 'Candle') {
          candles++
          if (Number(row[o + col.eventFlags]) & 0x08) candleSnapEnd = true
        }
        if (type === 'TimeAndSale') tns++
      },
      (s, info) => states.push(info?.error ? `${s}:${info.error}` : s)
    )
    const streamers = new Set<string>()
    for (const i of instruments.values()) streamers.add(i.streamerSymbol)
    for (const o of optionSyms) streamers.add(o.streamer)
    for (const p of positions) if (p.streamerSymbol) streamers.add(p.streamerSymbol)
    const subs: DxSub[] = []
    for (const s of streamers) for (const type of ['Quote', 'Trade', 'Summary']) subs.push({ type, symbol: s })
    for (const o of optionSyms) subs.push({ type: 'Greeks', symbol: o.streamer })
    subs.push({ type: 'Candle', symbol: 'SPY{=5m}', fromTime: Date.now() - 3 * 86400_000 })
    const es = instruments.get('/ES')?.streamerSymbol
    if (es) subs.push({ type: 'Candle', symbol: `${es}{=1m}`, fromTime: Date.now() - 6 * 3600_000 })
    subs.push({ type: 'TimeAndSale', symbol: 'SPY' })

    dx.start()
    dx.add(subs)
    const t0 = Date.now()
    while (Date.now() - t0 < 20_000) {
      await sleep(250)
      const allQuoted = [...streamers].every((s) => quotes.has(s))
      if (allQuoted && candleSnapEnd && Date.now() - t0 > 8000) break
    }
    dx.stop()

    log(`DXLink states: ${states.join(' → ')}  level=${level}  msgs=${dx.msgCount}`)
    log(`candles=${candles} snapshotEnd=${candleSnapEnd} timeAndSales=${tns}`)
    const missing: string[] = []
    for (const s of [...streamers].sort()) {
      const q = quotes.get(s)
      const types = [...(seen.get(s) ?? [])].sort().join(',')
      if (!q) missing.push(s)
      log(`  ${s.padEnd(30)} ${q ? `bid ${q.bid} ask ${q.ask}` : 'NO QUOTE'}  [${types}]`)
    }
    for (const o of optionSyms) log(`  ${o.label} greeks: ${seen.get(o.streamer)?.has('Greeks') ? 'yes' : 'NO'}`)
    expect(states).toContain('connected')
    expect(candleSnapEnd).toBe(true)
    expect(missing, `no quote for ${missing.join(', ')}`).toEqual([])
  }, 40_000)

  it('connects the account streamer', async () => {
    const accounts = (await api.accounts()).map((a) => a.accountNumber)
    const states: string[] = []
    const msgs: string[] = []
    const s = new AccountStreamer(
      HOSTS[env].streamer,
      () => http.accessToken(),
      (m) => msgs.push(m.type),
      (st, err) => states.push(err ? `${st}:${err}` : st),
      () => {}
    )
    s.start(accounts)
    const t0 = Date.now()
    while (!states.includes('connected') && !states.some((x) => x.startsWith('error')) && Date.now() - t0 < 15_000) await sleep(100)
    await sleep(3000)
    s.stop()
    log(`account streamer: ${states.join(' → ')}; messages: ${msgs.length ? msgs.join(',') : 'none (normal when idle)'}`)
    expect(states).toContain('connected')
  }, 30_000)

  it('dry-runs orders (nothing is placed)', async () => {
    const spy = instruments.get('SPY')!
    const results: string[] = []
    const run = async (label: string, p: Promise<any>) => {
      try {
        const r = await p
        const d = r?.data ?? {}
        const bpe = d['buying-power-effect'] ?? {}
        const errs = (d.errors ?? []).map((e: any) => e.message)
        const warns = (d.warnings ?? []).map((w: any) => w.message)
        results.push(`${label}: OK  bpΔ=${bpe['change-in-buying-power'] ?? '?'} ${bpe['change-in-buying-power-effect'] ?? ''} fees=${d['fee-calculation']?.['total-fees'] ?? '?'}${errs.length ? ` errors=${errs.join('; ')}` : ''}${warns.length ? ` warnings=${warns.join('; ')}` : ''}`)
        return true
      } catch (e: any) {
        const detail = e.errors?.length ? e.errors.map((x: any) => `${x.code}: ${x.message}`).join('; ') : e.message
        results.push(`${label}: REJECTED ${e.status ?? ''} ${detail}`)
        return false
      }
    }
    // Reference prices from the chain sample are enough; dry-runs don't need real marks.
    const spyPx = 100 // deliberately far below market: never marketable
    const ok: boolean[] = []
    ok.push(await run('SPY buy 1 limit', api.dryRun(acct, toApiOrder({
      orderType: 'Limit', timeInForce: 'Day', price: spyPx, priceEffect: 'Debit',
      legs: [{ instrumentType: 'Equity', symbol: spy.symbol, quantity: 1, action: 'Buy to Open' }]
    }))))
    ok.push(await run('SPY buy 1 GTC stop-limit', api.dryRun(acct, toApiOrder({
      orderType: 'Stop Limit', timeInForce: 'GTC', price: 2000, stopTrigger: 1999, priceEffect: 'Debit',
      legs: [{ instrumentType: 'Equity', symbol: spy.symbol, quantity: 1, action: 'Buy to Open' }]
    }))))
    const call = optionSyms.find((o) => o.label === 'SPY call')!
    ok.push(await run('SPY call buy 1 @0.01', api.dryRun(acct, toApiOrder({
      orderType: 'Limit', timeInForce: 'Day', price: 0.01, priceEffect: 'Debit',
      legs: [{ instrumentType: 'Equity Option', symbol: call.symbol, quantity: 1, action: 'Buy to Open' }]
    }))))
    // Vertical: buy the sampled call, sell the next strike up.
    const e = spyChain!.expirations.find((x) => x.strikes.some((s) => s.call === call.symbol))!
    const i = e.strikes.findIndex((s) => s.call === call.symbol)
    if (e.strikes[i + 1])
      ok.push(await run('SPY call vertical @0.01 debit', api.dryRun(acct, toApiOrder({
        orderType: 'Limit', timeInForce: 'Day', price: 0.01, priceEffect: 'Debit',
        legs: [
          { instrumentType: 'Equity Option', symbol: call.symbol, quantity: 1, action: 'Buy to Open' },
          { instrumentType: 'Equity Option', symbol: e.strikes[i + 1].call, quantity: 1, action: 'Sell to Open' }
        ]
      }))))
    const mes = instruments.get('/MES')
    if (mes)
      ok.push(await run(`${mes.symbol} buy 1 limit`, api.dryRun(acct, toApiOrder({
        orderType: 'Limit', timeInForce: 'Day', price: roundToTick(1000, mes.tickSize ?? 0.25), priceEffect: 'Debit',
        legs: [{ instrumentType: 'Future', symbol: mes.symbol, quantity: 1, action: 'Buy' }]
      }))))
    const fo = optionSyms.find((o) => o.type === 'Future Option')
    if (fo)
      ok.push(await run('/ES option buy 1 @0.25', api.dryRun(acct, toApiOrder({
        orderType: 'Limit', timeInForce: 'Day', price: 0.25, priceEffect: 'Debit',
        legs: [{ instrumentType: 'Future Option', symbol: fo.symbol, quantity: 1, action: 'Buy to Open' }]
      }))))
    for (const tif of ['Ext Overnight', 'GTC Ext Overnight', 'GTC Ext'])
      await run(`SPY buy 1 TIF "${tif}"`, api.dryRun(acct, toApiOrder({
        orderType: 'Limit', timeInForce: tif as any, price: spyPx, priceEffect: 'Debit',
        legs: [{ instrumentType: 'Equity', symbol: spy.symbol, quantity: 1, action: 'Buy to Open' }]
      })))
    // Does the server enforce tiered option ticks? CHRW options: 0.05 below $3, 0.10 above.
    const chrw = await api.equityChain('CHRW')
    const ce = chrw.expirations.find((x) => x.dte >= 20) ?? chrw.expirations[0]
    const cs = ce.strikes[Math.floor(ce.strikes.length / 2)]
    const mk = (price: number) => toApiOrder({
      orderType: 'Limit', timeInForce: 'Day', price, priceEffect: 'Debit',
      legs: [{ instrumentType: 'Equity Option', symbol: cs.call, quantity: 1, action: 'Buy to Open' }]
    })
    await run('CHRW option @0.07 (off-tick)', api.dryRun(acct, mk(0.07)))
    await run('CHRW option @0.05 (on-tick)', api.dryRun(acct, mk(0.05)))
    ok.push(await run('SPY OTOCO bracket', api.dryRunComplex(acct, toApiBracket({
      entry: { orderType: 'Limit', timeInForce: 'Day', price: spyPx, priceEffect: 'Debit',
        legs: [{ instrumentType: 'Equity', symbol: spy.symbol, quantity: 1, action: 'Buy to Open' }] },
      takeProfit: spyPx + 10, stopLoss: spyPx - 10, exitTif: 'GTC'
    }, 'td-probe'))))
    for (const r of results) log('dry-run', r)
    // A rejection for account permissions/BP is informative, not a probe failure;
    // a malformed-payload rejection (validation_error) is.
    expect(results.filter((r) => /validation_error|invalid_parameter|unprocessable/i.test(r))).toEqual([])
    expect(ok.some(Boolean)).toBe(true)
  }, 60_000)

  it('maps market metrics and chain expiration types (GET only)', async () => {
    const metrics = await api.marketMetrics(['SPY', 'AAPL', 'SPX'])
    for (const m of metrics) {
      log(
        `metrics ${m.symbol}: ivx ${m.ivIndex} rank ${m.ivRank} (${m.ivRankSource ?? '?'}) pct ${m.ivPercentile} iv30 ${m.iv30} hv30 ${m.hv30} ` +
          `liq ${m.liquidityRating} earnings ${m.earnings?.date ?? '-'} exdiv ${m.dividendExDate ?? '-'} expIVs ${m.expirationIvs.length}`
      )
      // normalized to decimals: a percent slipping through would be > 2
      for (const k of ['ivIndex', 'iv30', 'hv30', 'hv60', 'hv90'] as const) if (m[k] !== undefined) expect(m[k]!).toBeLessThan(3)
      for (const k of ['ivRank', 'ivPercentile'] as const) if (m[k] !== undefined) expect(m[k]!).toBeLessThanOrEqual(1)
      expect(m.expirationIvs.every((e) => e.iv > 0 && e.iv < 5 && /^\d{4}-\d{2}-\d{2}$/.test(e.date))).toBe(true)
    }
    expect(metrics.map((m) => m.symbol).sort()).toEqual(['AAPL', 'SPX', 'SPY'])

    const spx = await api.equityChain('SPX')
    const { enrichChain } = await import('../../src/options')
    enrichChain(spx, { metrics: metrics.find((m) => m.symbol === 'SPX') })
    const byRoot = new Map<string, Set<string>>()
    for (const e of spx.expirations) {
      const k = `${e.root} ${e.settlement}`
      if (!byRoot.has(k)) byRoot.set(k, new Set())
      byRoot.get(k)!.add(`${e.type}→${e.kind}`)
    }
    for (const [k, v] of byRoot) log(`SPX ${k}: ${[...v].join(', ')}`)
    const withIv = spx.expirations.filter((e) => e.iv !== undefined).length
    log(`SPX expirations ${spx.expirations.length}, with metrics IV ${withIv}, roots ${spx.roots?.join(',')}`)
    expect(spx.expirations.every((e) => e.kind !== '?')).toBe(true)
    expect(withIv).toBeGreaterThan(0)
    if (spyChain) {
      const kinds = new Set(enrichChain(spyChain).expirations.map((e) => e.kind))
      log(`SPY kinds: ${[...kinds].join(',')}`)
    }
    if (esChain) {
      const types = new Set(esChain.expirations.map((e) => `${e.root}:${e.type}`))
      log(`/ES expiration types: ${[...types].slice(0, 12).join(', ')}`)
    }
  }, 30_000)

  it('loads remote watchlists', async () => {
    const lists = await api.watchlists()
    log(`watchlists: ${lists.length} (${lists.map((l) => `${l.name}:${l.items.length}`).join(', ')})`)
    expect(Array.isArray(lists)).toBe(true)
  })
})

beforeAll(() => {
  if (!haveCreds) console.log('[live] skipped: set TASTY_LIVE_SECRET_FILE and TASTY_LIVE_REFRESH_FILE')
})

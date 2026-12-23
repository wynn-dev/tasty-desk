// Market metrics, volatility surfaces and the selection the chain and the vol
// views share. Subscriptions follow component lifetimes; the client replays
// them after a reconnect.
import { isOption } from '@tasty-desk/core/symbols'
import type { ChainExpiration, Instrument, MarketMetrics, OptionChain, VolSurface } from '@tasty-desk/core/types'
import { useEffect, useState } from 'react'
import { contractIn, sampleStrip, sumActivity, type Activity, type StripSamples } from './chain'
import { clientRef, conn } from './conn'
import { metricsStore, surfaceStore } from './optionsData'
import { getQuote, quoteTick, subscribeSymbol } from './quotes'
import { createStore, useStore } from './store'
import { useQuoteSubs } from './subs'

/** undefined: loading. null: the server does not have it (older server). */
export function useMetrics(symbol: string | undefined): MarketMetrics | undefined | null {
  const c = useStore(clientRef)
  const m = useStore(metricsStore, (s) => (symbol ? s[symbol] : undefined))
  const missing = useStore(conn, (s) => s.state === 'ready' && !s.features.includes('market.metrics'))
  useEffect(() => {
    if (!c || !symbol) return
    c.subscribeMetrics([symbol])
    return () => c.unsubscribeMetrics([symbol])
  }, [c, symbol])
  return m ?? (missing ? null : undefined)
}

/** The live surface while mounted; the last one stays on screen while it reloads. null: older server. */
export function useSurface(symbol: string | undefined): VolSurface | undefined | null {
  const c = useStore(clientRef)
  const s = useStore(surfaceStore, (x) => (symbol ? x[symbol] : undefined))
  const missing = useStore(conn, (x) => x.state === 'ready' && !x.features.includes('analytics.surface'))
  useEffect(() => {
    if (!c || !symbol) return
    c.subscribeSurface(symbol)
    return () => c.unsubscribeSurface(symbol)
  }, [c, symbol])
  return missing ? null : s
}

// ------------------------------------------------------------------ selection

export interface OptionSelection {
  /** `expirationKey`, the same for the chain and the vol views */
  expiry?: string
  /** strike picked in a vol view; unset: at the money */
  strike?: number
  /** the heatmap column that was touched: its cell lies between listed strikes, `strike` is the nearest */
  delta?: number
  /** a tapped position's contract: the chain opens on this strike instead of the money. `n` is new on every tap. */
  open?: { strike: number; n: number }
}

/** Per underlying, so going back to a symbol finds its expiration again. */
export const selection = createStore<Record<string, OptionSelection>>({})

export function select(symbol: string, next: OptionSelection) {
  selection.set((s) => ({ ...s, [symbol]: { ...s[symbol], ...next } }))
}

let followed: Instrument | undefined

/** A tapped position or watched option is followed itself: its underlying's chain opens on that contract, once for each tap. `underlying`: what the chain was asked for; a future's calls itself /ES, not /ESH7. */
export function openFollowed(underlying: string, chain: OptionChain, symbol: Instrument) {
  if (followed === symbol) return
  followed = symbol
  const at = isOption(symbol.instrumentType) ? contractIn(chain, symbol.symbol) : undefined
  if (at) select(underlying, { expiry: at.expiry, strike: undefined, delta: undefined, open: { strike: at.strike, n: Date.now() } })
}

// ------------------------------------------------------------------ prices at a calm pace

/** Price of an underlying: last, else the middle of the quote. */
export function spotOf(streamer: string | undefined): number | undefined {
  const q = getQuote(streamer)
  return q?.last ?? (q?.bid !== undefined && q.ask !== undefined ? (q.bid + q.ask) / 2 : undefined)
}

/**
 * The underlying price for what React lays out: at once when it first arrives,
 * then at most every `ms`. The canvases read the live price themselves.
 */
export function useSpot(streamer: string | undefined, ms = 1000): number | undefined {
  const [state, setState] = useState(() => ({ streamer, spot: spotOf(streamer) }))
  useEffect(() => {
    if (!streamer) return
    let timer: ReturnType<typeof setTimeout> | null = null
    let at = 0
    const publish = () => {
      timer = null
      at = Date.now()
      const spot = spotOf(streamer)
      setState((s) => (s.streamer === streamer && s.spot === spot ? s : { streamer, spot }))
    }
    publish()
    const off = subscribeSymbol(streamer, () => {
      if (timer) return
      timer = setTimeout(publish, spotOf(streamer) === undefined ? 0 : Math.max(0, at + ms - Date.now()))
    })
    return () => {
      off()
      if (timer) clearTimeout(timer)
    }
  }, [streamer, ms])
  // a new symbol never shows the old one's price
  return state.streamer === streamer ? state.spot : spotOf(streamer)
}

/** Prices and IVs for the expiration strip, a second apart at most. Holds the subscriptions they need. */
export function useStripSamples(chain: OptionChain, metrics: MarketMetrics | undefined, streamer: string): StripSamples {
  const [state, setState] = useState(() => sampleStrip(chain, metrics, (e) => spotOf(e.underlyingStreamer ?? streamer), getQuote))
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const read = () => {
      timer = null
      const next = sampleStrip(chain, metrics, (e) => spotOf(e.underlyingStreamer ?? streamer), getQuote)
      setState((was) => (JSON.stringify(was) === JSON.stringify(next) ? was : next))
    }
    read()
    const off = quoteTick.subscribe(() => {
      timer ??= setTimeout(read, 1000)
    })
    return () => {
      off()
      if (timer) clearTimeout(timer)
    }
  }, [chain, metrics, streamer])
  useQuoteSubs(state.symbols)
  return state
}

// ------------------------------------------------------------------ put/call activity

const CHUNK = 120
const SETTLE_MS = 1200
const EVERY_MS = 60_000

/**
 * Volume and open interest over every strike of an expiration, like the
 * desktop: the options are subscribed a chunk at a time, read, and released.
 */
export function useActivity(exp: ChainExpiration | undefined): Activity | undefined {
  const c = useStore(clientRef)
  const online = useStore(conn, (s) => s.state === 'ready')
  const id = exp ? `${exp.strikes[0]?.call}|${exp.strikes.length}` : ''
  const [state, setState] = useState<{ id: string; a: Activity } | null>(null)
  useEffect(() => {
    if (!c || !exp || !online) return
    let timer: ReturnType<typeof setTimeout> | null = null
    let held: string[] = []
    const symbols = exp.strikes.flatMap((s) => [s.callStreamer, s.putStreamer])
    const read = (from: number) => {
      held = symbols.slice(from, from + CHUNK)
      c.subscribeQuotes(held)
      timer = setTimeout(() => {
        c.unsubscribeQuotes(held)
        held = []
        if (from + CHUNK < symbols.length) return read(from + CHUNK)
        setState({ id, a: sumActivity(exp.strikes, getQuote) })
        timer = setTimeout(() => read(0), EVERY_MS)
      }, SETTLE_MS)
    }
    read(0)
    return () => {
      if (timer) clearTimeout(timer)
      if (held.length) c.unsubscribeQuotes(held)
    }
    // the same strikes in a reloaded chain are the same expiration
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [c, id, online])
  return state?.id === id ? state.a : undefined
}

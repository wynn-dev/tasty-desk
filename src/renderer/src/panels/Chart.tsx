import { memo, useEffect, useRef, useState } from 'react'
import {
  CandlestickSeries,
  ColorType,
  createChart,
  HistogramSeries,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type UTCTimestamp
} from 'lightweight-charts'
import { candleKey } from '@shared/ipc'
import type { Candle } from '@shared/types'
import { tasty } from '../api'
import { Empty, LinkPicker, Seg, SymbolInput, Toolbar } from '../components/common'
import { fmtInt, fmtPct, fmtPrice, fmtSigned, signClass } from '../format'
import { setLinked, useAccount, useLinked, useStatus } from '../store/app'
import { useQuote } from '../store/quotes'
import type { BaseParams, PanelProps } from './types'

export interface ChartParams extends BaseParams {
  period?: string
  rth?: boolean
  symbol?: string
  streamer?: string
}

const PERIODS = ['1m', '5m', '15m', '30m', '1h', '1d', '1w'] as const
const LOOKBACK_DAYS: Record<string, number> = { '1m': 3, '5m': 12, '15m': 30, '30m': 45, '1h': 120, '1d': 730, '1w': 3650 }

// lightweight-charts renders in UTC; shift timestamps so the axis reads local time.
const tzShift = (t: number) => (t - new Date(t * 1000).getTimezoneOffset() * 60) as UTCTimestamp

function cssVar(name: string) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

const ChartQuoteHead = memo(function ChartQuoteHead({ streamer }: { streamer: string | undefined }) {
  const q = useQuote(streamer)
  const last = q?.last
  if (last === undefined) return null
  const chg = q?.prevClose ? last - q.prevClose : undefined
  return (
    <span className={`quote-head ${signClass(chg)}`}>
      {fmtPrice(last)} {chg !== undefined && q?.prevClose ? `${chg > 0 ? '+' : ''}${chg.toFixed(2)} (${fmtPct(chg / q.prevClose)})` : ''}
    </span>
  )
})

export function Chart({ params, update, setTitle }: PanelProps<ChartParams>) {
  const linked = useLinked(params.link)
  const status = useStatus()
  const { positions } = useAccount()
  const symbol = linked?.symbol ?? params.symbol
  const streamer = linked?.streamerSymbol ?? params.streamer
  const period = params.period ?? '5m'
  const rth = !!params.rth
  const host = useRef<HTMLDivElement>(null)
  const chart = useRef<IChartApi | null>(null)
  const candles = useRef<ISeriesApi<'Candlestick'> | null>(null)
  const volume = useRef<ISeriesApi<'Histogram'> | null>(null)
  const avgLine = useRef<IPriceLine | null>(null)
  const [loading, setLoading] = useState(false)
  const [legend, setLegend] = useState<{ o: number; h: number; l: number; c: number; v?: number } | null>(null)

  useEffect(() => setTitle(symbol ? `${symbol} · ${period}` : 'Chart'), [symbol, period, setTitle])

  // create chart once
  useEffect(() => {
    if (!host.current) return
    const up = cssVar('--up') || '#26a269'
    const down = cssVar('--down') || '#e5484d'
    const c = createChart(host.current, {
      autoSize: true,
      // Attribution for TradingView Lightweight Charts is in the About panel and README.
      layout: { background: { type: ColorType.Solid, color: 'transparent' }, textColor: cssVar('--muted') || '#8a8a8a', fontSize: 11, attributionLogo: false },
      grid: { vertLines: { color: 'rgba(255,255,255,0.04)' }, horzLines: { color: 'rgba(255,255,255,0.04)' } },
      rightPriceScale: { borderVisible: false },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, rightOffset: 4 },
      crosshair: {
        mode: 0,
        vertLine: { color: 'rgba(255,255,255,0.25)', labelBackgroundColor: '#2a2a2a' },
        horzLine: { color: 'rgba(255,255,255,0.25)', labelBackgroundColor: '#2a2a2a' }
      }
    })
    c.subscribeCrosshairMove((p) => {
      const bar = p.seriesData.get(candles.current!) as { open: number; high: number; low: number; close: number } | undefined
      const vol = p.seriesData.get(volume.current!) as { value: number } | undefined
      setLegend(bar && 'open' in bar ? { o: bar.open, h: bar.high, l: bar.low, c: bar.close, v: vol?.value } : null)
    })
    candles.current = c.addSeries(CandlestickSeries, {
      upColor: up,
      downColor: down,
      wickUpColor: up,
      wickDownColor: down,
      borderVisible: false
    })
    volume.current = c.addSeries(HistogramSeries, { priceScaleId: 'vol', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false })
    c.priceScale('vol').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } })
    chart.current = c
    return () => {
      c.remove()
      chart.current = candles.current = volume.current = null
      avgLine.current = null
    }
  }, [])

  // subscribe candles
  useEffect(() => {
    if (!streamer || !candles.current) return
    const key = candleKey(streamer, period, rth)
    const up = cssVar('--up-dim') || 'rgba(38,162,105,0.35)'
    const down = cssVar('--down-dim') || 'rgba(229,72,77,0.35)'
    const vol = (b: Candle) => ({ time: tzShift(b.time), value: b.volume, color: b.close >= b.open ? up : down })
    const bar = (b: Candle) => ({ time: tzShift(b.time), open: b.open, high: b.high, low: b.low, close: b.close })
    candles.current.setData([])
    volume.current?.setData([])
    setLoading(true)
    let last = 0
    const off = tasty.on('candles', (u) => {
      if (u.key !== key || !candles.current || !volume.current) return
      if (u.snapshot) {
        candles.current.setData(u.candles.map(bar))
        volume.current.setData(u.candles.map(vol))
        last = u.candles.at(-1)?.time ?? 0
        chart.current?.timeScale().scrollToRealTime()
        setLoading(false)
        return
      }
      for (const b of u.candles) {
        if (b.time < last) continue
        candles.current.update(bar(b))
        volume.current.update(vol(b))
        last = b.time
      }
    })
    const from = Date.now() - (LOOKBACK_DAYS[period] ?? 10) * 86400_000
    tasty.subscribeCandles(streamer, period, from, rth)
    return () => {
      off()
      tasty.unsubscribeCandles(streamer, period, rth)
    }
  }, [streamer, period, rth, status?.sessionId])

  // position average-price line
  const pos = positions.find((p) => p.streamerSymbol === streamer)
  useEffect(() => {
    const s = candles.current
    if (!s) return
    if (avgLine.current) s.removePriceLine(avgLine.current)
    avgLine.current = null
    if (pos)
      avgLine.current = s.createPriceLine({
        price: pos.averageOpenPrice,
        color: pos.quantity > 0 ? cssVar('--up') || '#26b67c' : cssVar('--down') || '#f0444f',
        lineStyle: 2,
        lineWidth: 1,
        axisLabelVisible: true,
        title: `${pos.quantity > 0 ? 'L' : 'S'} ${Math.abs(pos.quantity)}`
      })
  }, [pos?.averageOpenPrice, pos?.quantity, streamer])

  return (
    <div className="panel">
      <Toolbar>
        <LinkPicker value={params.link} onChange={(link) => update({ link })} />
        <SymbolInput
          initial={symbol ?? ''}
          onResolve={(inst) => (params.link !== 'none' ? setLinked(params.link, inst) : update({ symbol: inst.symbol, streamer: inst.streamerSymbol }))}
        />
        <Seg value={period} onChange={(p) => update({ period: p })} options={PERIODS.map((p) => ({ v: p, label: p }))} />
        <label className="check small" title="Regular trading hours only">
          <input type="checkbox" checked={rth} onChange={(e) => update({ rth: e.target.checked })} /> RTH
        </label>
        <span className="spacer" />
        <ChartQuoteHead streamer={streamer} />
      </Toolbar>
      <div className="chart-host" ref={host}>
        {!streamer && <Empty>Enter a symbol</Empty>}
        {streamer && loading && <div className="overlay-note">Loading history…</div>}
        {legend && (
          <div className={`chart-legend ${legend.c >= legend.o ? 'up' : 'down'}`}>
            <span>O <b>{fmtPrice(legend.o)}</b></span>
            <span>H <b>{fmtPrice(legend.h)}</b></span>
            <span>L <b>{fmtPrice(legend.l)}</b></span>
            <span>C <b>{fmtPrice(legend.c)}</b></span>
            <span>{fmtSigned(legend.c - legend.o)}</span>
            {legend.v !== undefined && <span className="muted">Vol <b>{fmtInt(legend.v)}</b></span>}
          </div>
        )}
      </div>
    </div>
  )
}

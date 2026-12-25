import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { TimeSale } from '@shared/types'
import { tasty } from '../api'
import { COLOR_DOWN, COLOR_TEXT, COLOR_UP, drawNumericRight, getGridTheme, headText, snapH, tryGetNumericAtlas, type NumericAtlas } from '../components/canvasGrid'
import { Empty, LinkPicker, SymbolInput, Toolbar } from '../components/common'
import { fmtPrice, fmtTimeET } from '../format'
import { useLook } from '../look'
import { setLinked, useLinked, useStatus } from '../store/app'
import { cancelTrailingFlush, scheduleTrailingFlush } from '../store/quotes'
import type { BaseParams, PanelProps } from './types'

const MAX = 300

let lastSec = -1
let lastSecStr = ''
function fmtTimeCached(ms: number): string {
  const sec = Math.floor(ms / 1000)
  if (sec !== lastSec) {
    lastSec = sec
    lastSecStr = fmtTimeET(ms)
  }
  return lastSecStr
}

export function TimeSales({ params, update, setTitle }: PanelProps<BaseParams & { symbol?: string; streamer?: string }>) {
  const linked = useLinked(params.link)
  const look = useLook()
  const status = useStatus()
  const symbol = linked?.symbol ?? params.symbol
  const streamer = linked?.streamerSymbol ?? params.streamer
  const [hasRows, setHasRows] = useState(false)
  const buf = useRef<TimeSale[]>([])
  const scrollRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const spacerRef = useRef<HTMLDivElement>(null)
  const scheduleRef = useRef<() => void>(() => {})

  useEffect(() => setTitle(symbol ? `T&S · ${symbol}` : 'Time & Sales'), [symbol, setTitle])

  useEffect(() => {
    if (!streamer) return
    buf.current = []
    setHasRows(false)
    const flushTs = () => scheduleRef.current()
    tasty.subscribeTimeSales(streamer)
    const off = tasty.on('timesales', (u) => {
      if (u.symbol !== streamer || !u.items.length) return
      const cur = buf.current
      const add = u.items
      const nextLen = Math.min(MAX, cur.length + add.length)
      const next = new Array<TimeSale>(nextLen)
      let k = 0
      for (let i = add.length - 1; i >= 0 && k < nextLen; i--) next[k++] = add[i]
      for (let i = 0; i < cur.length && k < nextLen; i++) next[k++] = cur[i]
      buf.current = next
      if (!cur.length) setHasRows(true)
      else scheduleTrailingFlush(flushTs)
    })
    return () => {
      off()
      cancelTrailingFlush(flushTs)
      tasty.unsubscribeTimeSales(streamer)
    }
  }, [streamer, status?.sessionId])

  useLayoutEffect(() => {
    if (!hasRows) return
    const scrollEl = scrollRef.current
    const canvas = canvasRef.current
    const spacer = spacerRef.current
    if (!scrollEl || !canvas || !spacer) return
    const ctx = canvas.getContext('2d', { alpha: false })
    if (!ctx) return
    const theme = getGridTheme()
    const { tapeRow: ROW_H, head: HEADER_H, padX: PAD_X } = theme

    let w = 0
    let h = 0
    let dpr = window.devicePixelRatio || 1
    let atlas: NumericAtlas | null = tryGetNumericAtlas(dpr, theme)
    let scrollTop = scrollEl.scrollTop
    let raf = 0
    let destroyed = false
    let lastSpacerH = 0

    const paint = () => {
      raf = 0
      if (destroyed || w <= 0 || h <= 0) return
      const rows = buf.current
      const n = rows.length
      const wantH = HEADER_H + n * ROW_H > h ? HEADER_H + n * ROW_H : 0
      if (wantH !== lastSpacerH) {
        lastSpacerH = wantH
        spacer.style.height = `${wantH}px`
      }

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.fillStyle = theme.panel
      ctx.fillRect(0, 0, w, h)

      // Column positions matching original 4-col table (Time, Price, Size, Ex)
      // Too narrow for all four: the exchange goes first, then the time.
      const exW = w >= 218 ? 28 : 0
      const showTime = w - exW >= 190
      const sizeW = Math.max(48, Math.round((w - exW) * (showTime ? 0.22 : 0.4)))
      const priceW = showTime ? Math.max(72, Math.round((w - exW) * 0.36)) : w - exW - sizeW
      const timeW = showTime ? w - exW - sizeW - priceW : 0
      const xTime = PAD_X
      const xPrice = timeW + priceW - PAD_X
      const xSize = timeW + priceW + sizeW - PAD_X
      const xEx = timeW + priceW + sizeW + PAD_X

      // Body rows
      const bodyH = Math.max(0, h - HEADER_H)
      const firstRow = Math.max(0, Math.floor(scrollTop / ROW_H))
      const lastRow = Math.min(n - 1, Math.ceil((scrollTop + bodyH) / ROW_H))

      ctx.save()
      ctx.beginPath()
      ctx.rect(0, HEADER_H, w, bodyH)
      ctx.clip()
      ctx.textBaseline = 'middle'

      for (let i = firstRow; i <= lastRow; i++) {
        const r = rows[i]
        const prev = rows[i + 1]
        const dir = r.side === 'BUY' ? 1 : r.side === 'SELL' ? -1 : prev ? (r.price > prev.price ? 1 : r.price < prev.price ? -1 : 0) : 0
        const y = HEADER_H + i * ROW_H - scrollTop
        const midY = y + ROW_H / 2
        if (i & 1 && theme.zebra) {
          ctx.fillStyle = theme.zebra
          ctx.fillRect(0, y, w, ROW_H)
        }

        ctx.font = theme.fontTape
        ctx.fillStyle = theme.muted
        ctx.textAlign = 'left'
        if (showTime) ctx.fillText(fmtTimeCached(r.time), xTime, midY)

        const a = atlas ?? (atlas = tryGetNumericAtlas(dpr, theme))
        const priceTxt = fmtPrice(r.price)
        const priceColorRow = dir > 0 ? COLOR_UP : dir < 0 ? COLOR_DOWN : COLOR_TEXT
        if (!a || !drawNumericRight(ctx, a, priceTxt, priceColorRow, xPrice, midY)) {
          ctx.font = theme.font
          ctx.fillStyle = dir > 0 ? theme.up : dir < 0 ? theme.down : theme.text
          ctx.textAlign = 'right'
          ctx.fillText(priceTxt, xPrice, midY)
        }

        const sizeTxt = String(r.size)
        if (!a || !drawNumericRight(ctx, a, sizeTxt, COLOR_TEXT, xSize, midY)) {
          ctx.font = theme.font
          ctx.fillStyle = theme.text
          ctx.textAlign = 'right'
          ctx.fillText(sizeTxt, xSize, midY)
        }

        ctx.font = theme.font
        ctx.fillStyle = theme.muted
        ctx.textAlign = 'left'
        if (exW) ctx.fillText(r.exchange ?? '', xEx, midY)

        ctx.fillStyle = theme.rowBorder
        ctx.fillRect(0, y + ROW_H - 1, w, 1)
      }
      if (theme.colLine) {
        ctx.fillStyle = theme.colLine
        const end = HEADER_H + n * ROW_H - scrollTop
        for (const x of [timeW, timeW + priceW, timeW + priceW + sizeW]) if (x) ctx.fillRect(x - 1, HEADER_H, 1, end - HEADER_H)
      }
      ctx.restore()

      // Header
      ctx.fillStyle = theme.headBg
      ctx.fillRect(0, 0, w, HEADER_H)
      if (theme.colLine) {
        ctx.fillStyle = theme.headLine
        for (const x of [timeW, timeW + priceW, timeW + priceW + sizeW]) if (x) ctx.fillRect(x - 1, 0, 1, HEADER_H)
      }
      ctx.font = theme.fontHead
      ctx.fillStyle = theme.headInk
      ctx.textBaseline = 'middle'
      const hm = HEADER_H / 2
      ctx.textAlign = 'left'
      if (showTime) ctx.fillText(headText(theme, 'TIME ET'), xTime, hm)
      ctx.textAlign = 'right'
      ctx.fillText(headText(theme, 'PRICE'), xPrice, hm)
      ctx.fillText(headText(theme, 'SIZE'), xSize, hm)
      ctx.textAlign = 'left'
      if (exW) ctx.fillText(headText(theme, 'EX'), xEx, hm)

      ctx.strokeStyle = theme.headLine
      ctx.lineWidth = 1
      ctx.beginPath()
      const by = snapH(HEADER_H, dpr)
      ctx.moveTo(0, by)
      ctx.lineTo(w, by)
      ctx.stroke()
    }

    const schedule = () => {
      if (!raf && !destroyed) raf = requestAnimationFrame(paint)
    }
    scheduleRef.current = schedule

    const resize = () => {
      const width = Math.max(1, scrollEl.clientWidth)
      const height = Math.max(1, scrollEl.clientHeight)
      const ratio = window.devicePixelRatio || 1
      if (width === w && height === h && ratio === dpr) return
      dpr = ratio
      w = width
      h = height
      atlas = tryGetNumericAtlas(dpr, theme)
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
      canvas.style.width = `${w}px`
      canvas.style.height = `${h}px`
      // Setting the size cleared the canvas: draw now, not a frame later, so resizing never blinks.
      if (raf) cancelAnimationFrame(raf)
      paint()
    }

    const onScroll = () => {
      scrollTop = scrollEl.scrollTop
      schedule()
    }

    scrollEl.addEventListener('scroll', onScroll, { passive: true })
    const ro = new ResizeObserver(resize)
    ro.observe(scrollEl)
    resize()

    return () => {
      destroyed = true
      if (raf) cancelAnimationFrame(raf)
      scrollEl.removeEventListener('scroll', onScroll)
      ro.disconnect()
    }
  }, [hasRows, look])

  return (
    <div className="panel">
      <Toolbar>
        <LinkPicker value={params.link} onChange={(link) => update({ link })} />
        <SymbolInput
          initial={symbol ?? ''}
          onResolve={(inst) => (params.link !== 'none' ? setLinked(params.link, inst) : update({ symbol: inst.symbol, streamer: inst.streamerSymbol }))}
        />
      </Toolbar>
      {!streamer ? (
        <Empty>Enter a symbol</Empty>
      ) : !hasRows ? (
        <Empty>Waiting for prints…</Empty>
      ) : (
        <div className="scroll grid-scroll" ref={scrollRef}>
          <div className="grid-sticky">
            <canvas className="grid-canvas" ref={canvasRef} aria-label="Time & Sales" />
          </div>
          <div className="grid-spacer" ref={spacerRef} style={{ height: getGridTheme().head }} />
        </div>
      )}
    </div>
  )
}

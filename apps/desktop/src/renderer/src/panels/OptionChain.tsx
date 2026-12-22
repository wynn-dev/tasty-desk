import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { quoteMid } from '@shared/orders'
import type { ChainExpiration, Instrument, OptionChain as Chain, Quote } from '@shared/types'
import { tasty } from '../api'
import {
  COLOR_MUTED,
  COLOR_STRONG,
  COLOR_TEXT,
  drawNumericRight,
  getGridTheme,
  GRID_FLASH_MS,
  snapH,
  tryGetNumericAtlas,
  type NumericAtlas
} from '../components/canvasGrid'
import { cleanError, Empty, LinkPicker, Seg, SymbolInput, Toolbar } from '../components/common'
import { fmtInt, fmtPrice } from '../format'
import { setLinked, useLinked } from '../store/app'
import { getLiveQuote, getQuote, onQuoteFlush, release, retain, subscribeQuote, useQuoteSubscriptions } from '../store/quotes'
import type { BaseParams, PanelProps } from './types'

const ROW_H = 22
const HEAD_TOP_H = 23
const HEAD_SUB_H = 17
const HEADER_H = HEAD_TOP_H + HEAD_SUB_H
const PAD_X = 6

export interface ChainParams extends BaseParams {
  expiration?: string
  window?: number
  symbol?: string
}

type Pick = (inst: Instrument, side: 'buy' | 'sell', append: boolean, price?: number) => void

const pct = (v?: number) => (v === undefined ? '—' : (v * 100).toFixed(1))
const dlt = (v?: number) => (v === undefined ? '—' : v.toFixed(2))

const SpotQuote = memo(function SpotQuote({ sym, label }: { sym: string | undefined; label: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d', { alpha: false })
    if (!ctx) return
    const theme = getGridTheme()
    const dpr = window.devicePixelRatio || 1
    const cssH = 18
    let cssW = 0
    let prevPrice = ''
    let shown = false

    const apply = (uq: Quote | undefined) => {
      if (!uq) {
        if (shown) {
          canvas.style.display = 'none'
          shown = false
        }
        return
      }
      const next = fmtPrice(quoteMid(uq))
      if (shown && next === prevPrice) return
      prevPrice = next
      if (!shown) {
        shown = true
        ctx.font = theme.fontBold
        const pw = ctx.measureText(next).width
        let lw = 0
        if (label) {
          ctx.font = theme.font
          lw = ctx.measureText(' ' + label).width
        }
        cssW = Math.max(54, Math.ceil(pw + lw) + 12)
        canvas.width = Math.round(cssW * dpr)
        canvas.height = Math.round(cssH * dpr)
        canvas.style.width = `${cssW}px`
        canvas.style.height = `${cssH}px`
        canvas.style.display = 'inline-block'
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.fillStyle = theme.panel
      ctx.fillRect(0, 0, cssW, cssH)
      ctx.font = theme.fontBold
      ctx.fillStyle = theme.text
      ctx.textBaseline = 'middle'
      ctx.textAlign = 'left'
      ctx.fillText(next, 0, cssH / 2)
      if (label) {
        const pw = ctx.measureText(next).width
        ctx.font = theme.font
        ctx.fillStyle = theme.muted
        ctx.fillText(' ' + label, pw, cssH / 2)
      }
    }
    apply(getQuote(sym))
    return sym ? subscribeQuote(sym, apply) : undefined
  }, [sym, label])
  return <canvas ref={canvasRef} className="quote-head" style={{ display: 'none', verticalAlign: 'middle' }} />
})

type ChainColId = 'cOi' | 'cDlt' | 'cIv' | 'cBid' | 'cAsk' | 'strike' | 'pBid' | 'pAsk' | 'pIv' | 'pDlt' | 'pOi'
interface ChainCol {
  id: ChainColId
  label: string
  align: 'right' | 'center'
  side: 'call' | 'strike' | 'put'
  clickable?: 'cBid' | 'cAsk' | 'pBid' | 'pAsk'
  x: number
  w: number
}

function layoutChainCols(width: number): { cols: ChainCol[]; strikeX: number; strikeW: number } {
  const showOi = width > 640
  const showIv = width > 520
  const strikeW = width <= 520 ? 52 : 56
  const callDefs: { id: ChainColId; label: string; clickable?: ChainCol['clickable'] }[] = []
  if (showOi) callDefs.push({ id: 'cOi', label: 'OI' })
  callDefs.push({ id: 'cDlt', label: 'Δ' })
  if (showIv) callDefs.push({ id: 'cIv', label: 'IV' })
  callDefs.push({ id: 'cBid', label: 'BID', clickable: 'cBid' })
  callDefs.push({ id: 'cAsk', label: 'ASK', clickable: 'cAsk' })

  const putDefs: { id: ChainColId; label: string; clickable?: ChainCol['clickable'] }[] = [
    { id: 'pBid', label: 'BID', clickable: 'pBid' },
    { id: 'pAsk', label: 'ASK', clickable: 'pAsk' }
  ]
  if (showIv) putDefs.push({ id: 'pIv', label: 'IV' })
  putDefs.push({ id: 'pDlt', label: 'Δ' })
  if (showOi) putDefs.push({ id: 'pOi', label: 'OI' })

  const sideW = Math.max(60, (width - strikeW) / 2)
  const perCol = sideW / callDefs.length
  const cols: ChainCol[] = []
  let x = 0
  for (const d of callDefs) {
    const w = Math.round(x + perCol) - Math.round(x)
    cols.push({ id: d.id, label: d.label, align: 'right', side: 'call', clickable: d.clickable, x: Math.round(x), w })
    x += perCol
  }
  const strikeX = Math.round(x)
  cols.push({ id: 'strike', label: 'STRIKE', align: 'center', side: 'strike', x: strikeX, w: strikeW })
  x = strikeX + strikeW
  const rem = width - x
  const perPut = rem / putDefs.length
  for (let i = 0; i < putDefs.length; i++) {
    const d = putDefs[i]
    const cx = Math.round(x)
    const nx = i === putDefs.length - 1 ? width : Math.round(x + perPut)
    cols.push({ id: d.id, label: d.label, align: 'right', side: 'put', clickable: d.clickable, x: cx, w: nx - cx })
    x += perPut
  }
  return { cols, strikeX, strikeW }
}

export function OptionChain({ params, update, setTitle }: PanelProps<ChainParams>) {
  const linked = useLinked(params.link)
  const [local, setLocal] = useState<Instrument | undefined>()
  const under = linked && linked.instrumentType !== 'Equity Option' && linked.instrumentType !== 'Future Option' ? linked : local
  const [chain, setChain] = useState<Chain | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const width = params.window ?? 12

  useEffect(() => {
    if (!under && params.symbol) void tasty.resolve(params.symbol).then(setLocal).catch(() => {})
  }, [params.symbol, under])

  useEffect(() => setTitle(under ? `Chain · ${under.symbol}` : 'Option Chain'), [under?.symbol, setTitle])

  useEffect(() => {
    if (!under) return
    let alive = true
    setLoading(true)
    setErr(null)
    tasty
      .chain(under)
      .then((c) => alive && setChain(c))
      .catch((e) => alive && (setErr(cleanError(e)), setChain(null)))
      .finally(() => alive && setLoading(false))
    if (params.symbol !== under.symbol) update({ symbol: under.symbol })
    return () => {
      alive = false
    }
  }, [under?.symbol])

  const exp: ChainExpiration | undefined = useMemo(() => {
    if (!chain?.expirations.length) return undefined
    return chain.expirations.find((e) => `${e.date}|${e.root ?? ''}` === params.expiration) ?? chain.expirations.find((e) => e.dte > 0) ?? chain.expirations[0]
  }, [chain, params.expiration])

  const [expUnder, setExpUnder] = useState<string | undefined>()
  useEffect(() => {
    if (!exp?.underlying || exp.underlying === under?.symbol) return setExpUnder(undefined)
    void tasty.resolve(exp.underlying).then((i) => setExpUnder(i.streamerSymbol)).catch(() => setExpUnder(undefined))
  }, [exp?.underlying, under?.symbol])
  const underSym = expUnder ?? under?.streamerSymbol

  const [strikeState, setStrikeState] = useState('')
  useEffect(() => {
    if (!underSym) {
      setStrikeState('')
      return
    }
    retain([underSym])
    let prev = ''
    const compute = (q: Quote | undefined) => {
      const spot = quoteMid(q)
      let next = ''
      if (spot !== undefined && exp?.strikes.length) {
        const step = (exp.strikes[1]?.strike ?? 1) - (exp.strikes[0]?.strike ?? 0) || 1
        const bucket = Math.round(spot / step)
        let firstGe = exp.strikes.length
        let atmIdx = 0
        let bestDiff = Infinity
        for (let i = 0; i < exp.strikes.length; i++) {
          const st = exp.strikes[i].strike
          if (firstGe === exp.strikes.length && st >= spot) firstGe = i
          const d = Math.abs(st - spot)
          if (d < bestDiff) {
            bestDiff = d
            atmIdx = i
          }
        }
        next = `${bucket}:${firstGe}:${atmIdx}`
      }
      if (next !== prev) {
        prev = next
        setStrikeState(next)
      }
    }
    compute(getQuote(underSym))
    const off = subscribeQuote(underSym, compute)
    return () => {
      off()
      release([underSym])
    }
  }, [underSym, exp])

  const [bucketStr, firstGeStr, atmIdxStr] = strikeState ? strikeState.split(':') : ['', '', '']
  const bucket = bucketStr ? Number(bucketStr) : undefined
  const firstGeStrike = firstGeStr && exp ? exp.strikes[Number(firstGeStr)]?.strike : undefined
  const atmStrike = atmIdxStr && exp ? exp.strikes[Number(atmIdxStr)]?.strike : undefined

  const strikes = useMemo(() => {
    if (!exp) return []
    if (bucket === undefined) return exp.strikes.slice(Math.max(0, Math.floor(exp.strikes.length / 2) - width), Math.floor(exp.strikes.length / 2) + width)
    const atm = atmIdxStr ? Number(atmIdxStr) : 0
    return exp.strikes.slice(Math.max(0, atm - width), atm + width + 1)
  }, [exp, width, bucket])

  const allStrikeSyms = useMemo(() => {
    const out: string[] = []
    for (const s of strikes) out.push(s.callStreamer, s.putStreamer)
    return out
  }, [strikes])
  useQuoteSubscriptions(allStrikeSyms)

  const tickSizes = exp?.tickSizes ?? chain?.tickSizes
  const multiplier = exp?.multiplier ?? chain?.sharesPerContract
  const pick = useCallback<Pick>(
    (inst, side, append, price) =>
      tasty.stage({
        color: params.link,
        replace: !append,
        legs: [{ instrument: { ...inst, underlying: exp?.underlying ?? chain?.underlying, tickSizes, multiplier }, side, ratio: 1 }],
        price
      }),
    [params.link, tickSizes, multiplier, exp?.underlying, chain?.underlying]
  )

  const scrollRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const pickRef = useRef(pick)
  pickRef.current = pick
  const optTypeRef = useRef(chain?.instrumentType)
  optTypeRef.current = chain?.instrumentType
  const stateRef = useRef({ bucket, firstGeStrike, atmStrike })
  const redrawRef = useRef<() => void>(() => {})

  useEffect(() => {
    const prev = stateRef.current
    if (prev.bucket !== bucket || prev.firstGeStrike !== firstGeStrike || prev.atmStrike !== atmStrike) {
      stateRef.current = { bucket, firstGeStrike, atmStrike }
      redrawRef.current()
    }
  }, [bucket, firstGeStrike, atmStrike])

  useLayoutEffect(() => {
    const scrollEl = scrollRef.current
    const canvas = canvasRef.current
    if (!scrollEl || !canvas || !strikes.length) return
    const ctx = canvas.getContext('2d', { alpha: false })
    if (!ctx) return
    const theme = getGridTheme()

    const n = strikes.length
    // 4 flash slots per row: [cBid, cAsk, pBid, pAsk]
    const prevVals = new Float64Array(n * 4).fill(NaN)
    const flashDir = new Int8Array(n * 4)
    const flashExp = new Float64Array(n * 4)
    const seededC = new Uint8Array(n)
    const seededP = new Uint8Array(n)
    // Per-cell drawn cache (11 slots/row) for cell-only incremental redraws
    const COL_SLOTS = 11
    const drawnText = new Array<string>(n * COL_SLOTS)
    const drawnFlash = new Int8Array(n * COL_SLOTS)
    const drawnBg = new Int16Array(n).fill(-1)
    const dirtyRows = new Set<number>()

    let w = 0
    let h = 0
    let dpr = window.devicePixelRatio || 1
    let atlas: NumericAtlas | null = tryGetNumericAtlas(dpr, theme)
    let layout = layoutChainCols(400)
    let scrollTop = scrollEl.scrollTop
    let hoverRow = -1
    let hoverCol: ChainCol['clickable'] | null = null
    let fullDirty = true
    let raf = 0
    let flashTimer: number | null = null
    let destroyed = false

    const schedule = () => {
      if (!raf && !destroyed) raf = requestAnimationFrame(paint)
    }

    const scheduleFlashFallback = () => {
      if (flashTimer !== null) return
      let soonest = Infinity
      for (let i = 0; i < flashExp.length; i++) {
        if (flashDir[i] !== 0 && flashExp[i] < soonest) soonest = flashExp[i]
      }
      if (soonest === Infinity) return
      const delay = Math.max(120, soonest - performance.now())
      flashTimer = window.setTimeout(() => {
        flashTimer = null
        sweepExpired()
      }, delay)
    }

    const sweepExpired = () => {
      if (flashTimer !== null) {
        clearTimeout(flashTimer)
        flashTimer = null
      }
      const now = performance.now()
      let anyActive = false
      let changed = false
      for (let r = 0; r < n; r++) {
        const base = r * 4
        let rowExpired = false
        for (let k = 0; k < 4; k++) {
          const idx = base + k
          if (flashDir[idx] !== 0) {
            if (now >= flashExp[idx]) {
              flashDir[idx] = 0
              rowExpired = true
            } else {
              anyActive = true
            }
          }
        }
        if (rowExpired) {
          dirtyRows.add(r)
          changed = true
        }
      }
      if (changed) schedule()
      if (anyActive) scheduleFlashFallback()
    }

    const updateFlash = (idx: number, val: number | undefined, isSeeded: boolean, now: number) => {
      const prev = prevVals[idx]
      const cur = val !== undefined && Number.isFinite(val) ? val : NaN
      prevVals[idx] = cur
      if (isSeeded && prev === prev && cur === cur && cur !== prev) {
        flashDir[idx] = cur > prev ? 1 : -1
        flashExp[idx] = now + GRID_FLASH_MS
        scheduleFlashFallback()
      }
    }

    const drawHeader = () => {
      const { cols, strikeX, strikeW } = layout
      ctx.fillStyle = theme.panel
      ctx.fillRect(0, 0, w, HEADER_H)
      ctx.fillStyle = theme.panel2
      ctx.fillRect(strikeX, 0, strikeW, HEAD_TOP_H)

      ctx.font = theme.fontHead
      ctx.textBaseline = 'middle'
      const topMid = HEAD_TOP_H / 2
      for (let i = 0; i < cols.length; i++) {
        const c = cols[i]
        ctx.fillStyle = theme.muted
        ctx.textAlign = c.align
        const tx = c.align === 'center' ? c.x + c.w / 2 : c.x + c.w - PAD_X
        ctx.fillText(c.label, tx, topMid)
      }

      ctx.strokeStyle = theme.lineStrong
      ctx.lineWidth = 1
      ctx.beginPath()
      const y1 = snapH(HEAD_TOP_H, dpr)
      ctx.moveTo(0, y1)
      ctx.lineTo(w, y1)
      ctx.stroke()

      // Sub-header: CALLS / PUTS
      ctx.font = theme.fontSub
      ctx.fillStyle = theme.muted
      ctx.textAlign = 'center'
      const subMid = HEAD_TOP_H + HEAD_SUB_H / 2
      ctx.fillText('CALLS', strikeX / 2, subMid)
      ctx.fillText('PUTS', strikeX + strikeW + (w - strikeX - strikeW) / 2, subMid)

      ctx.strokeStyle = theme.lineStrong
      ctx.beginPath()
      const y2 = snapH(HEADER_H, dpr)
      ctx.moveTo(0, y2)
      ctx.lineTo(w, y2)
      ctx.stroke()
    }

    const drawRow = (r: number, y: number, forceFull: boolean) => {
      const s = strikes[r]
      const c = getQuote(s.callStreamer)
      const p = getQuote(s.putStreamer)
      const st = stateRef.current
      const itmCall = st.bucket !== undefined && (st.firstGeStrike === undefined || s.strike < st.firstGeStrike)
      const isAtm = s.strike === st.atmStrike
      const isHover = hoverRow === r
      const hoverCode = isHover ? (hoverCol === 'cBid' ? 1 : hoverCol === 'cAsk' ? 2 : hoverCol === 'pBid' ? 3 : hoverCol === 'pAsk' ? 4 : 5) : 0
      const bgSig = (itmCall ? 1 : 0) | (isAtm ? 2 : 0) | (hoverCode << 2)
      const full = forceFull || drawnBg[r] !== bgSig
      drawnBg[r] = bgSig
      const { cols, strikeX, strikeW } = layout

      if (full) {
        ctx.fillStyle = theme.panel
        ctx.fillRect(0, y, w, ROW_H)

        ctx.fillStyle = theme.itm
        if (itmCall) ctx.fillRect(0, y, strikeX, ROW_H - 1)
        else ctx.fillRect(strikeX + strikeW, y, w - strikeX - strikeW, ROW_H - 1)

        ctx.fillStyle = theme.panel2
        ctx.fillRect(strikeX, y, strikeW, ROW_H - 1)

        if (isHover) {
          ctx.fillStyle = theme.hover
          ctx.fillRect(0, y, w, ROW_H - 1)
        }
      }

      const base = r * 4
      const cellBase = r * COL_SLOTS
      const midY = y + ROW_H / 2
      ctx.textBaseline = 'middle'
      let curFont = ''
      let curAlign: CanvasTextAlign | '' = ''

      for (let i = 0; i < cols.length; i++) {
        const col = cols[i]
        let fDir = 0
        let txt = '—'
        let color = theme.text
        let colorRow = COLOR_TEXT
        let bold = false
        let slot = 0
        switch (col.id) {
          case 'cOi':
            slot = 0
            txt = fmtInt(c?.openInterest)
            color = theme.muted
            colorRow = COLOR_MUTED
            break
          case 'cDlt':
            slot = 1
            txt = dlt(c?.delta)
            break
          case 'cIv':
            slot = 2
            txt = pct(c?.iv)
            color = theme.muted
            colorRow = COLOR_MUTED
            break
          case 'cBid':
            slot = 3
            txt = fmtPrice(c?.bid)
            color = theme.textStrong
            colorRow = COLOR_STRONG
            fDir = flashDir[base]
            break
          case 'cAsk':
            slot = 4
            txt = fmtPrice(c?.ask)
            color = theme.textStrong
            colorRow = COLOR_STRONG
            fDir = flashDir[base + 1]
            break
          case 'strike':
            slot = 5
            txt = fmtPrice(s.strike, s.strike % 1 ? 2 : 0)
            color = theme.textStrong
            colorRow = COLOR_STRONG
            bold = true
            break
          case 'pBid':
            slot = 6
            txt = fmtPrice(p?.bid)
            color = theme.textStrong
            colorRow = COLOR_STRONG
            fDir = flashDir[base + 2]
            break
          case 'pAsk':
            slot = 7
            txt = fmtPrice(p?.ask)
            color = theme.textStrong
            colorRow = COLOR_STRONG
            fDir = flashDir[base + 3]
            break
          case 'pIv':
            slot = 8
            txt = pct(p?.iv)
            color = theme.muted
            colorRow = COLOR_MUTED
            break
          case 'pDlt':
            slot = 9
            txt = dlt(p?.delta)
            break
          case 'pOi':
            slot = 10
            txt = fmtInt(p?.openInterest)
            color = theme.muted
            colorRow = COLOR_MUTED
            break
        }

        const ci = cellBase + slot
        if (!full && drawnText[ci] === txt && drawnFlash[ci] === fDir) continue
        drawnText[ci] = txt
        drawnFlash[ci] = fDir

        if (!full) {
          ctx.fillStyle = col.side === 'strike' ? theme.panel2 : theme.panel
          ctx.fillRect(col.x, y, col.w, ROW_H - 1)
          if ((col.side === 'call' && itmCall) || (col.side === 'put' && !itmCall)) {
            ctx.fillStyle = theme.itm
            ctx.fillRect(col.x, y, col.w, ROW_H - 1)
          }
          if (isHover) {
            ctx.fillStyle = theme.hover
            ctx.fillRect(col.x, y, col.w, ROW_H - 1)
          }
        }
        if (fDir !== 0) {
          ctx.fillStyle = fDir > 0 ? theme.upFlash : theme.downFlash
          ctx.fillRect(col.x, y, col.w, ROW_H - 1)
        }
        if (isHover && col.clickable && col.clickable === hoverCol) {
          ctx.strokeStyle = col.clickable === 'cBid' || col.clickable === 'pBid' ? theme.down : theme.up
          ctx.lineWidth = 1
          ctx.strokeRect(col.x + 0.5, y + 0.5, col.w - 1, ROW_H - 2)
        }

        const tx = col.align === 'center' ? col.x + col.w / 2 : col.x + col.w - PAD_X
        const a = atlas ?? (atlas = tryGetNumericAtlas(dpr, theme))
        if (!bold && col.align === 'right' && a && drawNumericRight(ctx, a, txt, colorRow, tx, midY)) continue
        const f = bold ? theme.fontBold : theme.font
        if (f !== curFont) ctx.font = curFont = f
        ctx.fillStyle = color
        if (col.align !== curAlign) ctx.textAlign = curAlign = col.align
        ctx.fillText(txt, tx, midY)
      }

      if (full) {
        ctx.fillStyle = isAtm ? theme.accent : theme.rowBorder
        ctx.fillRect(0, y + ROW_H - 1, w, 1)
      }
    }

    const paint = () => {
      raf = 0
      if (destroyed || w <= 0 || h <= 0) return
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      const bodyH = Math.max(0, h - HEADER_H)
      const firstRow = Math.max(0, Math.floor(scrollTop / ROW_H))
      const lastRow = Math.min(n - 1, Math.ceil((scrollTop + bodyH) / ROW_H))

      if (fullDirty) {
        fullDirty = false
        dirtyRows.clear()
        drawnBg.fill(-1)
        ctx.fillStyle = theme.panel
        ctx.fillRect(0, HEADER_H, w, bodyH)
        ctx.save()
        ctx.beginPath()
        ctx.rect(0, HEADER_H, w, bodyH)
        ctx.clip()
        for (let r = firstRow; r <= lastRow; r++) {
          drawRow(r, HEADER_H + r * ROW_H - scrollTop, true)
        }
        ctx.restore()
        drawHeader()
        return
      }

      if (!dirtyRows.size) return
      ctx.save()
      ctx.beginPath()
      ctx.rect(0, HEADER_H, w, bodyH)
      ctx.clip()
      for (const r of dirtyRows) {
        if (r < firstRow || r > lastRow) continue
        drawRow(r, HEADER_H + r * ROW_H - scrollTop, false)
      }
      ctx.restore()
      dirtyRows.clear()
    }

    const resize = () => {
      dpr = window.devicePixelRatio || 1
      atlas = tryGetNumericAtlas(dpr, theme)
      w = Math.max(1, scrollEl.clientWidth)
      h = Math.max(1, scrollEl.clientHeight)
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
      canvas.style.width = `${w}px`
      canvas.style.height = `${h}px`
      layout = layoutChainCols(w)
      fullDirty = true
      schedule()
    }

    redrawRef.current = () => {
      fullDirty = true
      schedule()
    }

    const unsubs: (() => void)[] = []
    for (let r = 0; r < n; r++) {
      const s = strikes[r]
      const onCall = (q: Quote | undefined) => {
        const now = performance.now()
        const isSeeded = seededC[r] === 1
        const base = r * 4
        updateFlash(base, q?.bid, isSeeded, now)
        updateFlash(base + 1, q?.ask, isSeeded, now)
        seededC[r] = 1
        const bodyH = Math.max(0, h - HEADER_H)
        const firstRow = Math.max(0, Math.floor(scrollTop / ROW_H))
        const lastRow = Math.min(n - 1, Math.ceil((scrollTop + bodyH) / ROW_H))
        if (r >= firstRow && r <= lastRow) {
          dirtyRows.add(r)
          schedule()
        }
      }
      const onPut = (q: Quote | undefined) => {
        const now = performance.now()
        const isSeeded = seededP[r] === 1
        const base = r * 4
        updateFlash(base + 2, q?.bid, isSeeded, now)
        updateFlash(base + 3, q?.ask, isSeeded, now)
        seededP[r] = 1
        const bodyH = Math.max(0, h - HEADER_H)
        const firstRow = Math.max(0, Math.floor(scrollTop / ROW_H))
        const lastRow = Math.min(n - 1, Math.ceil((scrollTop + bodyH) / ROW_H))
        if (r >= firstRow && r <= lastRow) {
          dirtyRows.add(r)
          schedule()
        }
      }
      onCall(getQuote(s.callStreamer))
      onPut(getQuote(s.putStreamer))
      unsubs.push(subscribeQuote(s.callStreamer, onCall))
      unsubs.push(subscribeQuote(s.putStreamer, onPut))
    }
    const offFlush = onQuoteFlush(sweepExpired)

    const onScroll = () => {
      scrollTop = scrollEl.scrollTop
      fullDirty = true
      schedule()
    }

    const hitTest = (clientX: number, clientY: number) => {
      const rect = canvas.getBoundingClientRect()
      const x = clientX - rect.left
      const y = clientY - rect.top
      if (y < HEADER_H) return { r: -1, col: null as ChainCol['clickable'] | null }
      const r = Math.floor((y - HEADER_H + scrollTop) / ROW_H)
      if (r < 0 || r >= n) return { r: -1, col: null as ChainCol['clickable'] | null }
      for (const c of layout.cols) {
        if (x >= c.x && x < c.x + c.w) return { r, col: c.clickable ?? null }
      }
      return { r, col: null as ChainCol['clickable'] | null }
    }

    const onMove = (e: MouseEvent) => {
      const { r, col } = hitTest(e.clientX, e.clientY)
      if (r !== hoverRow || col !== hoverCol) {
        if (hoverRow >= 0) dirtyRows.add(hoverRow)
        hoverRow = r
        hoverCol = col
        if (hoverRow >= 0) dirtyRows.add(hoverRow)
        canvas.style.cursor = col ? 'pointer' : ''
        canvas.title =
          col === 'cBid'
            ? 'Sell call (shift: add leg)'
            : col === 'cAsk'
              ? 'Buy call (shift: add leg)'
              : col === 'pBid'
                ? 'Sell put (shift: add leg)'
                : col === 'pAsk'
                  ? 'Buy put (shift: add leg)'
                  : ''
        schedule()
      }
    }

    const onLeave = () => {
      if (hoverRow >= 0) {
        dirtyRows.add(hoverRow)
        hoverRow = -1
        hoverCol = null
        canvas.style.cursor = ''
        canvas.title = ''
        schedule()
      }
    }

    const onClick = (e: MouseEvent) => {
      const { r, col } = hitTest(e.clientX, e.clientY)
      if (r < 0 || !col || !optTypeRef.current) return
      const s = strikes[r]
      const append = e.shiftKey || e.metaKey
      const optType = optTypeRef.current
      // Only a live side prices the order; an old one on screen stages no price.
      if (col === 'cBid') pickRef.current({ symbol: s.call, instrumentType: optType, streamerSymbol: s.callStreamer }, 'sell', append, getLiveQuote(s.callStreamer)?.bid)
      else if (col === 'cAsk') pickRef.current({ symbol: s.call, instrumentType: optType, streamerSymbol: s.callStreamer }, 'buy', append, getLiveQuote(s.callStreamer)?.ask)
      else if (col === 'pBid') pickRef.current({ symbol: s.put, instrumentType: optType, streamerSymbol: s.putStreamer }, 'sell', append, getLiveQuote(s.putStreamer)?.bid)
      else if (col === 'pAsk') pickRef.current({ symbol: s.put, instrumentType: optType, streamerSymbol: s.putStreamer }, 'buy', append, getLiveQuote(s.putStreamer)?.ask)
    }

    ;(canvas as unknown as Record<string, unknown>).__grid = {
      rowCount: () => n,
      cellPoint: (row: number, id: ChainColId) => {
        const col = layout.cols.find((c) => c.id === id)
        if (!col || row < 0 || row >= n) return null
        return { x: col.x + col.w / 2, y: HEADER_H + row * ROW_H - scrollTop + ROW_H / 2 }
      },
      getRow: (row: number) => {
        const s = strikes[row]
        if (!s) return null
        const c = getQuote(s.callStreamer)
        const p = getQuote(s.putStreamer)
        return { strike: s.strike, cBid: fmtPrice(c?.bid), cAsk: fmtPrice(c?.ask), pBid: fmtPrice(p?.bid), pAsk: fmtPrice(p?.ask) }
      }
    }

    scrollEl.addEventListener('scroll', onScroll, { passive: true })
    canvas.addEventListener('mousemove', onMove)
    canvas.addEventListener('mouseleave', onLeave)
    canvas.addEventListener('click', onClick)
    const ro = new ResizeObserver(resize)
    ro.observe(scrollEl)
    resize()
    paint()

    return () => {
      destroyed = true
      if (raf) cancelAnimationFrame(raf)
      if (flashTimer !== null) clearTimeout(flashTimer)
      offFlush()
      for (const u of unsubs) u()
      scrollEl.removeEventListener('scroll', onScroll)
      canvas.removeEventListener('mousemove', onMove)
      canvas.removeEventListener('mouseleave', onLeave)
      canvas.removeEventListener('click', onClick)
      ro.disconnect()
    }
  }, [strikes])

  return (
    <div className="panel">
      <Toolbar>
        <LinkPicker value={params.link} onChange={(link) => update({ link })} />
        <SymbolInput
          initial={under?.symbol ?? ''}
          onResolve={(inst) => {
            setLocal(inst)
            if (params.link !== 'none') setLinked(params.link, inst)
          }}
        />
        <SpotQuote sym={underSym} label={exp?.underlying && exp.underlying !== under?.symbol ? exp.underlying : ''} />
        <span className="spacer" />
        <Seg
          value={String(width)}
          onChange={(v) => update({ window: Number(v) })}
          options={[6, 12, 20, 40].map((n) => ({ v: String(n), label: `±${n}` }))}
        />
      </Toolbar>
      {chain && (
        <div className="exp-strip">
          {chain.expirations.map((e) => {
            const k = `${e.date}|${e.root ?? ''}`
            const on = exp === e
            return (
              <button key={k} className={on ? 'on' : ''} onClick={() => update({ expiration: k })} title={`${e.type} ${e.settlement ?? ''} ${e.root ?? ''}`}>
                {e.date.slice(5)} <span className="muted">{e.dte}d</span>
                {e.root && chain.instrumentType === 'Equity Option' && e.root !== chain.underlying ? <span className="muted"> {e.root}</span> : null}
              </button>
            )
          })}
        </div>
      )}
      {err && <div className="error-box">{err}</div>}
      {!under ? (
        <Empty>Pick an underlying (AAPL, SPY, /ES…)</Empty>
      ) : loading && !chain ? (
        <Empty>Loading chain…</Empty>
      ) : !exp ? (
        <Empty>No options</Empty>
      ) : (
        <div className="scroll grid-scroll" ref={scrollRef}>
          <div className="grid-sticky">
            <canvas className="grid-canvas" ref={canvasRef} aria-label="Option Chain" />
          </div>
          <div className="grid-spacer" style={{ height: HEADER_H + strikes.length * ROW_H }} />
        </div>
      )}
    </div>
  )
}

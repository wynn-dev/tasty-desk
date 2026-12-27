// In the bar while legs are picked, in place of the symbol: what they are, what
// they cost at mid, and Trade. Trade opens the ticket; nothing here sends.
import { underlyingSymbol } from '@tasty-desk/core/symbols'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useSpot } from '../../lib/analytics'
import { chains } from '../../lib/chains'
import { conn } from '../../lib/conn'
import { connWords } from '../../lib/connWords'
import { money, pnl, px } from '../../lib/format'
import { ems } from '../../lib/gridFit'
import { haptic } from '../../lib/haptics'
import { legWords, lineSize, priceWords } from '../../lib/legWords'
import { openLegs } from '../../lib/orderEntry'
import { riskCurve, riskMarketOf } from '../../lib/options'
import { chanceOf, chanceStrikes, expirationOf, riskInputOf, thetaOf, zonesOf } from '../../lib/risk'
import { getQuote, isFresh } from '../../lib/quotes'
import { aside, undoNewOrder, waiting } from '../../lib/staging'
import { ticket, ui } from '../../lib/state'
import { useStore } from '../../lib/store'
import { useNetPrices, useQuoteSubs } from '../../lib/subs'
import { barText, useTextScale } from '../../lib/textScale'
import type { TicketDraft } from '../../lib/ticket'
import { useSize } from '../size'

/** Points across, as the symbol's bar has them. */
const BAR = { left: 18, right: 6, trade: 72, undo: 64, gap: 8 }
/** How long Undo offers the order a tap took the place of; the strategies' menu keeps it. */
const UNDO_MS = 5000

export function LegsBar() {
  const draft = useStore(ticket)
  const followed = useStore(ui, (s) => underlyingSymbol(s.symbol.underlying ?? s.symbol.symbol))
  const words = connWords(useStore(conn))
  const away = !!words.trouble && words.trouble !== 'No quotes'
  const net = useNetPrices(draft)
  useQuoteSubs(draft.legs.map((l) => l.instrument.streamerSymbol))
  const box = useRef<HTMLDivElement | null>(null)
  const { w } = useSize(box)
  const text = barText(useTextScale())

  const before = waiting(useStore(aside), draft)
  const [undo, setUndo] = useState(false)
  useEffect(() => {
    setUndo(!!before)
    if (!before) return
    const t = setTimeout(() => setUndo(false), UNDO_MS)
    return () => clearTimeout(t)
  }, [before])

  const said = legWords(draft, followed)
  const second = priceWords(draft, net?.mid, said.date)
  const room = w - BAR.left - BAR.right - (words.readOnly ? 0 : BAR.trade + BAR.gap) - (undo ? BAR.undo + BAR.gap : 0)
  const whole = ems(said.legs) * 16.5 * text
  const first = !w || whole <= room ? said.legs : said.short
  const taken = Math.max(ems(first) * 16.5, ems(second) * 13.5) * text
  const toTicket = () => {
    haptic.tap()
    openLegs()
  }
  // cleared or sent: the bar is the symbol's again in a moment
  if (!draft.legs.length) return null
  return (
    <div ref={box} className="barRow" style={{ padding: `0 ${BAR.right}px 0 ${BAR.left}px`, gap: BAR.gap }} data-testid="staged-bar">
      <button type="button" className="barSymbol" onClick={toTicket} aria-label={`${first === said.legs ? '' : `${first}: `}${said.legs}. ${second}. Show in the ticket`} data-testid="staged-count">
        <span className="barLines" style={{ maxWidth: room }}>
          <span className="barName legsLine" style={w ? { fontSize: lineSize(first, 16.5 * text, room) } : undefined} data-testid="staged-legs">
            {first}
          </span>
          <span className="barPrice muted legsLine" style={w ? { fontSize: lineSize(second, 13.5 * text, room) } : undefined} data-testid="staged-name">
            {second}
          </span>
        </span>
        {(room - taken) / text > 90 ? <Outcome draft={draft} room={(room - taken) / text} /> : null}
      </button>
      {undo ? (
        <button
          type="button"
          className="barInterval"
          style={{ width: BAR.undo }}
          data-testid="staged-undo"
          onClick={() => {
            haptic.warn()
            undoNewOrder()
          }}
        >
          Undo
        </button>
      ) : null}
      {words.readOnly ? null : (
        <button type="button" className="barTrade" style={{ width: BAR.trade }} disabled={away} data-testid="open-ticket" onClick={toTicket}>
          Trade
        </button>
      )}
    </div>
  )
}

const fresh = (streamer: string) => (isFresh(streamer) ? getQuote(streamer) : undefined)

/** What the legs can make and lose, how likely they gain, and what a day does to them: as many of the figures as fit. */
function Outcome({ draft, room }: { draft: TicketDraft; room: number }) {
  const market = useMemo(() => riskMarketOf(draft.legs, chains.values()), [draft.legs])
  const exp = useMemo(() => expirationOf(draft.legs, chains.values()), [draft.legs])
  const streamer = typeof market === 'string' ? undefined : market.streamer
  const spot = useSpot(streamer)
  const input = typeof market === 'string' ? null : riskInputOf(draft, spot, market)
  const r = input && riskCurve(input, 2)
  const around = r && exp && spot !== undefined ? chanceStrikes(exp, spot, r.breakevens) : []
  useQuoteSubs([streamer, ...around.flatMap((s) => [s.callStreamer, s.putStreamer])])
  if (!input || !r || typeof market === 'string') return null
  const chance = exp && spot !== undefined ? chanceOf(zonesOf(input, r.breakevens), exp, spot, fresh) : undefined
  const limit = (v?: number | null) => (v === null ? 'No limit' : v === undefined ? '–' : money(Math.abs(v), 0))
  const theta = thetaOf(draft, market.multiplier, fresh)
  const figures: [string, string][] = [
    ['Most you make', limit(r.maxProfit)],
    ['Most you lose', limit(r.maxLoss)],
    ['Breakeven', r.breakevens.map((b) => px(b)).join(' and ') || '–'],
    ['Chance', chance === undefined ? '–' : `${Math.round(chance * 100)}%`],
    ['Theta', theta === undefined ? '–' : pnl(theta, 0)]
  ]
  let left = room
  return (
    <>
      {figures
        .filter(([k, v]) => (left -= Math.max(ems(k) * 12, ems(v.replace(/\d/g, '0')) * 13.5) + 24) >= 0)
        .map(([k, v]) => (
          <span key={k} className="barLines">
            <span className="barKey">{k}</span>
            <span className="barPrice">{v}</span>
          </span>
        ))}
    </>
  )
}

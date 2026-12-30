// The bar above the tabs, on every one of them: the symbol all follow, its
// price, the chart's interval and Trade. What is going on takes the place of
// what cannot be used meanwhile (lib/barTakes.ts, lib/connWords.ts); the bar's
// own height and place never change. The capsule is the system's. A finger can
// drag it too (lib/barDrag.ts); each of those has a button as well.
import type { SERIES_TYPES } from '@tasty-desk/charts'
import { easternDateOf } from '@tasty-desk/core/options'
import { isOption, nameOf } from '@tasty-desk/core/symbols'
import type { Instrument } from '@tasty-desk/core/types'
import { iOS } from 'one/ios'
import { Gestures, useGesture, type GestureControl } from 'one/gestures'
import * as UI from 'one/ui'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useMetrics } from '../lib/analytics'
import { along, barDrag } from '../lib/barDrag'
import { barFit } from '../lib/barFit'
import { barTrade } from '../lib/barTrade'
import { barTakes, firstTake, sayInBar } from '../lib/barTakes'
import { dayMonth } from '../lib/chain'
import { chartHere } from '../lib/chartHere'
import { conn } from '../lib/conn'
import { connWords, lastReady, type ConnWords } from '../lib/connWords'
import { instrumentOf, watchlists } from '../lib/data'
import { compact, dayChange, dir, ivPct, px } from '../lib/format'
import { ems, nameSize } from '../lib/gridFit'
import { haptic } from '../lib/haptics'
import { INTERVALS, setInterval, useInterval } from '../lib/intervals'
import { barSheet, openTicket } from '../lib/nav'
import { ticketPhase } from '../lib/orders'
import { useFresh, useQuote } from '../lib/quotes'
import { quoteSlots } from '../lib/slots'
import { selectSymbol, ticket, ui } from '../lib/state'
import { useStore } from '../lib/store'
import { useQuoteSubs } from '../lib/subs'
import { barText, pt, useTextScale } from '../lib/textScale'
import { envLabel } from '../lib/ticket'
import { EnvTag } from './bits'
import { Busy } from './Busy'
import { UNDO } from './SaidInBar'
import { useSize } from './size'
import './styles'
import { useDark } from './theme'

/** Points across, as in theme.css: the capsule's ends, the interval, Trade or what stands for it, and between any two. */
const BAR = { left: 18, right: 6, interval: 46, trade: 72, gap: 8 }

export function SymbolBar() {
  const take = useStore(barTakes, firstTake)
  const said = useStore(barTakes, (t) => t.alert)
  return (
    <div className={useDark() ? 'td bare symbolBar' : 'td td-light bare symbolBar'} data-testid="symbol-bar">
      {/* what was said gives way to a finger at once: it is the same bar, and the drag goes on */}
      {take && take !== said ? take : <Following said={said} />}
    </div>
  )
}

const neighbour = (n: number) => {
  const s = ui.get()
  const { lists } = watchlists.get()
  const list = lists.find((l) => l.name === s.watchlist) ?? lists[0]
  const it = along(list?.items ?? [], s.symbol.symbol, n)
  return it && it.symbol !== s.symbol.symbol ? instrumentOf(it) : undefined
}

function Following({ said }: { said?: ReactNode }) {
  const symbol = useStore(ui, (s) => s.symbol)
  const contract = useStore(ui, (s) => s.contract)
  const c = useStore(conn)
  const words = connWords(c, useStore(lastReady))
  const trade = barTrade(useStore(ticket), useStore(ticketPhase), { symbol, contract }, words.review)
  const box = useRef<HTMLDivElement | null>(null)
  const { w } = useSize(box)
  /** the one a drag is at: followed once the finger lifts */
  const [next, setNext] = useState<Instrument | undefined>()
  const away = c.state !== 'ready'
  // a symbol with neither bars nor a price yet: its ticket would open on nothing
  const priced = useFresh(symbol.streamerSymbol)
  const empty = useLoading() && !priced
  // Resume is longer than Trade, and larger text needs more
  const text = barText(useTextScale())
  const rest = w - BAR.left - BAR.right - BAR.interval - 2 * BAR.gap
  // A long contract with its date and the test-money tag needs 132 points.
  const contractName = isOption((next ?? symbol).instrumentType)
  const space = contractName && w ? Math.max(BAR.trade, rest - 132) : Infinity
  const tradeW = Math.min(words.review ? space : Infinity, Math.max(BAR.trade, Math.ceil(ems(trade.label) * 15 * text) + 18))
  // A phone with both review and change access needs the ticket button too.
  // Its note takes the place of the day's change, leaving room for the SIM tag.
  const access = words.review ? undefined : words.access
  const readOnly = access === 'Read only'
  const lines = access === 'Cancel & approve' ? ['Cancel &', 'approve'] : [access ?? '']
  const size = Math.max(11, Math.min(...lines.map((line) => nameSize(line, space - 8, 13 * text))))
  const width = Math.ceil(Math.max(...lines.map(ems)) * size) + 8
  const lock = readOnly && rest - width - 24 >= 160
  const note = access ? width + (lock ? 24 : 0) : 0
  const end = words.noTicket ? note : tradeW
  const until = useRef(0)
  until.current = w - BAR.right - (said ? UNDO + BAR.gap : (words.noTicket ? 0 : tradeW + BAR.gap) + (away ? 0 : BAR.interval))
  const gesture = useGesture(
    useMemo(() => {
      const now: { control?: GestureControl; next?: Instrument } = {}
      const drag = barDrag(() => until.current, {
        claim() {
          sayInBar(null)
          now.control?.activate()
        },
        step(n) {
          haptic.select()
          setNext((now.next = neighbour(n)))
        },
        pull() {
          haptic.tap('soft')
          barSheet.set('details')
        },
        done(kept) {
          if (kept && now.next) selectSymbol(now.next)
          now.next = undefined
          setNext(undefined)
        }
      })
      const pointers: NonNullable<Parameters<typeof Gestures.pan>[0]>['onPointers'] = (e, control) => {
        now.control = control
        const p = e.changed[0]
        if (e.phase === 'down') drag.down(p.x, p.y)
        else if (e.phase === 'move') drag.moved(p.x, p.y)
        else {
          drag.up(e.phase === 'up')
          control.end()
        }
      }
      return Gestures.pan({ manualActivation: true, cancelsWhenOutside: false, onPointers: pointers, onPointersBeforeStart: pointers })
    }, [])
  )
  return (
    <div ref={(el: HTMLDivElement | null) => {
      box.current = el
      return gesture(el)
    }} className="barRow" style={{ padding: `0 ${BAR.right}px 0 ${BAR.left}px`, gap: BAR.gap }}>
      {said ?? (
        <>
          <Quote inst={next ?? symbol} words={next && !words.review ? {} : words} room={rest - end} />
          {away ? (
            <span className="barQuiet" style={{ width: BAR.interval }} data-testid="conn-sign">
              {words.busy ? <Busy /> : <Sign name="wifi.slash" size={15} />}
            </span>
          ) : (
            <IntervalButton symbol={symbol.symbol} />
          )}
          {access ? (
            <span className="barQuiet" style={{ width: note, fontSize: size }} aria-label={access} data-testid={readOnly ? 'bar-read-only' : 'bar-access'}>
              {lock ? <Sign name="lock.fill" size={12} /> : null}
              {lines.length === 1 ? access : (
                <span className="col" style={{ textAlign: 'center', lineHeight: 1.1 }}>
                  {lines.map((line) => <span key={line}>{line}</span>)}
                </span>
              )}
            </span>
          ) : null}
          {words.noTicket ? null : (
            <button type="button" className="barTrade" style={{ width: tradeW, fontSize: words.review ? nameSize(trade.label, tradeW - 12, 15 * text) : undefined }} disabled={away || empty} aria-label={trade.says} data-testid="bar-trade" onClick={openTicket}>
              {trade.label}
            </button>
          )}
        </>
      )}
    </div>
  )
}

const Sign = ({ name, size }: { name: 'lock.fill' | 'wifi.slash'; size: number }) => (
  <iOS.Image systemName={name} swiftStyle={{ fontSize: size, width: size + 7, height: size + 4, foregroundStyle: useDark() ? '#9a9a9e' : '#66666a' }} />
)

/** The symbol over its price, and more of the quote beside them where the bar is long. */
function Quote({ inst, words: { trouble, short = [], review, access }, room }: { inst: Instrument; words: ConnWords; room: number }) {
  const q = useQuote(inst.streamerSymbol)
  const fresh = useFresh(inst.streamerSymbol)
  useQuoteSubs([inst.streamerSymbol])
  const text = barText(useTextScale())
  const { last, percent } = quoteSlots(q)
  const name = nameOf(inst.symbol, inst.instrumentType)
  // that orders are not real money is said here, on every tab, and nowhere else but on the chart and in the ticket
  const env = useStore(conn, (c) => c.status?.env)
  const tag = env && env !== 'production' ? env : undefined
  // The contract may already need two lines, and a quote warning must stay visible.
  const limit = review && access
  const third = limit && (!!trouble || isOption(inst.instrumentType))
  const message = trouble || (!third && limit)
  const lines = message ? [message, ...short] : [`${last.widest} ${percent.widest}`, last.widest, '']
  const fit = barFit({ name, then: message ? last.text : undefined, lines, tags: tag && (tag === 'sandbox' ? [envLabel(tag), 'TEST'] : [envLabel(tag)]), room: room > 0 ? room : Infinity, text: third ? 0.9 : text })
  const free = room - Math.max(fit.width, third ? ems(limit) * 11 : 0)
  const said = [name, last.text, trouble ?? percent.text, tag && envLabel(tag), limit].filter(Boolean).join(', ')
  const sign = tag ? <EnvTag env={tag} label={fit.tag} size={fit.size.tag} testID="bar-env" /> : null
  return (
    <button type="button" className="barSymbol" onClick={() => barSheet.set('find')} aria-label={`${said}. Change symbol`} data-testid="symbol-strip">
      <span className="barLines">
        <span className="barTop">
          <span className="barName" style={{ fontSize: fit.size.title }}>
            {fit.title}
          </span>
          {fit.up ? sign : null}
        </span>
        <span className="barTop">
          {fit.up ? null : sign}
          <span className={message ? 'barPrice muted' : 'barPrice'} style={{ fontSize: fit.size.line }}>
            {fit.date ? <span className="muted">{fit.date}</span> : null}
            {message ? <span data-testid={trouble ? 'conn-label' : 'bar-access'}>{lines[fit.line]}</span> : null}
            {!message && fit.line < 2 ? <span className={fresh ? '' : 'stale'}>{last.text}</span> : null}
            {!message && fit.line < 1 ? <span className={fresh ? dir(dayChange(q)) : 'stale'}>{percent.text}</span> : null}
          </span>
        </span>
        {third ? <span className="muted" style={{ fontSize: 11, lineHeight: 1.1 }} data-testid="bar-access">{limit}</span> : null}
      </span>
      {!trouble && free > 60 ? <More inst={inst} room={free / text} /> : null}
    </button>
  )
}

/** Points before each, as in theme.css. */
const MORE = 18

/** What fits of it, the last ones left out first. */
function More({ inst, room }: { inst: Instrument; room: number }) {
  const q = useQuote(inst.streamerSymbol)
  const fresh = useFresh(inst.streamerSymbol)
  const earnings = useMetrics(inst.symbol)?.earnings?.date?.slice(0, 10)
  const [bid, ask] = [px(q?.bid), px(q?.ask)]
  const cells: [string, string | false | undefined | ''][] = [
    ['Range', q?.low != null && q.high != null && `${px(q.low)} to ${px(q.high)}`],
    ['Volume', compact(q?.volume)],
    // not every symbol has these
    ['Volatility', q?.iv != null && ivPct(q.iv)],
    ['Next earnings', earnings && earnings >= easternDateOf(Date.now()) && dayMonth(earnings)]
  ]
  // the two are one figure: neither without the other
  let left = room - Math.max(ems(`Bid ${bid}`), ems(`Ask ${ask}`)) * 12 - 5 - MORE
  if (left < 0) return null
  return (
    <>
      <span className="barPair">
        <span className="barLines">
          <span className="barPrice muted">Bid</span>
          <span className="barPrice muted">Ask</span>
        </span>
        <span className="barLines">
          <span className={fresh ? 'barPrice' : 'barPrice stale'}>{bid}</span>
          <span className={fresh ? 'barPrice' : 'barPrice stale'}>{ask}</span>
        </span>
      </span>
      {cells
        .filter((c): c is [string, string] => {
          const [k, v] = c
          if (!v) return false
          left -= Math.max(ems(k) * 12, ems(v) * 13.5) + MORE
          return left >= 0
        })
        .map(([k, v]) => (
          <span key={k} className="barLines">
            <span className="barKey">{k}</span>
            <span className={fresh ? 'barPrice' : 'barPrice stale'}>{v}</span>
          </span>
        ))}
    </>
  )
}

/** The chart waits for this symbol's bars. */
const useLoading = () => useLong(useStore(chartHere, (c) => !!c?.loading))

/** Bars that come at once show no spinner. */
function useLong(on: boolean) {
  const [long, setLong] = useState(false)
  useEffect(() => {
    if (!on) return setLong(false)
    const t = setTimeout(() => setLong(true), 300)
    return () => clearTimeout(t)
  }, [on])
  return long
}

function IntervalButton({ symbol }: { symbol: string }) {
  const interval = useInterval(symbol)
  const chart = useStore(chartHere)
  const waiting = useLoading()
  return (
    <UI.Menu.Root>
      <UI.Menu.Trigger className="barInterval" style={{ width: BAR.interval, fontSize: pt(15) }} aria-label={`Interval ${interval}`} data-testid="bar-interval">
        {waiting ? <Busy /> : interval}
      </UI.Menu.Trigger>
      {/* eleven lines is all that fits over the bar on a Duo */}
      <UI.Menu.Popup>
        <UI.Menu.RadioGroup
          value={interval}
          onValueChange={(id: string) => {
            haptic.select()
            setInterval(symbol, id as (typeof INTERVALS)[number]['id'])
          }}
        >
          {INTERVALS.map((i) => (
            <UI.Menu.RadioItem key={i.id} value={i.id}>
              {i.id}
            </UI.Menu.RadioItem>
          ))}
        </UI.Menu.RadioGroup>
        {chart ? (
          <UI.Menu.SubmenuRoot>
            <UI.Menu.SubmenuTrigger>Style and scale</UI.Menu.SubmenuTrigger>
            <UI.Menu.Popup>
              <UI.Menu.RadioGroup value={chart.seriesType} onValueChange={(t: string) => chart.setSeriesType(t as (typeof SERIES_TYPES)[number])}>
                {chart.seriesTypes.map((t) => (
                  <UI.Menu.RadioItem key={t.id} value={t.id}>
                    {t.label}
                  </UI.Menu.RadioItem>
                ))}
              </UI.Menu.RadioGroup>
              <UI.Menu.CheckboxItem checked={chart.autoScale} onCheckedChange={chart.setAutoScale}>
                Automatic scale
              </UI.Menu.CheckboxItem>
            </UI.Menu.Popup>
          </UI.Menu.SubmenuRoot>
        ) : null}
        <UI.Menu.Item onClick={() => ui.set((s) => ({ ...s, tab: 'chart', chartFullscreen: true }))}>Full screen</UI.Menu.Item>
      </UI.Menu.Popup>
    </UI.Menu.Root>
  )
}

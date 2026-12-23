import { useEffect, useMemo, useRef, useState } from 'react'
import { commonMultiplier, midNet, naturalNet, premiumDollars } from '@tasty-desk/core/pricing'
import { easternDateOf, expirationKey, daysBetween, impliedForward, probAbove, probabilityOfProfit, sameExpiration, STRATEGIES, strategyName, strategyRisk, strikeIndex, strikesAround, yearsToExpiry, type Bound, type LegMark, type StrategyKind, type StrategyLeg } from '@shared/options'
import { quoteMid, roundToTick, tickFor } from '@shared/orders'
import type { ChainExpiration, ChainStrike, Instrument, LinkColor, OptionChain } from '@shared/types'
import { tasty } from '../../api'
import { ActButton } from '../../components/ActButton'
import { Icon, Seg } from '../../components/common'
import { SideScroll } from '../../components/SideScroll'
import { fmtExact, fmtMoney, fmtPrice } from '../../format'
import { getLiveIv, getLiveQuote, getQuote, useQuoteSubscriptions, useThrottledQuotes } from '../../store/quotes'
import { defaultFar, farExpirations, legKey, legsOf, liveT, NEEDS_RIGHT, PAIR, place, usualDelta, usualSide, whole, widthPoints, type BuilderChoice, type Placement } from './builder'
import { shortDate } from './OptionsHeader'
import { PayoffChart } from './PayoffChart'
import { useExpirationScan, useSettled } from './scan'
import './options.css'

/** The diagonal has two strikes to choose; it is left to the chain itself. */
const KINDS = STRATEGIES.filter((s) => s.kind !== 'diagonal')
const PRESETS = [10, 16, 20, 30, 40, 50]
/** In listed strikes, so it suits a $2.50 grid and a 25-point one alike. */
const DEFAULT_WIDTH: Partial<Record<StrategyKind, number>> = { vertical: 2, strangle: 4, ironCondor: 4, butterfly: 4 }
const START: BuilderChoice = { kind: 'vertical', side: 'sell', right: 'put', by: 'delta', delta: usualDelta('vertical', 'sell'), width: DEFAULT_WIDTH.vertical!, wing: 2 }
const NONE: StrategyLeg[] = []
const MAX_QTY = 9999

export interface StrategyBuilderProps {
  chain: OptionChain
  exp: ChainExpiration
  /** streamer symbol of what the options settle into (a future for futures options) */
  spotSym: string | undefined
  link: LinkColor
  /** a strike clicked in the chain; `n` changes on every click */
  anchor?: { strike: number; n: number }
  /** the legs to mark in the chain ([] when there are none) */
  onLegs: (legs: LegMark[]) => void
  /** the last choice, kept by the panel while no chain is loaded or the builder is closed */
  last: { current: BuilderChoice | undefined }
  onClose: () => void
}

function Stepper({ label, value, note, onStep, canStep = true }: { label: string; value: string; note?: string; onStep: (d: 1 | -1) => void; canStep?: boolean }) {
  return (
    <div className="sb-field">
      <span>{label}</span>
      <div className="sb-step">
        <button disabled={!canStep} onClick={() => onStep(-1)} aria-label={`${label} down`}>
          <Icon name="minus" size={10} />
        </button>
        <b>{value}</b>
        <button disabled={!canStep} onClick={() => onStep(1)} aria-label={`${label} up`}>
          <Icon name="plus" size={10} />
        </button>
        {note && <em>{note}</em>}
      </div>
    </div>
  )
}

/** A whole number typed freely. What it is worth is up to `whole`; a wrong one stays on screen, marked. */
function NumberField({ label, text, min, max, onText }: { label: string; text: string; min: number; max: number; onText: (text: string) => void }) {
  return (
    <input
      className="num"
      inputMode="numeric"
      aria-label={label}
      aria-invalid={whole(text, min, max) === undefined}
      value={text}
      onFocus={(e) => e.target.select()}
      onChange={(e) => onText(e.target.value)}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
        e.preventDefault()
        onText(String(Math.min(max, Math.max(min, Math.round(Number(text) || 0) + (e.key === 'ArrowUp' ? 1 : -1)))))
      }}
    />
  )
}

/** Builds a strategy from the chain, shows what it can make and lose, and stages it in the linked ticket. Never sends. */
export function StrategyBuilder({ chain, exp, spotSym, link, anchor, onLegs, last, onClose }: StrategyBuilderProps) {
  // The kind and widths carry over to the next chain; a strike or a date belongs to the one it was picked in.
  const [c, setC] = useState<BuilderChoice>(() => ({ ...(last.current ?? START), strike: undefined, farKey: undefined }))
  last.current = c
  const [qtyText, setQtyText] = useState('1')
  const qty = whole(qtyText, 1, MAX_QTY)
  const [deltaText, setDeltaText] = useState(() => String(c.delta))
  const [at, setAt] = useState<'mid' | 'natural'>('mid')
  const [again, setAgain] = useState(0)
  const [staged, setStaged] = useState<{ id: string; key: string; at: string; state: 'sent' | 'taken' | 'lost' }>()
  const set = (p: Partial<BuilderChoice>) => {
    setC((x) => ({ ...x, ...p }))
    if (p.delta !== undefined) setDeltaText(String(p.delta))
  }

  useEffect(() => {
    if (anchor) set({ by: 'strike', strike: anchor.strike })
  }, [anchor])

  // ---- strikes: placed once, then kept until a choice changes
  const scan = useExpirationScan(exp)
  const spot = quoteMid(getQuote(spotSym)) ?? exp.spot
  const scanned = useMemo(() => new Map(scan?.rows.map((r) => [r.strike, r])), [scan])
  const placeKey = [exp.strikes[0]?.call, expirationKey(exp), c.kind, NEEDS_RIGHT.has(c.kind) ? c.right : '', c.by, c.by === 'delta' ? c.delta : (c.strike ?? 'atm'), again].join(' ')
  const placed = useRef<{ key: string; at: Placement } | null>(null)
  if (placed.current?.key !== placeKey) {
    placed.current = null
    // By delta waits for the whole expiration: from the strikes on screen alone, "16 delta" would be the edge of the window.
    const p = c.by === 'delta' && !scan ? undefined : place(c, exp, spot, (k, right) => getLiveQuote(symbolAt(exp, k, right))?.delta ?? scanned.get(k)?.[right].delta)
    if (p) placed.current = { key: placeKey, at: p }
  }
  const placement = placed.current?.at
  const gaveUp = useSettled(placeKey, 10_000)

  // ---- legs
  const needsFar = c.kind === 'calendar'
  const fars = useMemo(() => (needsFar ? farExpirations(chain.expirations, exp) : []), [needsFar, chain, exp])
  const far = needsFar ? (fars.find((e) => expirationKey(e) === c.farKey) ?? defaultFar(chain.expirations, exp, placement?.strike)) : undefined
  const built = useMemo(
    () => (placement ? legsOf(c, placement, exp, far) : undefined),
    [placement, c.kind, c.side, c.right, c.width, c.wing, exp, far]
  )
  const legs = built && 'legs' in built ? built.legs : NONE
  const error = built && 'error' in built ? built.error : needsFar && !fars.length ? 'No later expiration on the same underlying' : undefined

  const onLegsRef = useRef(onLegs)
  onLegsRef.current = onLegs
  useEffect(() => {
    onLegsRef.current(legs.map((l) => ({ expKey: legKey(l), strike: l.strike, right: l.right, side: l.side, ratio: l.ratio })))
  }, [legs])
  useEffect(() => () => onLegsRef.current([]), [])

  // ---- price: only live, two-sided quotes, on the tick the ticket will use
  const syms = useMemo(() => legs.map((l) => l.streamerSymbol), [legs])
  useQuoteSubscriptions(syms)
  const quotes = legs.map((l) => getLiveQuote(l.streamerSymbol))
  const apiLegs = legs.map((l) => ({ action: l.side === 'buy' ? ('Buy to Open' as const) : ('Sell to Open' as const), quantity: l.ratio }))
  const priced = legs.length ? (at === 'mid' ? midNet(apiLegs, quotes) : naturalNet(apiLegs, quotes)) : undefined
  const tickSizes = exp.tickSizes ?? chain.tickSizes
  const price = priced && roundToTick(priced.magnitude, tickFor({ tickSizes }, priced.magnitude))
  const net = price === undefined ? undefined : priced!.effect === 'Credit' ? -price : price

  const futureOption = chain.instrumentType === 'Future Option'
  // A futures contract's point value is never assumed.
  const multOf = (e: ChainExpiration | undefined) => e?.multiplier ?? (futureOption ? undefined : chain.sharesPerContract)
  const common = commonMultiplier(far ? [multOf(exp), multOf(far)] : [multOf(exp)])
  const mult = 'multiplier' in common ? common.multiplier : undefined
  const money = (points: number) => (mult === undefined ? `${fmtPrice(points)} pts` : qty === undefined ? '—' : fmtMoney(premiumDollars(points, qty, mult)))

  // ---- what it can make and lose. Every figure, the price included, is worked out in this render from the quotes of this moment.
  const together = legs.length > 0 && sameExpiration(legs)
  const risk = net === undefined ? undefined : strategyRisk(legs, net, chain.american)
  // The probability needs the strikes around each breakeven and at the money, so those stream too; the scan stands in until they arrive.
  const atm = together && spot !== undefined ? exp.strikes[strikeIndex(exp.strikes, spot)] : undefined
  const edges = together ? (risk?.breakevens?.flatMap((b) => strikesAround(exp.strikes, b) ?? []) ?? []) : []
  const around = [...new Set([...(atm ? [atm] : []), ...edges].flatMap((s) => [s.callStreamer, s.putStreamer]))]
  useQuoteSubscriptions(around)
  useThrottledQuotes([...(spotSym ? [spotSym] : []), ...syms, ...around], 250)
  const now = Date.now()
  const outlook = {
    strikes: exp.strikes,
    forward: atm && impliedForward(atm.strike, getLiveQuote(atm.callStreamer), getLiveQuote(atm.putStreamer), spot),
    t: yearsToExpiry(exp.date, exp.settlement, now),
    now,
    iv: (s: ChainStrike) => {
      const call = getLiveIv(s.callStreamer)
      const put = getLiveIv(s.putStreamer)
      if (call !== undefined || put !== undefined) return { call, put, at: now }
      const r = scanned.get(s.strike)
      return r && scan ? { call: r.call.iv, put: r.put.iv, at: scan.at } : undefined
    }
  }
  const pop = net === undefined || !together ? undefined : probabilityOfProfit(legs, net, (x) => probAbove(outlook, x))
  const range = spot !== undefined && exp.iv ? spot * exp.iv * Math.sqrt(liveT(exp)) : (exp.expectedMove ?? 0)

  const today = easternDateOf(Date.now())
  const name = strategyName(c.kind, c.side, c.right)
  const waiting = c.by === 'delta' ? (gaveUp ? 'No deltas for this expiration. Place it by strike instead.' : 'Reading deltas…') : 'Waiting for the underlying price…'
  const pts = widthPoints(c.kind, legs)
  const ptsNote = (p: number | undefined) => (p === undefined ? undefined : `${Number(p.toFixed(4))} pts`)
  const wide = c.kind === 'vertical' || c.kind === 'butterfly' || (PAIR.has(c.kind) && c.by === 'strike')
  const stepWidth = (field: 'width' | 'wing') => (d: 1 | -1) => set({ [field]: Math.max(1, c[field] + d) })
  const idx = placement ? strikeIndex(exp.strikes, placement.strike) : -1

  const badInput =
    c.by === 'delta' && whole(deltaText, 1, 99) === undefined ? 'Delta must be a whole number from 1 to 99.' : qty === undefined ? `Quantity must be a whole number from 1 to ${MAX_QTY.toLocaleString('en-US')}.` : undefined

  const pickKind = (kind: StrategyKind) => {
    setStaged(undefined)
    // Each kind opens on the side it is usually traded; the last one's side means nothing here.
    const side = usualSide(kind)
    set({ kind, side, delta: usualDelta(kind, side), width: DEFAULT_WIDTH[kind] ?? c.width })
  }
  const stage = () => {
    if (!legs.length || badInput || qty === undefined) return
    const id = crypto.randomUUID()
    const instrument = (l: StrategyLeg): Instrument => {
      const e = far && legKey(l) === expirationKey(far) ? far : exp
      return { symbol: l.symbol, streamerSymbol: l.streamerSymbol, instrumentType: chain.instrumentType, underlying: e.underlying ?? chain.underlying, tickSizes: e.tickSizes ?? chain.tickSizes, multiplier: multOf(e) }
    }
    tasty.stage({ id, color: link, replace: true, legs: legs.map((l) => ({ instrument: instrument(l), side: l.side, ratio: l.ratio * qty })), price, priceEffect: priced?.effect })
    setStaged({ id, key: stageKey, at: price === undefined ? 'without a price' : `at ${fmtExact(price)} ${priced!.effect.toLowerCase()}`, state: 'sent' })
  }
  // Any choice that would stage something else ends the confirmation; the price in it is the one staged.
  const stageKey = `${syms.join()} ${legs.map((l) => l.side + l.ratio).join()} ${qty} ${at} ${link}`
  useEffect(() => tasty.on('stageTaken', (id) => setStaged((s) => (s?.id === id ? { ...s, state: 'taken' } : s))), [])
  useEffect(() => {
    if (!staged) return
    const t = setTimeout(() => setStaged((s) => (s?.id === staged.id && s.state === 'sent' ? { ...s, state: 'lost' } : s)), 1000)
    return () => clearTimeout(t)
  }, [staged?.id])
  const sent = legs.length && staged?.key === stageKey ? staged : undefined
  const warning =
    badInput ??
    (sent?.state === 'lost' ? `${link === 'none' ? 'No unlinked ticket is open in this window' : `No open ticket is linked to ${link}`}. Open or link one, then stage it again.` : undefined)

  return (
    <section className="sb" aria-label="Strategy builder">
      <div className="sb-tabs">
        <SideScroll role="tablist" chosen={c.kind}>
          {KINDS.map((k) => (
            <button key={k.kind} role="tab" aria-selected={k.kind === c.kind} className={k.kind === c.kind ? 'on' : ''} onClick={() => pickKind(k.kind)}>
              {k.label}
            </button>
          ))}
        </SideScroll>
        <button className="icon" onClick={onClose} aria-label="Close strategy builder" title="Close">
          <Icon name="close" />
        </button>
      </div>

      <div className="sb-controls">
        <Seg value={c.side} onChange={(side) => set({ side, delta: usualDelta(c.kind, side) })} options={[{ v: 'buy', label: 'Buy' }, { v: 'sell', label: 'Sell' }]} />
        {NEEDS_RIGHT.has(c.kind) && <Seg value={c.right} onChange={(right) => set({ right })} options={[{ v: 'call', label: 'Call' }, { v: 'put', label: 'Put' }]} />}
        <div className="sb-field">
          <span>Place by</span>
          <Seg value={c.by} onChange={(by) => set({ by, strike: by === 'strike' ? placement?.strike : c.strike })} options={[{ v: 'delta', label: 'Delta' }, { v: 'strike', label: 'Strike' }]} />
        </div>
        {c.by === 'delta' ? (
          <div className="sb-field">
            <span>{PAIR.has(c.kind) ? 'Δ each side' : 'Δ'}</span>
            <NumberField
              label="Delta"
              text={deltaText}
              min={1}
              max={99}
              onText={(text) => {
                const delta = whole(text, 1, 99)
                if (delta !== undefined) set({ delta })
                setDeltaText(text)
              }}
            />
            <div className="seg sb-presets">
              {PRESETS.map((d) => (
                <button key={d} className={d === c.delta ? 'on' : ''} title={d === c.delta ? 'Pick the strikes again at the current deltas' : undefined} onClick={() => (set({ delta: d }), d === c.delta && setAgain((n) => n + 1))}>
                  {d}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <>
            <Stepper label={c.kind === 'single' || c.kind === 'vertical' || c.kind === 'straddle' || c.kind === 'calendar' ? 'Strike' : 'Center'} value={placement ? String(placement.strike) : '—'} canStep={idx >= 0} onStep={(d) => set({ strike: exp.strikes[Math.min(exp.strikes.length - 1, Math.max(0, idx + d))].strike })} />
            <button className="small" onClick={() => (set({ strike: undefined }), setAgain((n) => n + 1))} title="Move to the strike at the money">
              ATM
            </button>
          </>
        )}
        {wide && <Stepper label={c.kind === 'vertical' ? 'Width' : c.kind === 'butterfly' ? 'Wings' : 'Offset'} value={String(c.width)} note={ptsNote(pts.width)} onStep={stepWidth('width')} />}
        {c.kind === 'ironCondor' && <Stepper label="Wings" value={String(c.wing)} note={ptsNote(pts.wing)} onStep={stepWidth('wing')} />}
        {needsFar && far && (
          <label className="sb-field">
            <span>Far leg</span>
            <select value={expirationKey(far)} onChange={(e) => set({ farKey: e.target.value })}>
              {fars.map((e) => (
                <option key={expirationKey(e)} value={expirationKey(e)}>
                  {`${shortDate(e.date, today)} · ${daysBetween(today, e.date)}d${e.root && e.root !== chain.underlying ? ` · ${e.root}` : ''}`}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="sb-field">
          <span>Qty</span>
          <NumberField label="Quantity" text={qtyText} min={1} max={MAX_QTY} onText={setQtyText} />
        </label>
      </div>

      <div className="sb-body">
        <div className="sb-legs">
          <h3>
            {name}
            <span>
              {chain.underlying} {shortDate(exp.date, today)}
              {far ? ` / ${shortDate(far.date, today)}` : ''}
            </span>
          </h3>
          {error || !legs.length ? (
            <div className={`sb-msg${error || gaveUp ? ' warn' : ''}`}>{error ?? waiting}</div>
          ) : (
            <table className="grid tight">
              <thead>
                <tr>
                  <th className="num">Qty</th>
                  <th>Contract</th>
                  <th className="num">Δ</th>
                  <th className="num">Bid × Ask</th>
                </tr>
              </thead>
              <tbody>
                {legs.map((l, i) => (
                  <tr key={l.symbol}>
                    <td className={`num ${l.side === 'buy' ? 'up' : 'down'}`}>
                      {qty === undefined ? '—' : `${l.side === 'buy' ? '+' : '−'}${l.ratio * qty}`}
                    </td>
                    <td>
                      {needsFar && <span className="muted">{shortDate(l.expiration, today)}</span>}{' '}
                      <b>{l.strike}</b>{'\u00a0'}{l.right === 'call' ? 'Call' : 'Put'}
                    </td>
                    <td className="num muted">{fmtDelta(quotes[i]?.delta)}</td>
                    <td className="num">
                      {fmtPrice(quotes[i]?.bid)} × {fmtPrice(quotes[i]?.ask)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="sb-risk">
          <div className="sb-price">
            <Seg value={at} onChange={setAt} options={[{ v: 'mid', label: 'Mid' }, { v: 'natural', label: 'Natural' }]} />
            <b>{price === undefined ? '—' : fmtExact(price)}</b>
            {priced && <span>{priced.effect.toLowerCase()}</span>}
            {price !== undefined && <span className="sb-total">{money(price)}</span>}
          </div>
          <dl className="sb-figs">
            <Figure label="Max profit" bound={risk?.maxProfit} money={money} />
            <Figure label="Max loss" bound={risk?.maxLoss} money={money} />
            <div>
              <dt>{risk?.breakevens && risk.breakevens.length > 1 ? 'Breakevens' : 'Breakeven'}</dt>
              <dd title={risk?.why}>
                {!risk ? '—' : risk.breakevens === undefined ? <i>Not defined</i> : risk.breakevens.length ? risk.breakevens.map((b) => fmtPrice(b)).join(' / ') : <i>None</i>}
              </dd>
            </div>
            <div>
              <dt>Prob. of profit</dt>
              <dd title={risk?.why ?? (risk && pop === undefined ? 'No current implied volatility at the strikes around the breakeven' : 'Chance of any profit at expiration, before fees, from the implied volatility around the breakeven now')}>
                {!risk ? '—' : !together ? <i>Not defined</i> : pop === undefined ? (gaveUp ? <i>Not available</i> : '…') : `${(pop * 100).toFixed(0)}%`}
              </dd>
            </div>
          </dl>
        </div>

        <div className="sb-plot">
          {together && net !== undefined && risk?.breakevens ? (
            <PayoffChart legs={legs} net={net} breakevens={risk.breakevens} spot={spot} range={range} money={money} />
          ) : legs.length && !together ? (
            <p className="sb-why">The legs expire on different dates. What this makes depends on the later option's volatility when the first one expires, so there is no profit line to draw.{c.side === 'buy' && !chain.american && ' These options may not be exercisable early, so the loss can be more than the debit.'}</p>
          ) : null}
        </div>
      </div>

      <div className="sb-foot">
        <span className={`sb-note${warning ? ' warn' : ''}`} role="status">
          {warning ??
            (sent
              ? sent.state === 'taken'
                ? `Staged ${sent.at}. Review and confirm it in the ticket.`
                : 'Staging…'
              : legs.length && price === undefined
                ? 'A leg has no two-sided quote. Set the price in the ticket.'
                : mult === undefined && legs.length
                  ? 'The contract multiplier is not known, so figures are in points.'
                  : 'At expiration, before fees. Staging fills the ticket and sends nothing.')}
        </span>
        <ActButton className="primary" disabled={!legs.length || !!badInput} terms={stageKey} onAct={stage}>
          {legs.length > 1 ? `Stage ${legs.length}-leg ticket` : 'Stage ticket'}
        </ActButton>
      </div>
    </section>
  )
}

function Figure({ label, bound, money }: { label: string; bound: Bound | undefined; money: (points: number) => string }) {
  const text = !bound ? '—' : bound.kind === 'amount' ? money(bound.points) : bound.kind === 'unlimited' ? 'Unlimited' : bound.kind === 'none' ? <i>None</i> : <i>Not defined</i>
  return (
    <div>
      <dt>{label}</dt>
      <dd title={bound && 'why' in bound ? bound.why : undefined}>{text}</dd>
    </div>
  )
}

/** Two decimals, never "-0.00". */
const fmtDelta = (d: number | undefined) => (d === undefined ? '—' : (Math.round(d * 100) / 100 + 0).toFixed(2))

function symbolAt(exp: ChainExpiration, strike: number, right: 'call' | 'put'): string | undefined {
  const s = exp.strikes[strikeIndex(exp.strikes, strike)]
  return right === 'call' ? s?.callStreamer : s?.putStreamer
}

// The followed symbol's quote in full, from a pull on the bar: a low sheet, so
// the chart above stays live.
import { easternDateOf } from '@tasty-desk/core/options'
import { isOption, nameOf, underlyingSymbol } from '@tasty-desk/core/symbols'
import type { Instrument, OptionChain } from '@tasty-desk/core/types'
import * as UI from 'one/ui'
import { useEffect, useMemo, useState } from 'react'
import { selection, useActivity, useMetrics } from '../lib/analytics'
import { call, conn } from '../lib/conn'
import { connWords, lastReady } from '../lib/connWords'
import { dayChange, dir } from '../lib/format'
import { dayRange, quoteDetails, shownExpiration, type Detail } from '../lib/quoteDetails'
import { useFresh, useQuote } from '../lib/quotes'
import { recentSymbols } from '../lib/recentSymbols'
import { quoteSlots } from '../lib/slots'
import { useStore } from '../lib/store'
import { pt, useTextScale } from '../lib/textScale'
import { SheetBody } from './SheetBody'

const HEIGHT = 330

export function QuoteDetails({ inst, open, onClose }: { inst: Instrument; open: boolean; onClose: () => void }) {
  // grown text needs more than the low sheet has
  const snaps = useTextScale() > 1.1 ? [HEIGHT, 1] : [HEIGHT]
  return (
    <UI.Sheet.Root open={open} modal={false} snapPoints={snaps} defaultSnapPoint={HEIGHT} onOpenChange={(o) => !o && onClose()}>
      <UI.Sheet.Viewport>
        <UI.Sheet.Popup>
          <SheetBody tall open={open} testID="quote-details" style={{ flex: 1, minHeight: 0, backgroundColor: 'transparent' }}>
            {open ? <Details key={inst.symbol} inst={inst} /> : null}
          </SheetBody>
        </UI.Sheet.Popup>
      </UI.Sheet.Viewport>
    </UI.Sheet.Root>
  )
}

/** What the server knows by `name`, asked once while it is on screen. */
function useAsked<T>(name: string | undefined, ask: (name: string) => Promise<T>): T | undefined | null {
  const online = useStore(conn, (s) => s.state === 'ready')
  const [got, setGot] = useState<{ name: string; value: T | null } | null>(null)
  useEffect(() => {
    if (!name || !online) return
    let alive = true
    ask(name)
      .then((value) => alive && setGot({ name, value }))
      .catch(() => alive && setGot({ name, value: null }))
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, online])
  return got && got.name === name ? got.value : undefined
}

function Details({ inst }: { inst: Instrument }) {
  const q = useQuote(inst.streamerSymbol)
  const fresh = useFresh(inst.streamerSymbol)
  const text = useTextScale()
  const und = isOption(inst.instrumentType) ? (inst.underlying ?? underlyingSymbol(inst.symbol)) : inst.symbol
  const future = inst.instrumentType === 'Future' || inst.instrumentType === 'Future Option'
  const metrics = useMetrics(future ? undefined : und)
  const chain = useAsked<OptionChain>(und, () => call('chain.get', { underlying: { symbol: und, instrumentType: future ? 'Future' : 'Equity', streamerSymbol: isOption(inst.instrumentType) ? und : inst.streamerSymbol } }))
  const picked = useStore(selection, (s) => s[und]?.expiry)
  const exp = useMemo(() => (chain ? shownExpiration(chain, picked) : undefined), [chain, picked])
  const activity = useActivity(exp)
  // a contract is named after what it is on
  const known = useStore(recentSymbols, (rows) => (und === inst.symbol ? inst.description : undefined) ?? rows.find((r) => r.symbol === und)?.description)
  const found = useAsked(known ? undefined : und, async (query) => (await call('symbols.search', { query })).find((r) => r.symbol === query)?.description)
  const company = known ?? found
  const cells = quoteDetails(q, future ? null : metrics, chain === null || (chain && !exp) ? null : activity, easternDateOf(Date.now()))
  const { last, percent } = quoteSlots(q)
  const { trouble } = connWords(useStore(conn), useStore(lastReady))
  const range = dayRange(q)
  const across = text > 1.3 ? 2 : 3
  return (
    <div className="col scroll grow">
      <div className="quoteHead">
        <UI.Sheet.Title style={{ margin: 0, padding: 0, display: 'flex' }}>
          <span className="quoteName">{nameOf(inst.symbol, inst.instrumentType)}</span>
        </UI.Sheet.Title>
        <span className="grow" />
        <span className={fresh ? 'quoteLast' : 'quoteLast stale'}>{last.text}</span>
        <span className={fresh ? dir(dayChange(q)) : 'stale'} style={{ fontSize: pt(14), fontWeight: 600 }}>
          {percent.text}
        </span>
      </div>
      {/* a line of its own, there before its words are: what is wrong is said whole, and nothing below it moves */}
      <div className="quoteCompany" data-testid="quote-company">
        {trouble ?? company}
      </div>
      <div className="quoteCells">
        {cells.map((c) => (
          <Cell key={c.id} cell={c} fresh={fresh} width={`${100 / across}%`} />
        ))}
      </div>
      {range ? (
        <div className="quoteRange" role="img" aria-label={`Last price ${Math.round(range.last * 100)}% of the way from the day's low to its high`} data-testid="quote-range">
          <div className="quoteTrack" />
          {range.open === undefined ? null : <div className="quoteOpen" style={{ left: `${range.open * 100}%` }} />}
          <div className="quoteAt" style={{ left: `${range.last * 100}%` }} />
        </div>
      ) : null}
      <div className="sheetEnd" />
    </div>
  )
}

function Cell({ cell, fresh, width }: { cell: Detail; fresh: boolean; width: string }) {
  return (
    <div className="quoteCell" style={{ width }} data-testid={`quote-${cell.id}`}>
      <span className="lbl">{cell.label}</span>
      <span className={cell.live && !fresh ? 'quoteValue stale' : cell.dim ? 'quoteValue muted' : 'quoteValue'}>
        {cell.value}
        {cell.note ? <span className="quoteNote"> {cell.note}</span> : null}
      </span>
    </div>
  )
}

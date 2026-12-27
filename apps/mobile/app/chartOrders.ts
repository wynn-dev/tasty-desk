// The lines of what is held, what works and what is being written, on one
// chart, and what a drag or a tap on one opens (lib/orderEntry.ts). A working
// order's line dragged only fills in a change, which is reviewed and signed in
// its own sheet; a line of the ticket's draft moves that price in the ticket.
import type { ChartEngine, OrderLine } from '@tasty-desk/charts'
import { describeOpenOrder } from '@tasty-desk/core/orders'
import { orderPrice } from '@tasty-desk/core/orderWords'
import { replacements } from '@tasty-desk/core/replaced'
import type { Instrument, Order } from '@tasty-desk/core/types'
import { iOS } from 'one/ios'
import { useEffect, useMemo, useRef, useState } from 'react'
import { brackets } from '../lib/brackets'
import { orderTags, positionTags } from '../lib/chartLines'
import { conn } from '../lib/conn'
import { account } from '../lib/data'
import { draftLines, moveDraftLine, type DraftLine, type DraftLineId } from '../lib/draftLines'
import { tradeGate } from '../lib/gate'
import { intents } from '../lib/intents'
import { changePrice, openPosition } from '../lib/orderEntry'
import { ordersForChart } from '../lib/orderRows'
import { orderSheet } from '../lib/orderSheet'
import { sentTo } from '../lib/sent'
import { useSettling } from '../lib/settling'
import { useStore } from '../lib/store'
import { useTicks } from '../lib/subs'
import { snapLines } from '../lib/ticks'
import { useOrders } from '../lib/useOrders'

const DRAFT = 'draft:'
const isDraft = (id: string) => id.startsWith(DRAFT)
const TONE = { entry: undefined, trigger: 'muted', target: 'up', stop: 'down' } as const
const NAME = { trigger: 'Starts at', target: 'Target', stop: 'Stop' } as const

const draftTag = (l: DraftLine): OrderLine => ({
  id: DRAFT + l.id,
  price: l.price,
  quantity: 0,
  side: l.label.startsWith('Sell') ? 'sell' : 'buy',
  draft: true,
  draggable: l.draggable,
  words: () => l.label,
  name: l.id === 'entry' ? l.label.split(' ')[0] : NAME[l.id],
  ...(TONE[l.id] ? { tone: TONE[l.id] } : null)
})

/** Of several at one spot: which is meant. */
async function ask(orders: readonly (Order & { legs: Order['legs'] })[]): Promise<string | undefined> {
  const [id] = await iOS.presentAlert({
    title: 'Which order?',
    actions: [...orders.map((o) => ({ id: o.id, label: describeOpenOrder(o as Parameters<typeof describeOpenOrder>[0]) })), { id: '', label: 'Cancel', role: 'cancel' as const }]
  })
  return id || undefined
}

export function useChartOrders(engine: ChartEngine, symbol: Instrument) {
  const c = useStore(conn)
  const acct = useStore(account)
  const gate = tradeGate(c)
  const { working } = useOrders()
  const here = useMemo(() => ordersForChart(working, symbol.symbol), [working, symbol.symbol])
  const table = useTicks([symbol])
  const followed = useStore(brackets)
  const known = useStore(intents)
  const settling = useSettling(symbol.symbol)
  const drafts = useStore(draftLines)
  // a dragged line stays where it was let go until its sheet closes; then the account's prices are drawn again
  const asked = useStore(orderSheet, (s) => s?.kind === 'change')
  const [redraw, setRedraw] = useState(0)
  useEffect(() => {
    if (!asked) setRedraw((n) => n + 1)
  }, [asked])
  const [lines, setLines] = useState<readonly OrderLine[]>([])
  const [positions, setPositions] = useState<readonly { id: string; words?(last?: number): string }[]>([])
  useEffect(() => {
    // a line goes to valid prices only, so it stays put until those are known
    const snaps = snapLines(engine, symbol, table)
    const { maybeReplacedBy } = replacements({ orders: acct?.orders ?? [], intents: known })
    const held = { positions: acct?.positions ?? [], working, followed: sentTo(followed, c.pairing?.serverId, c.status?.env), uncertain: (o: Order) => !!maybeReplacedBy(o), settling }
    const mine = positionTags(symbol.symbol, held)
    engine.setPositions(mine)
    setPositions(mine)
    setLines(orderTags(here, held, gate.canModify && snaps))
  }, [engine, acct, working, here, symbol, table, followed, known, settling, c.pairing?.serverId, c.status?.env, gate.canModify, redraw])
  // the draft's last, on top of what works at the same price
  useEffect(() => engine.setOrders([...lines, ...drafts.map(draftTag)]), [engine, lines, drafts])

  const orderOf = (id: string | undefined) => here.find((x) => x.id === id)
  const change = (id: string | undefined, price?: number) => {
    const o = orderOf(id)
    // the price the line is drawn at, as it is
    if (o) changePrice(o, price)
  }
  const several = (ids: string[]) => here.filter((o) => ids.includes(o.id))
  /** the chart as it is once a question is answered */
  const now = useRef({ change })
  useEffect(() => {
    now.current = { change }
  })

  return {
    positions,
    orders: lines,
    changeable: (id: string) => {
      const o = orderOf(id)
      return gate.canModify && !!o?.editable && orderPrice(o) !== undefined
    },
    cancellable: (id: string) => gate.canModify && !!orderOf(id)?.cancellable,
    orderOf,
    dragging(id: string, price: number) {
      if (isDraft(id)) moveDraftLine(id.slice(DRAFT.length) as DraftLineId, price)
    },
    dragged(id: string, price: number, at: string[]) {
      if (isDraft(id)) {
        moveDraftLine(id.slice(DRAFT.length) as DraftLineId, price)
        // where the draft has it, which may be on a step of its own
        return setRedraw((n) => n + 1)
      }
      const others = several(at)
      if (others.length < 2) return change(id, price)
      void ask(others).then((picked) => {
        if (picked) now.current.change(picked, price)
        else setRedraw((n) => n + 1)
      })
    },
    tappedPosition(id: string) {
      const p = acct?.positions.find((x) => x.key === id)
      if (p) openPosition(p, working)
    },
    tappedOrder(ids: string[], again: boolean) {
      const draft = ids.find(isDraft)
      if (draft) return engine.selectLine(draft)
      const others = several(ids)
      if (others.length > 1) return void ask(others).then((picked) => picked && engine.selectLine(picked))
      // once for its handle, and again to type a price instead
      const o = orderOf(ids[0])
      if (again && gate.canModify && o?.editable && orderPrice(o) !== undefined) changePrice(o)
    }
  }
}

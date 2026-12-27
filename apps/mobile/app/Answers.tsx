// What became of an order, a change or a cancel whose own screen is not up any
// more: told on whichever screen is, until it was seen (lib/answers.ts). After a
// restart that is every send still saved without a result that was seen
// (lib/sent.ts). Each names its own order and account, whatever is on the screen.
import type { OrderIntent } from '@tasty-desk/core/types'
import { useState, type ReactNode } from 'react'
import { answerSeen, inTicket, ticketShown, unseen, type Answer } from '../lib/answers'
import { brackets, dismissLost, type SentBracket } from '../lib/brackets'
import { conn } from '../lib/conn'
import { everyOrder } from '../lib/data'
import { intents, outcomeOf, untold, type Untold } from '../lib/intents'
import { tail } from '../lib/orderFlow'
import { noRecord, recheck, ticketPhase } from '../lib/orders'
import { orderSheet } from '../lib/orderSheet'
import { noteTold, sent, sentTo } from '../lib/sent'
import { showOrder } from '../lib/state'
import { useStore } from '../lib/store'
import { cancelHeadline, changeHeadline, describeIntent, describeSummary, plainWords, wordsNow } from '../lib/ticket'
import { sentWords, UnansweredOutcome } from './IntentNotice'
import { NoticeStrip } from './NoticeStrip'

function useAnswers(): Answer[] {
  const list = useStore(unseen)
  const phase = useStore(ticketPhase)
  const shown = useStore(ticketShown)
  const sheet = useStore(orderSheet, (s) => !!s)
  return list.filter((a) => !(a.sheet ? sheet : shown && inTicket(a, phase)))
}

/** What was sent, as short as the ticket and the sheets say it: the outcome under it stays in view. */
function asked(i: OrderIntent): string {
  if (i.operation === 'cancel') return cancelHeadline(i)
  if (!i.request) return describeSummary(i)
  return i.operation === 'replace' ? changeHeadline(i) : describeIntent(i)
}

function useUntold(): Untold[] {
  const c = useStore(conn)
  return untold(useStore(sent), useStore(intents), useStore(noRecord), c.pairing?.serverId, c.status?.env, c.device?.id)
}

function useBrackets(): SentBracket[] {
  const list = useStore(brackets)
  const serverId = useStore(conn, (c) => c.pairing?.serverId)
  const env = useStore(conn, (c) => c.status?.env)
  return sentTo(list, serverId, env)
}

export interface Notice {
  key: string
  node: ReactNode
}

/** Results of what was sent, the newest first. */
export function useResults(): Notice[] {
  const answers = useAnswers().map((a) => ({ key: a.intent.id, node: <AnswerStrip answer={a} /> }))
  const old = useUntold().map(({ sent: a, intent: i, state }) => ({
    key: a.id,
    node: i ? (
      <Result intent={i} title={asked(i)} onClose={() => noteTold(a.id, state)} />
    ) : (
      <NoticeStrip sign={a.notSent ? 'bad' : 'wait'} title={commas(sentWords(a))} onClose={() => noteTold(a.id, state)} testID="answer">
        <UnansweredOutcome sent={a} />
      </NoticeStrip>
    )
  }))
  return [...answers.reverse(), ...old.reverse()]
}

/** The exits this phone's brackets lost at this server, until dismissed. Also offline: it is what was last known. */
export function useLostExits(): Notice[] {
  return useBrackets().flatMap((b) =>
    b.lost.map((x) => {
      // "No stop loss is working for bracket #1000 (MSFT, …0001). Ended: …"
      const [, title, why] = /^(.*?\([^)]*\)[^.:]*)[.:]\s*(.*)$/s.exec(x.text) ?? [, x.text, '']
      return {
        key: `${b.id}/${x.exit}`,
        node: (
          <NoticeStrip sign="lost" title={title!} onClose={() => dismissLost(b.id, x)} testID="lost-exit">
            {why ? <span className="noticeMore">{why}</span> : null}
          </NoticeStrip>
        )
      }
    })
  )
}

const commas = (words: string) => words.replaceAll(' · ', ', ')

function AnswerStrip({ answer: a }: { answer: Answer }) {
  const id = a.intent.id
  const i = useStore(intents, (l) => l.find((x) => x.id === id)) ?? a.intent
  const title = a.words.split(' · account ')[0]
  if (!a.notSent) return <Result intent={i} title={title} onClose={() => answerSeen(id)} />
  return (
    <NoticeStrip sign="bad" title={commas(title)} onClose={() => answerSeen(id)} testID="answer">
      <span className="noticeMore">
        <span className="down">{`Not sent: ${plainWords(a.notSent).replace(/\.$/, '')}`}</span>
        {`, account ${tail(i.accountNumber)}`}
      </span>
    </NoticeStrip>
  )
}

/** Followed through every later change of its order. */
function Result({ intent: i, title, onClose }: { intent: OrderIntent; title: string; onClose: () => void }) {
  const orders = useStore(everyOrder)
  const known = useStore(intents)
  const [failed, setFailed] = useState<string | undefined>()
  const seen = { orders, intents: known }
  const o = outcomeOf(i, seen)
  const id = i.broker?.orderId ?? i.targetOrderId
  return (
    <NoticeStrip sign={o.tone} title={commas(wordsNow(i, title, seen))} onOpen={id ? () => showOrder({ account: i.accountNumber, id }) : undefined} onClose={onClose} testID="answer">
      <span className="noticeMore">
        <span className={o.tone === 'ok' ? 'up' : o.tone === 'bad' ? 'down' : 'accent'}>{commas(o.text).replace(/\.$/, '')}</span>
        {`, account ${tail(i.accountNumber)}`}
      </span>
      {i.outcome === 'unknown' && !i.gone ? (
        <button
          type="button"
          className="noticeAct"
          onClick={() => {
            setFailed(undefined)
            void recheck(i).catch((e: Error) => setFailed(plainWords(e.message)))
          }}
          data-testid="answer-check"
        >
          Check now
        </button>
      ) : null}
      {failed ? <span className="noticeMore down">{failed}</span> : null}
    </NoticeStrip>
  )
}

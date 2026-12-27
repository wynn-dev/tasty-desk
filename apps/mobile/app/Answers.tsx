// What became of an order, a change or a cancel whose own screen is not up any
// more: told on whichever screen is, until it was seen (lib/answers.ts). After a
// restart that is every send still saved without a result that was seen
// (lib/sent.ts). Each names its own order and account, whatever is on the screen.
import type { Seen } from '@tasty-desk/core/replaced'
import type { OrderIntent } from '@tasty-desk/core/types'
import { useEffect, useState, type ReactNode } from 'react'
import { answerLeaves, answerSeen, hasLeft, inTicket, mayLeave, ticketShown, unseen, type Answer } from '../lib/answers'
import { brackets, dismissLost, type SentBracket } from '../lib/brackets'
import { conn } from '../lib/conn'
import { account, everyOrder } from '../lib/data'
import { intents, outcomeOf, untold, type Untold } from '../lib/intents'
import { tail } from '../lib/orderFlow'
import { noRecord, recheck, ticketPhase } from '../lib/orders'
import { orderSheet } from '../lib/orderSheet'
import { resultWords } from '../lib/resultWords'
import { noteTold, sent, sentTo } from '../lib/sent'
import { showOrder } from '../lib/state'
import { useStore } from '../lib/store'
import { askedWords, plainWords, wordsNow } from '../lib/ticket'
import { sentWords, UnansweredOutcome } from './IntentNotice'
import { NoticeStrip } from './NoticeStrip'
import { useVisible } from './visible'

/** How long one that went as asked is up. */
const OK_MS = 6000

/** Every result is about one account, and waits while another one is on the screen. */
function useShownAccount(): (i: OrderIntent) => boolean {
  const shown = useStore(account, (a) => a?.accountNumber)
  return (i) => !shown || i.accountNumber === shown
}

function useAnswers(): Answer[] {
  const list = useStore(unseen)
  const phase = useStore(ticketPhase)
  const shown = useStore(ticketShown)
  const sheet = useStore(orderSheet, (s) => !!s)
  const here = useShownAccount()
  const seen = { orders: useStore(everyOrder), intents: useStore(intents) }
  const isNow = (a: Answer) => seen.intents.find((x) => x.id === a.intent.id) ?? a.intent
  return list.filter((a) => here(a.intent) && !(a.sheet ? sheet : shown && inTicket(a, phase)) && !hasLeft(a, isNow(a), seen))
}

function useUntold(): Untold[] {
  const c = useStore(conn)
  const here = useShownAccount()
  return untold(useStore(sent), useStore(intents), useStore(noRecord), c.pairing?.serverId, c.status?.env, c.device?.id).filter((u) => !u.intent || here(u.intent))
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
      <Result intent={i} title={askedWords(i)} onClose={() => noteTold(a.id, state)} onLeave={() => noteTold(a.id, state)} />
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
  // a change or a cancel as its button said it; an order as it was signed
  const title = i.operation === 'replace' || i.operation === 'cancel' ? askedWords(i) : a.words.split(' · account ')[0]
  if (!a.notSent) return <Result intent={i} title={title} onClose={() => answerSeen(id)} onLeave={(seen) => answerLeaves(i, seen)} />
  return (
    <NoticeStrip sign="bad" title={commas(title)} onClose={() => answerSeen(id)} testID="answer">
      <span className="noticeMore">
        <span className="down">{`Not sent: ${plainWords(a.notSent).replace(/\.$/, '')}`}</span>
        {`, account ${tail(i.accountNumber)}`}
      </span>
    </NoticeStrip>
  )
}

/** Followed through every later change of its order. It leads with what was done last. One that went as asked leaves by itself, once it could be read (`onLeave`), unless a part of it filled. */
function Result({ intent: i, title, onClose, onLeave }: { intent: OrderIntent; title: string; onClose: () => void; onLeave: (seen: Seen) => void }) {
  const orders = useStore(everyOrder)
  const known = useStore(intents)
  const [failed, setFailed] = useState<string | undefined>()
  const seen = { orders, intents: known }
  const o = outcomeOf(i, seen)
  const id = i.broker?.orderId ?? i.targetOrderId
  const words = o.tone === 'bad' ? undefined : resultWords(i, seen)
  const read = useVisible()
  const leaves = read && mayLeave(i, seen)
  useEffect(() => {
    if (!leaves) return
    const t = setTimeout(() => onLeave(seen), OK_MS)
    return () => clearTimeout(t)
  }, [leaves, o.text])
  return (
    <NoticeStrip sign={o.tone} title={words?.title ?? commas(wordsNow(i, title, seen))} onOpen={id ? () => showOrder({ account: i.accountNumber, id }) : undefined} onClose={onClose} testID="answer">
      <span className="noticeMore">
        <span className={o.tone === 'ok' ? 'up' : o.tone === 'bad' ? 'down' : 'accent'}>{words?.says ?? commas(o.text).replace(/\.$/, '')}</span>
        {`${words?.more ? `, ${words.more}` : ''}, account ${tail(i.accountNumber)}`}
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

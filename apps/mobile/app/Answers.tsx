// What became of an order, a change or a cancel whose own screen is not up any
// more: told on whichever screen is, until it was seen (lib/answers.ts). After a
// restart that is every send still saved without a result that was seen
// (lib/sent.ts).
import type { OrderIntent } from '@tasty-desk/core/types'
import type { ReactNode } from 'react'
import { answerSeen, inTicket, ticketShown, unseen, type Answer } from '../lib/answers'
import { brackets, dismissLost, type SentBracket } from '../lib/brackets'
import { conn } from '../lib/conn'
import { intents, untold, type Untold } from '../lib/intents'
import { tail } from '../lib/orderFlow'
import { noRecord, ticketPhase } from '../lib/orders'
import { orderSheet } from '../lib/orderSheet'
import { noteTold, sent, sentTo } from '../lib/sent'
import { useStore } from '../lib/store'
import { pt } from '../lib/textScale'
import { cancelHeadline, changeHeadline, describeIntent, describeSummary, plainWords } from '../lib/ticket'
import { sentWords, UnansweredOutcome } from './IntentNotice'
import { IntentOutcome } from './IntentView'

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

/** How many the two below show. */
export function useTold(): number {
  const answers = useAnswers().length + useUntold().length
  return useBrackets().reduce((n, b) => n + b.lost.length, answers)
}

export const Answers = () => (
  <>
    {useAnswers().map((a) => (
      <AnswerStrip key={a.intent.id} answer={a} />
    ))}
    {useUntold().map(({ sent: a, intent: i, state }) => (
      <Strip key={a.id} words={i ? `${asked(i)} · account ${tail(i.accountNumber)}` : sentWords(a)} onClose={() => noteTold(a.id, state)}>
        {i ? <IntentOutcome intent={i} /> : <UnansweredOutcome sent={a} />}
      </Strip>
    ))}
  </>
)

/** The exits this phone's brackets lost at this server, until dismissed. Also offline: it is what was last known. */
export function LostExits() {
  return (
    <>
      {useBrackets().flatMap((b) =>
        b.lost.map((x) => (
          <div key={`${b.id}/${x.exit}`} className="banner bannerErr" style={{ flex: 'none', padding: '4px 0 4px 12px' }} role="alert" data-testid="lost-exit">
            <span style={{ flex: 1, minWidth: 0 }}>{x.text}</span>
            <button type="button" className="iconBtn" style={{ width: 44, minHeight: 44, flex: 'none' }} onClick={() => dismissLost(b.id, x)} aria-label="Dismiss" data-testid="lost-exit-close">
              ✕
            </button>
          </div>
        ))
      )}
    </>
  )
}

function AnswerStrip({ answer: a }: { answer: Answer }) {
  const id = a.intent.id
  const i = useStore(intents, (l) => l.find((x) => x.id === id)) ?? a.intent
  return (
    <Strip words={a.words} onClose={() => answerSeen(id)}>
      {a.notSent ? (
        <span className="down" style={{ fontSize: pt(12.5), fontWeight: 600 }}>
          Not sent · {plainWords(a.notSent)}
        </span>
      ) : (
        <IntentOutcome intent={i} />
      )}
    </Strip>
  )
}

function Strip({ words, onClose, children }: { words: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="banner" style={{ flex: 'none', padding: '4px 0 4px 12px' }} data-testid="answer">
      <div className="col" style={{ flex: 1, gap: 2, minWidth: 0 }}>
        <span style={{ fontSize: pt(12) }}>{words}</span>
        {children}
      </div>
      <button type="button" className="iconBtn" style={{ width: 44, minHeight: 44, flex: 'none' }} onClick={onClose} aria-label="Close" data-testid="answer-close">
        ✕
      </button>
    </div>
  )
}

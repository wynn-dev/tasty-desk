// What became of an order, a change or a cancel whose own screen is not up any
// more: told on whichever screen is, until it was seen (lib/answers.ts).
import { One } from 'one'
import { useSyncExternalStore } from 'react'
import { answerSeen, covered, inTicket, ticketShown, unseen, type Answer } from '../lib/answers'
import { brackets, dismissLost, type SentBracket } from '../lib/brackets'
import { conn } from '../lib/conn'
import { intents } from '../lib/intents'
import { lock } from '../lib/lock'
import { ticketPhase } from '../lib/orders'
import { sentTo } from '../lib/sent'
import { useStore } from '../lib/store'
import { pt } from '../lib/textScale'
import { plainWords } from '../lib/ticket'
import { IntentOutcome } from './IntentView'

/** Nobody reads a screen under a sheet, or of an app that is locked or not in front. */
export function useVisible(): boolean {
  const locked = useStore(lock, (l) => l.locked)
  const under = useStore(covered) > 0
  const active = useSyncExternalStore((l) => One.AppState.subscribe(l), () => One.AppState.current() === 'active')
  return active && !locked && !under
}

function useAnswers(): Answer[] {
  const list = useStore(unseen)
  const phase = useStore(ticketPhase)
  const shown = useStore(ticketShown)
  return list.filter((a) => !(shown && inTicket(a, phase)))
}

function useBrackets(): SentBracket[] {
  const list = useStore(brackets)
  const serverId = useStore(conn, (c) => c.pairing?.serverId)
  const env = useStore(conn, (c) => c.status?.env)
  return sentTo(list, serverId, env)
}

/** Whether either of the two below shows anything. */
export function useTold(): boolean {
  const answers = useAnswers().length > 0
  return useBrackets().some((b) => b.lost.length > 0) || answers
}

export const Answers = () => (
  <>
    {useAnswers().map((a) => (
      <Strip key={a.intent.id} answer={a} />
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

function Strip({ answer: a }: { answer: Answer }) {
  const id = a.intent.id
  const i = useStore(intents, (l) => l.find((x) => x.id === id)) ?? a.intent
  return (
    <div className="banner" style={{ flex: 'none', padding: '4px 0 4px 12px' }} data-testid="answer">
      <div className="col" style={{ flex: 1, gap: 2, minWidth: 0 }}>
        <span style={{ fontSize: pt(12) }}>{a.words}</span>
        {a.notSent ? (
          <span className="down" style={{ fontSize: pt(12.5), fontWeight: 600 }}>
            Not sent · {plainWords(a.notSent)}
          </span>
        ) : (
          <IntentOutcome intent={i} />
        )}
      </div>
      <button type="button" className="iconBtn" style={{ width: 44, minHeight: 44, flex: 'none' }} onClick={() => answerSeen(id)} aria-label="Close" data-testid="answer-close">
        ✕
      </button>
    </div>
  )
}

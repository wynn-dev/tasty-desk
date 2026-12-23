// What became of an order sent from a ticket that is not on the screen any
// more: told on whichever screen is, until it was seen (lib/answers.ts).
import { answerSeen, inTicket, ticketShown, unseen, type Answer } from '../lib/answers'
import { intents } from '../lib/intents'
import { ticketPhase } from '../lib/orders'
import { useStore } from '../lib/store'
import { pt } from '../lib/textScale'
import { plainWords } from '../lib/ticket'
import { IntentOutcome } from './IntentView'

export function Answers() {
  const list = useStore(unseen)
  const phase = useStore(ticketPhase)
  const shown = useStore(ticketShown)
  return (
    <>
      {list
        .filter((a) => !(shown && inTicket(a, phase)))
        .map((a) => (
          <Strip key={a.intent.id} answer={a} />
        ))}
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

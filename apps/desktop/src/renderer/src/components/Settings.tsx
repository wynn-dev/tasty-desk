import { useEffect, useLayoutEffect, useRef, useState, type FunctionComponent, type KeyboardEvent } from 'react'
import type { SettingsSection } from '@shared/desk'
import { lookOf } from '@shared/looks'
import { keyText, MENU_KEYS } from '@shared/shortcuts'
import { anyNewer } from '@shared/update'
import { useLook } from '../look'
import { closeSettings, refusals, settingsScreen } from '../settingsScreen'
import { useAgent, useLock, useSettings, useStatus, useUpdates } from '../store/app'
import { AgentSection } from './AgentSection'
import { Icon } from './common'
import { ConnectionSection } from './ConnectionSection'
import { LockSection } from './LockSection'
import { LookSection } from './LookSection'
import { Modal } from './Modal'
import { OrdersSection } from './OrdersSection'
import { ShortcutsSection } from './ShortcutsSection'
import { UpdateSection } from './Updates'
import './settings.css'

const SECTIONS: { id: SettingsSection; name: string; body: FunctionComponent }[] = [
  { id: 'look', name: 'Look', body: LookSection },
  { id: 'connection', name: 'Connection', body: ConnectionSection },
  { id: 'lock', name: 'Lock & Touch ID', body: LockSection },
  { id: 'orders', name: 'Orders & alerts', body: OrdersSection },
  { id: 'agents', name: 'Agents', body: AgentSection },
  { id: 'updates', name: 'Updates', body: UpdateSection },
  { id: 'shortcuts', name: 'Shortcuts', body: ShortcutsSection }
]

/** How each section stands, beside its name in the list. */
function useStanding(): Record<SettingsSection, string | false | null | undefined> {
  const look = useLook()
  const status = useStatus()
  const lock = useLock()?.settings
  const settings = useSettings()
  const agent = useAgent()
  const updates = useUpdates()
  const link = status?.server?.state ?? 'unpaired'
  return {
    look: lookOf(look).name,
    connection: link === 'unpaired' ? 'Not paired' : link !== 'connected' || !status ? 'Offline' : { mock: 'Simulator', sandbox: 'Sandbox', production: 'Live', unknown: undefined }[status.env],
    lock: lock && (!lock.enabled ? 'Off' : lock.idleMinutes ? `${lock.idleMinutes} min` : 'On'),
    orders: link === 'unpaired' ? undefined : link !== 'connected' ? 'Unknown' : settings?.readOnly && 'Read-only',
    agents: agent ? (agent.running ? 'On' : agent.settings.enabled ? 'Not running' : 'Off') : link !== 'unpaired' && 'Unknown',
    updates: updates && anyNewer(updates) ? 'New version' : undefined,
    shortcuts: keyText(MENU_KEYS.shortcuts)
  }
}

/** Everything there is to set in Tasty Desk: the sections at the left, the chosen one at the right. */
export function Settings() {
  const at = settingsScreen.use()
  return at && <Screen at={at} />
}

function Screen({ at }: { at: { section: SettingsSection; asked: boolean } }) {
  const standing = useStanding()
  const refused = Object.entries(refusals.use())
  const list = useRef<HTMLDivElement>(null)
  const pane = useRef<HTMLDivElement>(null)
  const { name, body: Body } = SECTIONS.find((s) => s.id === at.section)!

  // Asked for from outside, the keys go to its name in the list; to what there is to type or scroll where that is all there is to do.
  // After the layer has noted what had the focus before (Modal.tsx).
  useEffect(() => {
    if (!at.asked) return
    const input = pane.current!.querySelector<HTMLElement>('[data-first]')
    const to = at.section === 'shortcuts' ? pane.current : (input ?? list.current!.querySelector<HTMLElement>('[aria-selected="true"]'))
    to!.focus({ preventScroll: true })
  }, [at])

  // Where a section has more than fits, Tab stops at it too: one without a control to go to is read by keyboard as well.
  const [scrolls, setScrolls] = useState(false)
  useLayoutEffect(() => {
    const el = pane.current!
    const look = () => setScrolls(el.scrollHeight > el.clientHeight)
    const size = new ResizeObserver(look)
    const content = new MutationObserver(look)
    look()
    size.observe(el)
    content.observe(el, { childList: true, characterData: true, subtree: true })
    return () => (size.disconnect(), content.disconnect())
  }, [at.section])

  const turn = (section: SettingsSection) => settingsScreen.set({ section, asked: false })
  const keys = (e: KeyboardEvent) => {
    const i = SECTIONS.findIndex((s) => s.id === at.section)
    const last = SECTIONS.length - 1
    const [prev, next] = [Math.max(0, i - 1), Math.min(last, i + 1)]
    // right and left too: in a small window the list lies over the section
    const to = { ArrowDown: next, ArrowRight: next, ArrowUp: prev, ArrowLeft: prev, Home: 0, End: last }[e.key]
    if (to === undefined || e.metaKey || e.ctrlKey || e.altKey) return
    e.preventDefault()
    turn(SECTIONS[to].id)
    list.current!.querySelectorAll<HTMLElement>('[role="tab"]')[to].focus()
  }

  return (
    <Modal className="settings" label="Settings" onEscape={closeSettings} onBackdrop={closeSettings}>
      <h2>
        Settings
        <button className="icon" aria-label="Close" title="Close (esc)" onClick={closeSettings}>
          <Icon name="close" />
        </button>
      </h2>
      <div className="set-body">
        <div ref={list} className="set-list" role="tablist" aria-label="Sections" aria-orientation="vertical" onKeyDown={keys}>
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              id={`set-tab-${s.id}`}
              role="tab"
              aria-selected={s.id === at.section}
              aria-controls="set-pane"
              tabIndex={s.id === at.section ? 0 : -1}
              onClick={() => turn(s.id)}
            >
              {s.name}
              {standing[s.id] && <span className={`set-standing${s.id === 'updates' ? ' new' : ''}`}>{standing[s.id]}</span>}
            </button>
          ))}
        </div>
        <div key={at.section} ref={pane} id="set-pane" className={`set-pane set-${at.section}`} role="tabpanel" aria-labelledby={`set-tab-${at.section}`} tabIndex={scrolls ? 0 : -1}>
          <h3>{name}</h3>
          <Body />
          {refused.length > 0 && (
            <div className="set-refused">
              {refused.map(([what, why]) => (
                <p key={what} className="error-box" role="alert">
                  <b>{what}.</b> {why}
                </p>
              ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  )
}

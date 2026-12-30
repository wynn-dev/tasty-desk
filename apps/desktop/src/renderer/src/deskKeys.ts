import type { DockviewApi } from 'dockview-react'
import type { DeskCommand } from '@shared/desk'
import { PANEL_KEYS } from '@shared/shortcuts'
import type { PanelKind } from '@shared/types'
import { tasty } from './api'
import { typeInto } from './components/common'

type Panel = DockviewApi['panels'][number]

/** A dialog, a question or the lock screen is over the desk (see Modal.tsx). */
export const covered = () => !!document.querySelector<HTMLElement>('.desk')?.inert

const FIELDS = 'input, select, textarea, [contenteditable]'
/** whatever is open over a panel and has keys of its own */
const MENUS = '[role="menu"], .link-menu, .ind-menu, .col-menu, .results-list, .alert-list'
/** a button that sends, changes or cancels (ActButton.tsx) */
const ACTS = '[data-acts]'

export const kindOf = (p: Panel) => p.api.component as PanelKind

/** One panel's group fills the window, the status and account bars aside; the same again puts all back. */
export function toggleFill(api: DockviewApi, panel: Panel | undefined = api.activePanel) {
  if (api.hasMaximizedGroup()) api.exitMaximizedGroup()
  else if (panel && api.groups.length > 1 && panel.group.api.location.type === 'grid') api.maximizeGroup(panel)
}

/** The keys that work wherever the focus is on the desk. */
export function deskKeys(api: DockviewApi, dock: HTMLElement) {
  // Whatever becomes the selected panel is seen: it never stays behind the one that fills the window.
  api.onDidActivePanelChange(({ panel: p }) => {
    if (p && api.hasMaximizedGroup() && !p.group.api.isMaximized()) api.exitMaximizedGroup()
  })

  // The page has a shortcut before the menu bar does, and the key after it maybe before the menu's message.
  const leave = (e: KeyboardEvent) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return
    const to = !e.shiftKey && PANEL_KEYS[Number(e.key) - 1]?.[0]
    // ⌘, and ⌘/ open Settings. By the key's place too, and with Shift: not every keyboard has them where ours does.
    const settings = [',', '/'].includes(e.key) || ['Comma', 'Slash'].includes(e.code)
    // ⌘N, ⌘W with or without Shift, ⇧⌘T: another window, or this tab or window gone. (⌃N in a field is the Mac's own.)
    const key = e.key.toLowerCase()
    const window = e.metaKey && (key === 'n' || key === 'w' || (key === 't' && e.shiftKey))
    // ⌘J goes to the quantity. ⌘4 in the ticket goes nowhere.
    if (settings || window || key === 'j' || (to && !(to === 'ticket' && document.activeElement?.closest('[data-panel="ticket"]')))) leaveTicket()
  }

  // Before the box or button that has the focus: there Enter means something else.
  const fill = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' || !e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || covered()) return
    e.preventDefault()
    e.stopImmediatePropagation()
    if (!e.repeat) toggleFill(api)
  }

  // While something is open over a panel, a key that would send only closes that. (The right-click menu takes every key itself.)
  const guard = (e: KeyboardEvent) => {
    const at = e.target as Element
    const sends = (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) || ((e.key === 'Enter' || e.key === ' ') && !!at.closest?.(ACTS))
    if (!sends || covered() || at.closest?.(MENUS) || !document.querySelector(MENUS)) return
    e.preventDefault()
    e.stopImmediatePropagation()
    if (!e.repeat) window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  }

  const type = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.repeat || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || !/^[a-z/]$/i.test(e.key)) return
    if (covered() || document.activeElement?.closest(FIELDS) || document.querySelector(MENUS)) return
    const panel = api.activePanel?.view.content.element
    const box = panel?.querySelector<HTMLInputElement>('.symbol-input input')
    if (box && !panel!.querySelector('[data-busy]')) typeInto(box)
  }

  // The second click must be on the tab the first one was on, and not on its ×.
  let clicked: Element | null = null
  const tabAt = (e: MouseEvent) => (e.target as Element).closest('.dv-default-tab-action') ? null : (e.target as Element).closest('.dv-tab')
  const click = (e: MouseEvent) => {
    if (e.detail === 1) clicked = tabAt(e)
  }
  const doubleClick = (e: MouseEvent) => {
    if (clicked && clicked === tabAt(e)) toggleFill(api)
  }

  window.addEventListener('keydown', leave, true)
  window.addEventListener('keydown', guard, true)
  window.addEventListener('keydown', fill, true)
  window.addEventListener('keydown', type)
  dock.addEventListener('click', click, true)
  dock.addEventListener('dblclick', doubleClick)
}

/** what of a panel takes the keys: its rows or drawing */
const KEYS = '[tabindex="0"]:not(button, input, select, a)'
/** the panel gone to whose rows are not there yet */
let coming: MutationObserver | undefined

/** Out of a ticket, where ⌘↵ sends, or off a button that acts, such as Send change in Orders or the last one in a dialog, the keys go to what is around it. */
export const leaveTicket = () => document.activeElement?.closest(`[data-panel="ticket"], ${ACTS}`)?.closest<HTMLElement>('.dv-content-container, .modal')?.focus({ preventScroll: true })

/** Selects a panel and gives it the keys. Its rows take them as soon as they are there, unless the keys went anywhere else by then. */
function goTo(api: DockviewApi, panel: Panel) {
  coming?.disconnect()
  panel.api.setActive()
  const content = panel.view.content.element
  if (content.contains(document.activeElement)) return
  // while there are no rows: what of the dock a click on an empty panel focuses
  const empty = content.closest<HTMLElement>('.dv-content-container')
  ;(document.activeElement as HTMLElement | null)?.blur()
  empty?.focus({ preventScroll: true })
  // Only a click or Tab goes into a ticket: ⌘↵ sends there.
  if (kindOf(panel) === 'ticket') return
  const give = () => {
    const at = document.activeElement
    // a symbol entered in this panel meanwhile is what its rows wait for
    if (content.contains(at) && at!.matches(FIELDS)) return
    if (api.activePanel !== panel || (at && at !== document.body && at !== empty)) return coming?.disconnect()
    const to = covered() ? null : content.querySelector<HTMLElement>(KEYS)
    if (!to) return
    coming?.disconnect()
    to.focus({ preventScroll: true })
  }
  coming = new MutationObserver(give)
  coming.observe(content, { childList: true, subtree: true })
  give()
}

/** Shows a panel without selecting it: what is typed next still goes where it did. */
export function bringForward(api: DockviewApi, panel: Panel) {
  if (api.hasMaximizedGroup()) api.exitMaximizedGroup()
  if (panel.group.activePanel !== panel) panel.group.model.openPanel(panel, { skipSetGroupActive: true })
}

/** The ticket of the selected panel: itself, or the one in its link group. */
function ticketFor(api: DockviewApi) {
  const at = api.activePanel
  const tickets = api.panels.filter((p) => kindOf(p) === 'ticket')
  return tickets.find((p) => p === at) ?? tickets.find((p) => p.params?.link === at?.params?.link) ?? tickets[0]
}

/** The whole quantity, so the next key replaces it. A ticket without an order yet asks for its symbol. */
async function takeQuantity(ticket: Panel, tries = 20) {
  const content = ticket.view.content.element
  const box = content.querySelector<HTMLInputElement>('[data-quantity]') ?? (tries ? null : content.querySelector<HTMLInputElement>('.symbol-input input'))
  if (!box) {
    if (!tries) return
    await new Promise(requestAnimationFrame)
    return takeQuantity(ticket, tries - 1)
  }
  box.focus()
  box.select()
}

/** Does what the menu asks, and is done when that is. `add` puts a new panel of a kind on the desk. */
export async function runCommand(api: DockviewApi, c: Exclude<DeskCommand, { do: 'settings' } | { do: 'put' }>, add: (kind: PanelKind) => Panel) {
  if (covered()) return
  if (c.do === 'closeTab') {
    const panel = api.activePanel ?? api.groups[0]?.activePanel
    if (panel && api.panels.length > 1) return panel.api.close()
    tasty.saveLayout(api.toJSON())
    // the keys still come here until the window is gone
    leaveTicket()
    return window.close()
  }
  if (c.do === 'quantity') {
    const ticket = ticketFor(api)
    if (!ticket && (await tasty.askOtherWindow('ticket', c))) return
    const to = ticket ?? add('ticket')
    to.api.setActive()
    return takeQuantity(to)
  }
  const all = api.panels.filter((p) => kindOf(p) === c.kind)
  // The next of its kind when one is selected already; else one that is in sight.
  const at = all.indexOf(api.activePanel!)
  const to = at >= 0 ? all[(at + 1) % all.length] : (all.find((p) => p.api.isVisible) ?? all[0])
  // not once the other windows have answered: the next key can come before that
  if (!to) leaveTicket()
  if (!to && (await tasty.askOtherWindow(c.kind, c))) return
  goTo(api, to ?? add(c.kind))
}

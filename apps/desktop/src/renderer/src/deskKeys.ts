import type { DockviewApi } from 'dockview-react'
import type { DeskCommand } from '@shared/desk'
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
    // left for a panel that is on its way: the selected one is still the one before it
    if (covered() || document.activeElement === dock || document.activeElement?.closest(FIELDS) || document.querySelector(MENUS)) return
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

  window.addEventListener('keydown', guard, true)
  window.addEventListener('keydown', fill, true)
  window.addEventListener('keydown', type)
  dock.addEventListener('click', click, true)
  dock.addEventListener('dblclick', doubleClick)
}

/** what of a panel takes the keys: its rows or drawing, and the ticket's body as after a click on it */
const KEYS = '[tabindex="0"]:not(button, input, select, a), .ticket-body'
/** the panel gone to whose rows are not there yet */
let coming: MutationObserver | undefined

/**
 * Takes the keys from what has them, when what gets them is not there yet or in another window. The dock has them
 * then, where no key does anything. Not nothing: a list that is drawn again takes the keys back from that.
 */
export function leave() {
  coming?.disconnect()
  // in a dialog it is the dialog itself, not one of its buttons
  if (covered()) return document.activeElement?.closest<HTMLElement>('.modal')?.focus({ preventScroll: true })
  const dock = document.querySelector<HTMLElement>('.dock')!
  dock.tabIndex = -1
  dock.focus({ preventScroll: true })
  // also once the window itself is left: back in it, the keys are those of the selected panel
  dock.addEventListener('blur', () => dock.removeAttribute('tabindex'), { once: true })
}

/** Selects a panel and gives it the keys. Its rows take them as soon as they are there, unless the keys went anywhere else by then. */
export function goTo(api: DockviewApi, panel: Panel) {
  coming?.disconnect()
  panel.api.setActive()
  if (covered()) return
  const content = panel.view.content.element
  if (content.contains(document.activeElement)) return
  // while there are no rows: what of the dock a click on an empty panel focuses
  const empty = content.closest<HTMLElement>('.dv-content-container')
  ;(document.activeElement as HTMLElement | null)?.blur()
  empty?.focus({ preventScroll: true })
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
function takeQuantity(ticket: Panel, tries = 20) {
  const content = ticket.view.content.element
  const box = content.querySelector<HTMLInputElement>('[data-quantity]') ?? (tries ? null : content.querySelector<HTMLInputElement>('.symbol-input input'))
  if (!box) return void requestAnimationFrame(() => takeQuantity(ticket, tries - 1))
  box.focus()
  box.select()
}

/** counts what the menu asked: an answer that comes after the next shortcut is too late to move the keys */
let asked = 0

/** Does what the menu asks. `add` puts a new panel of a kind on the desk. */
export async function runCommand(api: DockviewApi, c: Exclude<DeskCommand, { do: 'shortcuts' } | { do: 'put' }>, add: (kind: PanelKind) => Panel) {
  const mine = ++asked
  if (c.do === 'leave') return leave()
  if (covered()) return
  /** Another window is asked for what this one does not have. However long that takes, no key goes to what had them here. */
  const elsewhere = async (kind: PanelKind) => {
    leave()
    return (await tasty.askOtherWindow(kind, c)) || mine !== asked
  }
  if (c.do === 'closeTab') {
    const panel = api.activePanel ?? api.groups[0]?.activePanel
    if (panel && api.panels.length > 1) return panel.api.close()
    tasty.saveLayout(api.toJSON())
    leave()
    return window.close()
  }
  if (c.do === 'quantity') {
    const ticket = ticketFor(api)
    if (!ticket && (await elsewhere('ticket'))) return
    const to = ticket ?? add('ticket')
    to.api.setActive()
    // its quantity can take a moment
    if (!to.view.content.element.contains(document.activeElement)) leave()
    return takeQuantity(to)
  }
  const all = api.panels.filter((p) => kindOf(p) === c.kind)
  // The next of its kind when one is selected already; else one that is in sight.
  const at = all.indexOf(api.activePanel!)
  const to = at >= 0 ? all[(at + 1) % all.length] : (all.find((p) => p.api.isVisible) ?? all[0])
  if (!to && (await elsewhere(c.kind))) return
  goTo(api, to ?? add(c.kind))
}

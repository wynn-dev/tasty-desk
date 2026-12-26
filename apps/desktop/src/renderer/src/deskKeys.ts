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
    if (covered() || leaving() || document.activeElement?.closest(FIELDS) || document.querySelector(MENUS)) return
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

  // On its way somewhere else, the keyboard is with no panel; and only the person puts it into a ticket.
  const tab = (e: KeyboardEvent) => {
    if (e.key !== 'Tab' || e.shiftKey || document.activeElement !== standOf(api.activePanel)) return
    const body = api.activePanel?.view.content.element.querySelector<HTMLElement>('.ticket-body')
    if (!body && !leaving()) return
    e.preventDefault()
    if (!leaving()) body!.focus({ preventScroll: true })
  }

  window.addEventListener('leave', () => {
    left = performance.now()
    stand(api.activePanel)
  })
  window.addEventListener('keydown', tab, true)
  window.addEventListener('keydown', guard, true)
  window.addEventListener('keydown', fill, true)
  window.addEventListener('keydown', type)
  dock.addEventListener('click', click, true)
  dock.addEventListener('dblclick', doubleClick)
}

/** what of a panel takes the keys: its rows or drawing. Of a ticket nothing does: there ⌘↵ sends, so a click, Tab or typing has to go in. */
const KEYS = '[tabindex="0"]:not(button, input, select, a)'
/** the panel gone to whose rows are not there yet */
let coming: MutationObserver | undefined
/** when the keyboard was last taken from a panel, 0 once another has it */
let left = 0
/** The panel gone to is not there yet. Not for long, as a shortcut can also lead nowhere. */
const leaving = () => !!left && performance.now() - left < 1000

/** What is around a panel, and has the keys after a click on an empty one. No key does anything there but start a symbol. */
const standOf = (panel?: Panel) => panel?.view.content.element.closest<HTMLElement>('.dv-content-container') ?? null

/** Takes the keys from what has them, to around this panel. */
function stand(panel?: Panel) {
  coming?.disconnect()
  if (covered()) return
  ;(document.activeElement as HTMLElement | null)?.blur()
  standOf(panel)?.focus({ preventScroll: true })
}

/** Selects a panel and gives it the keys. Its rows take them as soon as they are there, unless the keys went anywhere else by then. */
export function goTo(api: DockviewApi, panel: Panel) {
  panel.api.setActive()
  stand(panel)
  left = 0
  if (kindOf(panel) === 'ticket') return
  const content = panel.view.content.element
  const give = () => {
    const at = document.activeElement
    // a symbol entered in this panel meanwhile is what its rows wait for
    if (content.contains(at) && at!.matches(FIELDS)) return
    if (api.activePanel !== panel || (at && at !== document.body && at !== standOf(panel))) return coming?.disconnect()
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

/** The whole quantity, so the next key replaces it. A ticket without an order yet asks for its symbol; with a reviewed one, ⌘↵ would send. */
function takeQuantity(ticket: Panel, tries = 20) {
  const content = ticket.view.content.element
  if (content.querySelector('[data-busy]')) return
  const box = content.querySelector<HTMLInputElement>('[data-quantity]') ?? (tries ? null : content.querySelector<HTMLInputElement>('.symbol-input input'))
  if (!box) return void requestAnimationFrame(() => takeQuantity(ticket, tries - 1))
  box.focus()
  box.select()
}

/** Does what the menu asks. `add` puts a new panel of a kind on the desk. */
export async function runCommand(api: DockviewApi, c: Exclude<DeskCommand, { do: 'shortcuts' } | { do: 'put' }>, add: (kind: PanelKind) => Panel) {
  if (covered()) return
  // chosen with the pointer, there was no key to do it
  window.dispatchEvent(new Event('leave'))
  if (c.do === 'closeTab') {
    const panel = api.activePanel ?? api.groups[0]?.activePanel
    if (panel && api.panels.length > 1) {
      panel.api.close()
      return void (left = 0)
    }
    tasty.saveLayout(api.toJSON())
    return window.close()
  }
  if (c.do === 'quantity') {
    const ticket = ticketFor(api)
    if (!ticket && (await tasty.askOtherWindow('ticket', c))) return
    const to = ticket ?? add('ticket')
    goTo(api, to)
    return takeQuantity(to)
  }
  const all = api.panels.filter((p) => kindOf(p) === c.kind)
  // The next of its kind when one is selected already; else one that is in sight.
  const at = all.indexOf(api.activePanel!)
  const to = at >= 0 ? all[(at + 1) % all.length] : (all.find((p) => p.api.isVisible) ?? all[0])
  if (!to && (await tasty.askOtherWindow(c.kind, c))) return
  goTo(api, to ?? add(c.kind))
}

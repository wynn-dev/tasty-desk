import { tasty } from './api'

// Undo and redo act only where the focus is. Chromium keeps one list of typing for the whole window:
// with a chart or a table selected, or another field, it would take back what was typed in the ticket.

/** Typing in one field is never taken back from anywhere else. */
export function guardUndo() {
  window.addEventListener(
    'beforeinput',
    (e) => {
      if (/^history(Undo|Redo)$/.test(e.inputType) && e.target !== document.activeElement) e.preventDefault()
    },
    true
  )
}

/** Select All with no text field in use selects nothing: it would mark what is written in every field and panel of the window. */
export function guardSelectAll() {
  // It asks the page itself then. A field, or text a drag starts on, is asked by itself.
  window.addEventListener('selectstart', (e) => e.target === document.body && e.preventDefault(), true)
}

const isText = (el: Element) => el.matches('input, textarea, [contenteditable]')

/** Undo or Redo was chosen while `panel` is selected: something in it, or its tab, has the focus, and it is no text field. */
export function onUndo(panel: HTMLElement, act: (what: 'undo' | 'redo') => void) {
  return tasty.on('undo', (what) => {
    const el = document.activeElement
    if (!el || isText(el)) return
    const tab = el.closest('.dv-tab')
    if (panel.contains(el) || (tab && tab.closest('.dv-groupview')?.contains(panel))) act(what)
  })
}

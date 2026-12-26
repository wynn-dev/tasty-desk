import type { PanelKind } from './types'

// Every shortcut there is, for Help > Keyboard Shortcuts. The menu takes its
// own from here, so the two never differ. A key a panel handles by itself is
// added to the list below by hand, together with the key.

/** The panels with their names in the menu; ⌘1 to ⌘9 in this order. */
export const PANEL_KEYS: [PanelKind, string][] = [
  ['watchlist', 'Watchlist'],
  ['chart', 'Chart'],
  ['chain', 'Option Chain'],
  ['ticket', 'Order Ticket'],
  ['positions', 'Positions'],
  ['orders', 'Orders'],
  ['account', 'Account'],
  ['timesales', 'Time & Sales'],
  ['surface', 'Vol Surface']
]

export const MENU_KEYS = {
  newWindow: 'CmdOrCtrl+N',
  reopen: 'Shift+CmdOrCtrl+T',
  closeTab: 'CmdOrCtrl+W',
  closeWindow: 'Shift+CmdOrCtrl+W',
  undo: 'CmdOrCtrl+Z',
  redo: 'Shift+CmdOrCtrl+Z',
  lock: 'Shift+CmdOrCtrl+L',
  quantity: 'CmdOrCtrl+J',
  shortcuts: 'CmdOrCtrl+/'
}

/** The shortcuts after which the keyboard is somewhere else: in another panel, window or dialog. */
export const MOVING_KEYS = new Set([...PANEL_KEYS.map((_, i) => `CmdOrCtrl+${i + 1}`), ...Object.values(MENU_KEYS).filter((k) => k !== MENU_KEYS.undo && k !== MENU_KEYS.redo)])

/** A menu's shortcut as the Mac writes it: Shift+CmdOrCtrl+T is ⇧⌘T. */
export const keyText = (accelerator: string) => accelerator.replace('Shift+', '⇧').replace('CmdOrCtrl+', '⌘')

export interface ShortcutGroup {
  title: string
  /** keys, and what they do */
  rows: [keys: string, what: string][]
}

export const SHORTCUTS: ShortcutGroup[] = [
  {
    title: 'Panels',
    rows: [
      ['A – Z  /', 'Type the panel’s symbol'],
      ['↩', 'Take the highlighted symbol'],
      ['esc', 'Put the old symbol back'],
      ['⌥↩', 'Fill the window, or put all back'],
      ['⇧F10', 'Open the right-click menu'],
      [keyText(MENU_KEYS.closeTab), 'Close the tab'],
      [keyText(MENU_KEYS.reopen), 'Reopen what was closed last'],
      [keyText(MENU_KEYS.undo), 'Undo in the chart or watchlist'],
      [keyText(MENU_KEYS.redo), 'Redo it'],
      ...PANEL_KEYS.map(([, name], i): [string, string] => [`⌘${i + 1}`, name])
    ]
  },
  {
    title: 'Order Ticket',
    rows: [
      [keyText(MENU_KEYS.quantity), 'Go to the quantity'],
      ['↑ ↓', 'Step the quantity or price'],
      ['⇧↑ ⇧↓', 'Ten steps at once'],
      ['↩', 'Review the order'],
      ['⌘↩', 'Send the reviewed order']
    ]
  },
  {
    title: 'Positions',
    rows: [
      ['⌘F', 'Find a position'],
      ['↑ ↓', 'Pick a row, also for its menu'],
      ['← →', 'Fold or open an underlying'],
      ['⌘C', 'Copy the marked row']
    ]
  },
  {
    title: 'Orders',
    rows: [
      ['⌘F', 'Find orders'],
      ['↑ ↓', 'Pick a row, also for its menu, or step a changed price'],
      ['⌘C', 'Copy the marked row'],
      ['↩', 'Review a changed price'],
      ['esc', 'Leave the price as it was']
    ]
  },
  {
    title: 'Option Chain',
    rows: [['← → ↑ ↓', 'Mark a price, for its menu']]
  },
  {
    title: 'Chart',
    rows: [
      ['← →', 'Scroll'],
      ['↑ ↓', 'Zoom'],
      ['end', 'Back to the latest bar'],
      ['⌥A', 'Price alert at the crosshair'],
      ['⌥H', 'Horizontal line at the crosshair'],
      ['⌥J', 'Horizontal ray at the crosshair'],
      ['⌥V', 'Vertical line at the crosshair'],
      ['⌥T', 'Trend line'],
      ['⌥F', 'Fib retracement'],
      ['⌥R', 'Rectangle'],
      ['⌫', 'Delete the selected drawing'],
      ['esc', 'Drop the tool or the selection']
    ]
  },
  {
    title: 'Vol Surface',
    rows: [
      ['← → ↑ ↓', 'Another strike or expiration'],
      ['⇧← ⇧→ ⇧↑ ⇧↓', 'Turn the surface'],
      ['home', 'At the money'],
      ['0', 'Reset the view']
    ]
  },
  {
    title: 'Time & Sales',
    rows: [['↑ ↓', 'Mark a print, for its menu']]
  },
  {
    title: 'Watchlist',
    rows: [
      ['↑ ↓', 'Pick the row above or below'],
      ['⌥↑ ⌥↓', 'Move the picked symbol, in your own order'],
      ['⌘C', 'Copy the picked row']
    ]
  },
  {
    title: 'Window',
    rows: [
      [keyText(MENU_KEYS.newWindow), 'New window'],
      [keyText(MENU_KEYS.closeWindow), 'Close the window'],
      ['⌘M', 'Minimize'],
      ['⌃⌘F', 'Full screen'],
      ['⌘+  ⌘−', 'Larger, smaller'],
      ['⌘0', 'Actual size'],
      [keyText(MENU_KEYS.lock), 'Lock Tasty Desk'],
      ['⌘H', 'Hide Tasty Desk'],
      ['⌘Q', 'Quit'],
      [keyText(MENU_KEYS.shortcuts), 'This list']
    ]
  }
]

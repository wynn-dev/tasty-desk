import { defineCommands, defineMenu } from 'one'

export default defineCommands({
  'panel.watchlist': { label: 'Watchlist', shortcut: 'Mod+1' },
  'panel.chart': { label: 'Chart', shortcut: 'Mod+2' },
  'panel.chain': { label: 'Option Chain', shortcut: 'Mod+3' },
  'panel.ticket': { label: 'Order Ticket', shortcut: 'Mod+4' },
  'panel.positions': { label: 'Positions', shortcut: 'Mod+5' },
  'panel.orders': { label: 'Orders', shortcut: 'Mod+6' },
  'panel.timesales': { label: 'Time & Sales', shortcut: 'Mod+7' },
  'panel.popout': { label: 'Pop Out Active Panel', shortcut: 'Mod+Shift+P' },
  'desk.new': { label: 'New Desk Window', shortcut: 'Mod+N' },
  'layout.save': { label: 'Save Layout', shortcut: 'Mod+S' },
  'ticket.focus': { label: 'Focus Symbol Field', shortcut: 'Mod+K' },
})

// The macOS menu bar. The native entry reads this `menu` export next to the commands.
export const menu = defineMenu([
  {
    label: 'Panels',
    items: ['panel.watchlist', 'panel.chart', 'panel.chain', 'panel.ticket', 'panel.positions', 'panel.orders', 'panel.timesales'],
  },
  { label: 'Layout', items: ['panel.popout', 'desk.new', 'layout.save', 'ticket.focus'] },
])

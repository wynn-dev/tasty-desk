import { defineDesktop } from 'one/desktop'

export default defineDesktop({
  windows: {
    // Window 1 of the bench workload (same size the Electron bench asks for)
    main: { route: '/', title: 'Tasty Desk', size: [1600, 1000], minSize: [640, 400], restore: false },
    // Window 2, and any extra desk opened with ⌘N
    desk: { route: '/desk/[desk]', title: 'Tasty Desk', size: [1600, 1000], minSize: [640, 400], restore: false },
    // A panel popped out of a desk
    panel: { route: '/panel/[desk]', title: 'Panel', size: [520, 640], minSize: [320, 240], restore: false },
  },
  lastWindowClosed: 'quit',
})

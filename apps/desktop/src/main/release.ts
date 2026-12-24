import { fileURLToPath } from 'node:url'
import { app } from 'electron'

/**
 * What a released (packaged) build refuses from whoever starts it: developer
 * switches are for `pnpm dev`, the tests and the benchmark. The Electron fuses
 * in electron-builder.yml close the rest (run-as-Node, Node's inspector).
 */

/** No fuse covers Chromium's own debugger, so a release build does not start with one asked for. */
export function debuggerRequested(): boolean {
  return app.isPackaged && ['remote-debugging-port', 'remote-debugging-pipe'].some((s) => app.commandLine.hasSwitch(s))
}

/** The dev server's address (`pnpm dev`). A release build loads only its own files. */
export function devRendererUrl(): string | undefined {
  return app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL || undefined
}

/** TASTY_DESK_PAIR pairs at startup. A release build that has a server keeps it: changing it is done in the app. */
export function startupPairingLink(paired: boolean): string | undefined {
  return app.isPackaged && paired ? undefined : process.env.TASTY_DESK_PAIR || undefined
}

/** Whether `url` is the app's own page: `page` is index.html's path, or the dev server's address. */
export function isOwnPage(url: string, page: string): boolean {
  try {
    const to = new URL(url)
    if (to.protocol === 'file:') return fileURLToPath(to) === page
    const own = new URL(page)
    return /^https?:$/.test(own.protocol) && to.origin === own.origin && to.pathname === own.pathname
  } catch {
    return false
  }
}

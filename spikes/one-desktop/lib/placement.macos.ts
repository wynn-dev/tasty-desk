/**
 * Display-aware window placement through One's generated AppKit bindings. One's
 * desktop API (one/desktop) can size a window but cannot move it, open it on a given
 * display or list displays; NSScreen / NSWindow from `one/macos/AppKit` can.
 * Frames are AppKit global coordinates (origin bottom-left of the primary display).
 */
import { NSApplication, NSScreen } from 'one/macos/AppKit'
import type { Rect } from './placement'
export type { Rect } from './placement'

export async function listScreens(): Promise<{ name: string; frame: Rect }[]> {
  return NSScreen.screens.map((s) => ({ name: s.localizedName ?? '', frame: s.frame }))
}

async function windowsByTitle() {
  const app = await NSApplication.shared
  const out = new Map<string, Awaited<typeof app.windows>[number]>()
  for (const w of await app.windows) out.set(await w.title, w)
  return out
}

export async function placeWindow(title: string, frame: Rect): Promise<boolean> {
  const w = (await windowsByTitle()).get(title)
  if (!w) return false
  await w.setFrameDisplay(frame, true)
  return true
}

export async function windowFrames(): Promise<Record<string, Rect>> {
  const out: Record<string, Rect> = {}
  for (const [title, w] of await windowsByTitle()) out[title] = await w.frame
  return out
}

/** Displays and their frames, e.g. "Built-in Retina Display@0,0,1512x982|DELL U2723QE@1512,0,2560x1440". */
export async function arrangementKey(): Promise<string> {
  return (await listScreens())
    .map((s) => `${s.name}@${s.frame.x},${s.frame.y},${s.frame.width}x${s.frame.height}`)
    .sort()
    .join('|')
}

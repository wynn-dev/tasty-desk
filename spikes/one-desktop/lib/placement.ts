/** Window placement: no-op off macOS (see placement.macos.ts). */
export interface Rect {
  x: number
  y: number
  width: number
  height: number
}
export async function listScreens(): Promise<{ name: string; frame: Rect }[]> {
  return []
}
export async function placeWindow(_title: string, _frame: Rect): Promise<boolean> {
  return false
}
export async function windowFrames(): Promise<Record<string, Rect>> {
  return {}
}
/** Key for "this monitor arrangement": layouts are saved per key. */
export async function arrangementKey(): Promise<string> {
  return 'default'
}

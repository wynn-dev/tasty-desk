// Small helpers for the standard WebSocket API so streams run unchanged on
// Node 22+, Bun, Electron and browser-like runtimes.

export type Timer = ReturnType<typeof setTimeout>

const decoder = new TextDecoder()

/** Text of a WebSocket message event payload (string, ArrayBuffer or a typed array). */
export function messageText(data: unknown): string {
  if (typeof data === 'string') return data
  if (data instanceof ArrayBuffer) return decoder.decode(data)
  if (ArrayBuffer.isView(data)) return decoder.decode(data)
  return String(data)
}

import type { WebContents } from 'electron'

/** Subscriptions belong to the document. Its WebContents survives a reload or renderer crash. */
export function onDocumentEnd(wc: WebContents, drop: (id: number) => void) {
  const id = wc.id
  const end = () => drop(id)
  wc.once('did-navigate', end)
  wc.once('render-process-gone', end)
  wc.once('destroyed', end)
  return () => {
    wc.off('did-navigate', end)
    wc.off('render-process-gone', end)
    wc.off('destroyed', end)
  }
}

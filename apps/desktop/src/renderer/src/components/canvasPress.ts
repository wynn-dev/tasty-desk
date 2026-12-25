/** A canvas is one DOM target even when two different cells are pressed and
 * released. Compare what each cell means, allowing its live price to tick. */
export function bindCanvasPress(
  canvas: HTMLCanvasElement,
  pick: (e: MouseEvent) => { key: string; act: () => void } | undefined,
  clear: () => void
) {
  let down: { id: number; target: ReturnType<typeof pick> } | undefined
  const start = (e: PointerEvent) => {
    // with Control held, a Mac's click is a right-click
    if (e.button === 0 && !e.ctrlKey && e.isPrimary) down = { id: e.pointerId, target: pick(e) }
  }
  const cancel = () => {
    if (down) clear()
    down = undefined
  }
  const release = (e: PointerEvent) => {
    if (e.pointerId !== down?.id) return
    const { target } = down
    // A captured pointer can be over a completely different panel by now.
    if (!target || e.button !== 0 || document.elementFromPoint(e.clientX, e.clientY) !== canvas || pick(e)?.key !== target.key) return cancel()
    down = undefined
    target.act()
  }
  // Keyboard and assistive activation have no pointer sequence.
  const click = (e: MouseEvent) => {
    if (!e.detail) pick(e)?.act()
  }
  canvas.addEventListener('pointerdown', start)
  canvas.addEventListener('click', click)
  window.addEventListener('pointerup', release, true)
  window.addEventListener('pointercancel', cancel, true)
  window.addEventListener('blur', cancel)
  return () => {
    cancel()
    canvas.removeEventListener('pointerdown', start)
    canvas.removeEventListener('click', click)
    window.removeEventListener('pointerup', release, true)
    window.removeEventListener('pointercancel', cancel, true)
    window.removeEventListener('blur', cancel)
  }
}

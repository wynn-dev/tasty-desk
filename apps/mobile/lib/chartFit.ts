// What fits on and beside the plot at its size.

/** below this the plot stops being readable */
const PLOT = 200

/** The legend stays off a plot it would cover: only the crosshair shows it there. */
export const legendFits = (width: number, height: number) => height >= PLOT && width >= 260

/** Points at 100%: a digit of a quote stat, a letter of its label, and the room around one. */
const STAT = { digit: 7.4, letter: 7.7, pad: 20 }

/** The quote stats' text scale: the reader's, or as much of it as shows every column whole. */
export function statsText(width: number, cells: readonly (readonly [label: string, value: string])[], columns: number, text: number): number {
  let need = 0
  for (let c = 0; c < columns; c++) need += Math.max(...cells.filter((_, i) => i % columns === c).map(([k, v]) => Math.max(k.length * STAT.letter, v.length * STAT.digit)))
  return Math.max(0.75, Math.min(text, Math.floor(((width - columns * STAT.pad) / need) * 100) / 100))
}

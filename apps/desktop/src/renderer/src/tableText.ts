import { tasty } from './api'
import type { MenuItem } from './components/ContextMenu'

// Copying what a table shows, as text a spreadsheet takes: a tab between
// cells, a line per row, the columns and the order on screen.

/** One cell: on one line, and a minus sign a spreadsheet reads as a number's. */
export const cellText = (text: string) => text.replace(/\s+/g, ' ').trim().replace(/−/g, '-')

export const rowsText = (rows: string[][]) => rows.map((r) => r.map(cellText).join('\t')).join('\n')

/** The rows of an HTML table as shown, without columns that have no heading (the buttons) and what opens between rows. */
function shownRows(table: HTMLTableElement, rows: Iterable<HTMLTableRowElement>) {
  const heads = table.tHead ? [...table.tHead.rows[0].cells] : undefined
  const cells = (tr: HTMLTableRowElement) =>
    [...tr.cells].flatMap((c, i) => (heads && !heads[i]?.textContent?.trim() ? [] : [c.querySelector('input')?.value ?? c.textContent ?? '']))
  return [...rows].filter((tr) => !heads || tr.cells.length === heads.length).map(cells)
}

/** For a table that draws only some of its rows, or draws them itself. */
export const copyItems = (row: () => string[], table: () => string[][]): MenuItem[] => [
  { label: 'Copy row', hint: '⌘C', act: () => tasty.copyText(rowsText([row()])) },
  { label: 'Copy table', act: () => tasty.copyText(rowsText(table())) }
]

/** The cells of one row of an HTML table; none for what is not a row of it, as a group's name. */
export const rowCells = (tr: HTMLTableRowElement): string[] | undefined => shownRows(tr.closest('table')!, [tr])[0]

/** "Copy row" and "Copy table" for a row of an HTML table. */
export function copyTableItems(row: Element | undefined): MenuItem[] {
  const tr = row as HTMLTableRowElement | undefined
  const table = tr?.closest('table')
  if (!tr || !table) return []
  return copyItems(() => rowCells(tr) ?? [], () => shownRows(table, table.rows))
}

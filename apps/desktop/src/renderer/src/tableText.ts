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

/** "Copy row" and "Copy table" for a row of an HTML table. */
export function copyTableItems(row: Element | undefined): MenuItem[] {
  const tr = row as HTMLTableRowElement | undefined
  const table = tr?.closest('table')
  if (!tr || !table) return []
  return [
    { label: 'Copy row', hint: '⌘C', act: () => tasty.copyText(rowsText(shownRows(table, [tr]))) },
    { label: 'Copy table', act: () => tasty.copyText(rowsText(shownRows(table, table.rows))) }
  ]
}

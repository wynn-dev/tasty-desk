import { expect, test, vi } from 'vitest'

vi.mock('../src/renderer/src/api', () => ({ tasty: {} }))
const { cellText, rowsText } = await import('../src/renderer/src/tableText')

test('a copied table is a tab between cells and a line per row, whatever the cells have in them', () => {
  expect(rowsText([['Symbol', 'P/L'], ['BRK/B\n Class\tB ', '−1,250.50']])).toBe('Symbol\tP/L\nBRK/B Class B\t-1,250.50')
  // an empty cell keeps the columns after it in place
  expect(rowsText([['a', '', 'c']])).toBe('a\t\tc')
  expect(cellText('  ')).toBe('')
})

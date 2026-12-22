// The content of a sheet, in the app's own light or dark: a sheet stands
// outside the desk, so it takes nothing from it.
import type { One } from 'one'
import type { ReactNode } from 'react'
import { useDark } from './theme'

export function SheetBody({ testID, style, children }: { testID?: string; style?: One.CSSProperties; children: ReactNode }) {
  return (
    <div className={useDark() ? 'td sheetBody' : 'td td-light sheetBody'} style={style} data-testid={testID}>
      {children}
    </div>
  )
}

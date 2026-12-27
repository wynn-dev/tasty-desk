// Where options or volatility cannot be shown: what is the matter, in the
// system's own view for it, and a way to try again where that can help.
import { iOS } from 'one/ios'

type Sign = 'square.stack.3d.up.slash' | 'exclamationmark.triangle' | 'wifi.slash'

export function Nothing({ title, symbol, why, height, onRetry }: { title: string; symbol: Sign; why?: string; height: number; onRetry?: () => void }) {
  return (
    <div data-testid="chain-nothing">
      <iOS.ContentUnavailableView title={title} systemImage={symbol} description={why} actions={onRetry ? [{ id: 'retry', label: 'Try again' }] : []} onAction={onRetry} style={{ height }} />
    </div>
  )
}

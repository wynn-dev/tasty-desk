// The indicators as the phone names them, the most used first.
import { getIndicator, type ChartTheme, type IndicatorConfig } from '@tasty-desk/charts'

export const INDICATORS: readonly (readonly [type: string, name: string])[] = [
  ['ema', 'EMA'],
  ['sma', 'SMA'],
  ['vwap', 'VWAP'],
  ['bb', 'Bollinger Bands'],
  ['rsi', 'RSI'],
  ['macd', 'MACD'],
  ['vprofile', 'Volume Profile'],
  ['supertrend', 'Supertrend'],
  ['ichimoku', 'Ichimoku Cloud'],
  ['stoch', 'Stochastic'],
  ['atr', 'ATR'],
  ['keltner', 'Keltner Channels'],
  ['donchian', 'Donchian Channels'],
  ['psar', 'Parabolic SAR'],
  ['adx', 'ADX / DMI'],
  ['cci', 'CCI'],
  ['obv', 'OBV'],
  ['wma', 'WMA']
]
const NAME = new Map(INDICATORS)
export const indicatorName = (type: string) => NAME.get(type) ?? getIndicator(type)?.name ?? type

/** Its numbers, as on its chip: "21", "12 26 9". A VWAP starts again each session. */
export function indicatorSetting({ type, params }: Pick<IndicatorConfig, 'type' | 'params'>): string {
  const d = getIndicator(type)
  if (!d) return ''
  if (type === 'vwap') return 'Session'
  const p = { ...d.defaults, ...params }
  return d.params.flatMap(({ key, kind }) => (kind === 'int' || kind === 'float' ? [String(p[key])] : [])).join(' ')
}

/** The colour of its first line on this chart. */
export function indicatorColor({ type, params, style }: IndicatorConfig, theme: ChartTheme): string {
  const d = getIndicator(type)
  const first = d?.outputs({ ...d.defaults, ...params }, theme)[0]
  return (first && style?.[first.key]?.color) ?? first?.color ?? theme.text
}

/** What was typed, as this setting can have it: undefined for no number at all. */
export function settingOf(text: string, { kind, min = -Infinity, max = Infinity }: { kind: string; min?: number; max?: number }): number | undefined {
  const v = Number(text.trim().replace(',', '.'))
  if (!text.trim() || !Number.isFinite(v)) return undefined
  return Math.max(min, Math.min(max, kind === 'int' ? Math.round(v) : v))
}

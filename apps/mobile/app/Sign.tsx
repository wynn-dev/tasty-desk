// One of the system's own symbols, in the app's colours.
import { iOS } from 'one/ios'
import type { ComponentProps } from 'react'
import { useDark } from './theme'

export type SignName = Exclude<Extract<NonNullable<ComponentProps<typeof iOS.Image>['systemName']>, string>, ''>

const TONES = {
  text: ['#f2f2f2', '#111111'],
  muted: ['#9a9a9e', '#66666a'],
  accent: ['#e8a93a', '#8f5e07'],
  /** on the amber fill */
  ink: ['#120d02', '#120d02'],
  down: ['#f0444f', '#cc2834']
} as const
export type SignTone = keyof typeof TONES

export function Sign({ name, size, tone = 'text' }: { name: SignName; size: number; tone?: SignTone }) {
  const [onDark, onLight] = TONES[tone]
  return <iOS.Image systemName={name} swiftStyle={{ fontSize: size, width: size + 8, height: size + 6, foregroundStyle: useDark() ? onDark : onLight }} />
}

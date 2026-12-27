// One of Apple's own symbols, in a colour of ours. A symbol takes no CSS
// variable, so its colour is picked here for dark and light.
import { iOS } from 'one/ios'
import { useDark } from './theme'

const TONES = {
  text: ['#f2f2f2', '#111111'],
  muted: ['#9a9a9e', '#66666a'],
  accent: ['#e8a93a', '#8f5e07'],
  up: ['#26b67c', '#0f7f54'],
  down: ['#f0444f', '#cc2834'],
  /** on the amber button */
  ink: ['#120d02', '#120d02']
} as const

type Name = 'faceid' | 'touchid' | 'opticid' | 'lock.fill' | 'chevron.up.chevron.down' | 'keyboard.chevron.compact.down' | 'xmark' | 'checkmark.circle.fill' | 'exclamationmark.triangle.fill' | 'questionmark.circle.fill' | 'minus' | 'plus'

export function Glyph({ name, size = 17, tone = 'muted', box = size + 7 }: { name: Name; size?: number; tone?: keyof typeof TONES; box?: number }) {
  return <iOS.Image systemName={name} swiftStyle={{ fontSize: size, width: box, height: box, foregroundStyle: TONES[tone][useDark() ? 0 : 1] }} />
}

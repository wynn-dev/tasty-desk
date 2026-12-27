// One floating notice: glass too dense to read through, a sign for what kind it is, what happened, and
// the button that closes it. Tapping the words opens what they are about.
import { iOS } from 'one/ios'
import * as UI from 'one/ui'
import type { ReactNode } from 'react'
import { useDark } from './theme'

const SIGNS = {
  ok: ['checkmark.circle.fill', '#1fb981', '#0b7f55'],
  wait: ['questionmark.circle.fill', '#e8a93a', '#8f5e07'],
  bad: ['xmark.circle.fill', '#f6465d', '#c0263b'],
  lost: ['exclamationmark.triangle.fill', '#f6465d', '#c0263b'],
  alert: ['bell.fill', '#e8a93a', '#8f5e07']
} as const
export type NoticeSign = keyof typeof SIGNS

/** `children`: under the title, and more buttons. */
export function NoticeStrip({ sign, title, children, onOpen, onClose, testID }: { sign: NoticeSign; title: string; children?: ReactNode; onOpen?: () => void; onClose?: () => void; testID: string }) {
  const dark = useDark()
  const [name, onDark, onLight] = SIGNS[sign]
  const words = (
    <>
      <span className="noticeTitle">{title}</span>
      {children}
    </>
  )
  return (
    <UI.Glass tint={dark ? 'rgba(30, 30, 32, 0.94)' : 'rgba(240, 240, 242, 0.96)'} className="notice" style={{ borderRadius: 22 }} role="alert" data-testid={testID}>
      <span className="noticeSign">
        <iOS.Image systemName={name} swiftStyle={{ fontSize: 21, width: 26, height: 26, foregroundStyle: dark ? onDark : onLight }} />
      </span>
      {onOpen ? (
        <button type="button" className="noticeWords" onClick={onOpen} data-testid={`${testID}-open`}>
          {words}
        </button>
      ) : (
        <div className="noticeWords">{words}</div>
      )}
      {onClose ? (
        <button type="button" className="noticeClose" onClick={onClose} aria-label="Close" data-testid={`${testID}-close`}>
          <iOS.Image systemName="xmark" swiftStyle={{ fontSize: 14, width: 18, height: 18, foregroundStyle: dark ? '#9a9a9e' : '#66666a' }} />
        </button>
      ) : null}
    </UI.Glass>
  )
}

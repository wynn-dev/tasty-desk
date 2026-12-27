import { iOS } from 'one/ios'

export function PairingIcon({ name, filled }: { filled?: boolean; name: 'qrcode.viewfinder' | 'doc.on.clipboard' | 'keyboard' }) {
  return <iOS.Image systemName={name} swiftStyle={{ fontSize: 17, foregroundStyle: filled ? '#120d02' : undefined }} style={{ width: 22, height: 22 }} />
}

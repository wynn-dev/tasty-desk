import { iOS } from 'one/ios'

export function PairingIcon({ name }: { name: 'qrcode.viewfinder' | 'doc.on.clipboard' | 'keyboard' }) {
  return <iOS.Image systemName={name} swiftStyle={{ fontSize: 17 }} style={{ width: 22, height: 22 }} />
}

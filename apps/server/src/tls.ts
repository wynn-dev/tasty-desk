import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { formatFingerprint, normalizeFingerprint } from '@tasty-desk/protocol'

export interface TlsInfo {
  cert: string
  key: string
  /** lowercase hex SHA-256 of the DER certificate */
  fingerprint: string
  selfSigned: boolean
  subject: string
  validTo: Date
  validFrom: Date
}

export function loadTls(certPath: string, keyPath: string): TlsInfo {
  const cert = readFileSync(certPath, 'utf8')
  const key = readFileSync(keyPath, 'utf8')
  const x = new X509Certificate(cert)
  return {
    cert,
    key,
    fingerprint: normalizeFingerprint(x.fingerprint256),
    selfSigned: x.issuer === x.subject,
    subject: x.subject.replace(/\n/g, ', '),
    validFrom: new Date(x.validFrom),
    validTo: new Date(x.validTo)
  }
}

export function describeTls(t: TlsInfo) {
  return `${t.subject}; ${t.selfSigned ? 'self-signed' : 'CA-signed'}; expires ${t.validTo.toISOString().slice(0, 10)}; SHA-256 ${formatFingerprint(t.fingerprint)}`
}

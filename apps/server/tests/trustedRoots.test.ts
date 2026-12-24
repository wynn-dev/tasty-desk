import { describe, expect, it } from 'bun:test'
import { X509Certificate } from 'node:crypto'
import tls from 'node:tls'
import { MIN_BUN, requireBun } from '../scripts/bunVersion'

// tdsrv reaches tastytrade over TLS with the certificate authorities built
// into Bun, and the released binary carries the list of the Bun that built it.
// Bun 1.4.4 removed three authorities that must no longer be trusted
// (https://github.com/oven-sh/bun/security/advisories/GHSA-26q8-h657-pf84).

const WITHDRAWN = ['emSign ECC Root CA - G3', 'emSign ECC Root CA - C3', 'emSign Root CA - C1']

describe('trusted certificate authorities', () => {
  it('this Bun does not trust the withdrawn authorities', () => {
    const subjects = tls.rootCertificates.map((pem) => new X509Certificate(pem).subject)
    expect(subjects.length).toBeGreaterThan(50)
    const trusted = WITHDRAWN.filter((name) => subjects.some((s) => s.split('\n').includes(`CN=${name}`)))
    expect(trusted).toEqual([])
  })

  it('the server build refuses a Bun older than .bun-version and names both versions', () => {
    expect(MIN_BUN).toMatch(/^\d+\.\d+\.\d+$/)
    expect(Bun.semver.order(MIN_BUN, '1.4.4')).toBeGreaterThanOrEqual(0)
    expect(() => requireBun('1.4.2')).toThrow(`Bun ${MIN_BUN} or newer (see .bun-version), but this is Bun 1.4.2`)
    expect(() => requireBun(MIN_BUN)).not.toThrow()
    expect(() => requireBun('99.0.0')).not.toThrow()
  })
})

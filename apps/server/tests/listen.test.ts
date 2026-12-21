import { describe, expect, it } from 'bun:test'
import { checkListen, classifyHost, clientIp } from '../src/listen'

describe('address classes', () => {
  it('classifies IPv4, IPv6 and names', () => {
    const cases: [string, string][] = [
      ['127.0.0.1', 'loopback'],
      ['127.9.9.9', 'loopback'],
      ['localhost', 'loopback'],
      ['::1', 'loopback'],
      ['[::1]', 'loopback'],
      ['::ffff:127.0.0.1', 'loopback'],
      ['0.0.0.0', 'any'],
      ['::', 'any'],
      ['10.1.2.3', 'private'],
      ['172.16.0.1', 'private'],
      ['172.31.255.255', 'private'],
      ['172.32.0.1', 'public'],
      ['192.168.1.10', 'private'],
      ['169.254.1.1', 'private'],
      ['100.64.0.1', 'tailnet'],
      ['100.101.102.103', 'tailnet'],
      ['100.128.0.1', 'public'],
      ['fd7a:115c:a1e0::1', 'tailnet'],
      ['fd12:3456::1', 'private'],
      ['fe80::1', 'private'],
      ['8.8.8.8', 'public'],
      ['2001:4860::8888', 'public'],
      ['desk.example.com', 'hostname']
    ]
    for (const [host, cls] of cases) expect(`${host} ${classifyHost(host)}`).toBe(`${host} ${cls}`)
  })
})

describe('listen safety', () => {
  const base = { tls: false, allowPrivateHttp: false, insecure: false }

  it('always allows TLS, and plain HTTP on loopback', () => {
    for (const host of ['0.0.0.0', '8.8.8.8', '192.168.1.2', 'desk.example.com'])
      expect(checkListen({ ...base, host, tls: true })).toMatchObject({ ok: true, scheme: 'https', warnings: [] })
    expect(checkListen({ ...base, host: '127.0.0.1' })).toMatchObject({ ok: true, scheme: 'http', warnings: [] })
    expect(checkListen({ ...base, host: '::1' }).ok).toBe(true)
  })

  it('needs --allow-private-http for LAN and tailnet HTTP', () => {
    for (const host of ['192.168.1.2', '10.0.0.5', '100.100.1.1', 'fd7a:115c:a1e0::5']) {
      const no = checkListen({ ...base, host })
      expect(no.ok).toBe(false)
      expect(no.error).toMatch(/--allow-private-http/)
      const yes = checkListen({ ...base, host, allowPrivateHttp: true })
      expect(yes.ok).toBe(true)
      expect(yes.warnings[0]).toMatch(/Plain HTTP/)
    }
  })

  it('refuses public or all-interface HTTP unless --insecure, then warns loudly', () => {
    for (const host of ['0.0.0.0', '::', '8.8.8.8', 'desk.example.com']) {
      const no = checkListen({ ...base, host, allowPrivateHttp: true })
      expect(no.ok).toBe(false)
      expect(no.error).toMatch(/--insecure/)
      const yes = checkListen({ ...base, host, insecure: true })
      expect(yes.ok).toBe(true)
      expect(yes.warnings[0]).toMatch(/^INSECURE/)
    }
  })
})

describe('client IP behind a proxy', () => {
  it('trusts X-Forwarded-For only from configured proxies', () => {
    expect(clientIp('203.0.113.9', '1.2.3.4', true, ['127.0.0.1'])).toBe('203.0.113.9')
    expect(clientIp('127.0.0.1', '1.2.3.4', false, ['127.0.0.1'])).toBe('127.0.0.1')
    expect(clientIp('127.0.0.1', '1.2.3.4', true, ['127.0.0.1'])).toBe('1.2.3.4')
    expect(clientIp('::ffff:127.0.0.1', '9.9.9.9, 1.2.3.4', true, ['127.0.0.1'])).toBe('1.2.3.4')
    // A client-supplied first hop cannot hide its real address behind the proxy chain.
    expect(clientIp('127.0.0.1', 'spoofed, 5.6.7.8, 127.0.0.1', true, ['127.0.0.1'])).toBe('5.6.7.8')
  })
})

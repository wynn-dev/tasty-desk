// Read-only App Store Connect lookups for release-ios.sh. Nothing here creates, changes or deletes anything.
//
//   node scripts/asc.mjs managed   the team's cloud-managed distribution certificates, one JSON line each;
//                                  fails unless one is valid for another 91 days
//   node scripts/asc.mjs account   every certificate and profile the API lists, one JSON line each
//
// ASC_KEY_FILE (the .p8), ASC_KEY_ID and APPLE_API_ISSUER say which key asks. Never prints the key.
import { createPrivateKey, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'

const TEAM_ID = 'G6U9X94K54'
const DAY = 24 * 60 * 60 * 1000

function token() {
  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const input = `${b64({ alg: 'ES256', kid: process.env.ASC_KEY_ID, typ: 'JWT' })}.${b64({ iss: process.env.APPLE_API_ISSUER, iat: now, exp: now + 600, aud: 'appstoreconnect-v1' })}`
  const key = createPrivateKey(readFileSync(process.env.ASC_KEY_FILE, 'utf8'))
  return `${input}.${sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
}

async function call(url, init = {}) {
  const res = await fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${token()}` } })
  const doc = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`${res.status} ${doc.errors?.[0]?.detail ?? res.statusText}`)
  if (!Array.isArray(doc.data)) throw new Error(`${url}: no list in the answer`)
  return doc
}

async function list(path) {
  const all = []
  for (let url = `https://api.appstoreconnect.apple.com/v1/${path}`; url; ) {
    const doc = await call(url)
    all.push(...doc.data)
    url = doc.links?.next
  }
  return all
}

const line = (d) => {
  const { name, serialNumber, certificateType, profileType, profileState, expirationDate } = d.attributes
  return JSON.stringify({ type: d.type, id: d.id, name, serialNumber, kind: certificateType ?? profileType, profileState, expirationDate })
}

const commands = {
  // The public API neither lists nor filters cloud-managed certificates, so this asks the way Xcode's export does: a
  // read, sent as a POST with a GET override.
  async managed() {
    const { data } = await call('https://appstoreconnect.apple.com/xcbuild/v1/certificates', {
      method: 'POST',
      headers: { 'content-type': 'application/vnd.api+json', accept: 'application/vnd.api+json', 'x-http-method-override': 'GET' },
      body: JSON.stringify({
        urlEncodedQueryParams: new URLSearchParams({ teamId: TEAM_ID, 'filter[certificateType]': 'DISTRIBUTION_MANAGED', limit: '200' }).toString(),
      }),
    })
    // Apple replaces a managed certificate at the first signing request in its last 90 days
    const valid = data.filter((d) => d.attributes.serialNumber && Date.parse(d.attributes.expirationDate) > Date.now() + 91 * DAY)
    if (!valid.length) throw new Error('no cloud-managed distribution certificate valid for another 91 days: signing would create one')
    return valid
  },
  async account() {
    // the overall list leaves out the profiles Xcode manages; each bundle id's own list has them
    const apps = await list('bundleIds?limit=200&fields[bundleIds]=identifier')
    const profiles = await Promise.all(apps.map((app) => list(`bundleIds/${app.id}/profiles?limit=200`)))
    return [...(await list('certificates?limit=200')), ...(await list('profiles?limit=200')), ...profiles.flat()]
  },
}

try {
  const run = commands[process.argv[2]]
  if (!run) throw new Error('usage: node scripts/asc.mjs managed|account')
  console.log([...new Set((await run()).map(line))].sort().join('\n'))
} catch (e) {
  console.error(`asc: ${e.message}`)
  process.exit(1)
}

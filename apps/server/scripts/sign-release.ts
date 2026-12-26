// Signs the checksums of a release, so that servers and apps install it by themselves:
//
//   bun apps/server/scripts/sign-release.ts <folder> <version>
//
// <folder> has every file of the release and their SHA256SUMS, all of them made
// before this. It writes the version into the first line of SHA256SUMS and the
// signature to SHA256SUMS.sig; upload both with the other files. Without
// arguments it only says whether the key is the right one.
//
// The private key comes from TDSRV_RELEASE_KEY_B64 (base64 of a PEM). It is
// never printed or written anywhere, and it does not belong in GitHub Actions:
// whoever can change a workflow could sign with it.
import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { assetName, signedChecksum, versionLine, versionOf } from '../src/update/release'
import { RELEASE_KEY } from '../src/version'

export const publicHalf = (key: KeyObject) => createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64')

/** SHA256SUMS with its version in the first line, and the signature over exactly that. */
export function signSums(sums: string, version: string, key: KeyObject): { sums: string; signature: string } {
  const [first, ...rest] = sums.split('\n')
  const signed = [versionLine(version), ...(first.startsWith('# Tasty Desk ') ? rest : [first, ...rest])].join('\n')
  return { sums: signed, signature: `${sign(null, Buffer.from(signed), key).toString('base64')}\n` }
}

async function main([where, version]: string[]) {
  if (process.env.GITHUB_ACTIONS) throw new Error('The release key is not used in GitHub Actions.')
  const secret = process.env.TDSRV_RELEASE_KEY_B64
  if (!secret) throw new Error('TDSRV_RELEASE_KEY_B64 is not set.')
  let key: KeyObject
  try {
    key = createPrivateKey(Buffer.from(secret, 'base64'))
  } catch {
    // Without the cause: it may quote what it could not read.
    throw new Error('TDSRV_RELEASE_KEY_B64 is not the base64 of a private key in PEM.')
  }
  if (publicHalf(key) !== RELEASE_KEY) throw new Error('This is not the key that tdsrv trusts (RELEASE_KEY in src/version.ts).')
  console.log('The key is the one that tdsrv trusts.')
  if (!where) return
  const folder = resolve(where)
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error('Usage: bun apps/server/scripts/sign-release.ts <folder> <version, like 1.2.3>')

  const path = join(folder, 'SHA256SUMS')
  const { sums, signature } = signSums(readFileSync(path, 'utf8'), version, key)
  let files = 0
  for (const line of sums.split('\n').slice(1).filter(Boolean)) {
    const [, sha, name] = /^([0-9a-f]{64}) [ *]([^/]+)$/.exec(line) ?? []
    if (!name) throw new Error(`SHA256SUMS has a line that is no checksum: ${line}`)
    if (createHash('sha256').update(readFileSync(join(folder, name))).digest('hex') !== sha) throw new Error(`${name} is not the file whose checksum is in SHA256SUMS.`)
    files++
    if (name === assetName()) {
      const says = await versionOf(join(folder, name))
      if (says !== version) throw new Error(`${name} says it is version ${says}, not ${version}.`)
    }
  }
  if (!sums.includes('  tdsrv-linux-x64\n')) throw new Error('SHA256SUMS does not list tdsrv-linux-x64: servers would not find an update in this release.')
  signedChecksum(Buffer.from(sums), signature, RELEASE_KEY, version, 'tdsrv-linux-x64')
  writeFileSync(path, sums)
  writeFileSync(`${path}.sig`, signature)
  console.log(`Signed ${files} files as version ${version}: upload SHA256SUMS and SHA256SUMS.sig.`)
}

if (import.meta.main)
  main(process.argv.slice(2)).catch((e) => {
    console.error((e as Error).message)
    process.exit(1)
  })

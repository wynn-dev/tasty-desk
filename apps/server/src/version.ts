import pkg from '../package.json'

/**
 * Set only by the build of the update test (`--define`, see
 * scripts/try-update.ts): it plays another version, looks at its own releases
 * and trusts its own key. A release is built without it, and nothing can
 * change these three in a program once it is built.
 */
declare const TDSRV_TEST_BUILD: { version: string; api: string; key: string } | undefined
const test = typeof TDSRV_TEST_BUILD === 'undefined' ? undefined : TDSRV_TEST_BUILD

export const VERSION: string = test?.version ?? pkg.version
/** GitHub's list of releases, newest first. */
export const RELEASES_API = test?.api ?? 'https://api.github.com/repos/wynn-dev/tasty-desk/releases?per_page=30'
/** Signs SHA256SUMS of every release (Ed25519, SPKI). Its private half is used only when a release is made. */
export const RELEASE_KEY = test?.key ?? 'MCowBQYDK2VwAyEAL2Ey30BLCnjntXKzRaft+LIjZQc/22FcskJ4+4NfBXo='

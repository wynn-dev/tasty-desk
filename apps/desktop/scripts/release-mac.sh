#!/usr/bin/env bash
# Build, sign with Developer ID, notarize and staple the macOS app (arm64 + x64).
#
# Run from a clean checkout of a commit on origin/main whose GitHub checks are
# green, with APPLE_API_ISSUER and either:
#   MACOS_CERT_P12_BASE64, MACOS_CERT_PASSWORD, APPLE_ASC_KEY_BUNDLE_B64
#   (base64 of AuthKey_<id>.p8 filename, newline, then the private key), or
#   CSC_NAME (login keychain), APPLE_API_KEY (.p8 path), APPLE_API_KEY_ID.
set +x
set -euo pipefail
export -n MACOS_CERT_P12_BASE64 MACOS_CERT_PASSWORD APPLE_ASC_KEY_BUNDLE_B64

fail() { echo "$*" >&2; exit 1; }
[[ $# == 0 ]] || fail 'Release builds take no arguments.'
root=$(git rev-parse --show-toplevel)
cd "$root/apps/desktop"
changes=$(git status --porcelain --untracked-files=all)
[[ -z $changes ]] || fail 'Release requires a clean working tree.'
git fetch --quiet origin refs/heads/main
commit=$(git rev-parse --verify HEAD)
git merge-base --is-ancestor "$commit" FETCH_HEAD || fail "Release requires a commit on origin/main; $commit is not."
# The newest run of each check on this very commit; none at all means they have not started.
# shellcheck disable=SC2016
curl -fsS "https://api.github.com/repos/wynn-dev/tasty-desk/commits/$commit/check-runs?per_page=100" | node -e '
  const runs = JSON.parse(require("fs").readFileSync(0, "utf8")).check_runs
  for (const r of runs) console.log(`check ${r.name}: ${r.conclusion ?? r.status}`)
  process.exit(runs.length && runs.every((r) => r.conclusion === "success") ? 0 : 1)
' || fail "Release requires green GitHub checks on $commit."
version=$(node -p 'require("./package.json").version')
echo "Building Tasty Desk $version from $commit"

: "${APPLE_API_ISSUER:?issuer id}"
if [[ -n ${MACOS_CERT_P12_BASE64-}${MACOS_CERT_PASSWORD-}${APPLE_ASC_KEY_BUNDLE_B64-} ]]; then
  : "${MACOS_CERT_P12_BASE64:?certificate}" "${MACOS_CERT_PASSWORD:?certificate password}" "${APPLE_ASC_KEY_BUNDLE_B64:?API key bundle}"
else
  : "${APPLE_API_KEY:?path to the .p8 key}" "${APPLE_API_KEY_ID:?key id}" "${CSC_NAME:?Developer ID identity, e.g. Acme Inc (TEAMID)}"
  [[ -f $APPLE_API_KEY ]] || fail 'API key file not found.'
fi

private=$(mktemp -d)
cleanup() {
  local status=$?
  trap - EXIT HUP INT TERM
  if [[ -f $private/signing.keychain-db ]]; then
    security delete-keychain "$private/signing.keychain-db" || status=1
    security list-keychains -d user -s "${keychains[@]}" || status=1
  fi
  rm -rf "$private" || status=1
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

if ! command -v pnpm >/dev/null; then
  corepack enable --install-directory "$private" pnpm
  export PATH="$private:$PATH"
fi
pnpm --filter tasty-desk... install --frozen-lockfile
pnpm build

sign=(codesign --force --timestamp)
if [[ -n ${MACOS_CERT_P12_BASE64-} ]]; then
  old_umask=$(umask)
  umask 077
  export CSC_KEYCHAIN="$private/signing.keychain-db"
  sign+=(--keychain "$CSC_KEYCHAIN")

  printf '%s' "$APPLE_ASC_KEY_BUNDLE_B64" | base64 -D > "$private/bundle"
  IFS= read -r filename < "$private/bundle"
  [[ $filename =~ ^AuthKey_([[:alnum:]]+)\.p8$ ]] || fail 'Invalid API key bundle filename.'
  APPLE_API_KEY_ID=${BASH_REMATCH[1]}
  APPLE_API_KEY="$private/key.p8"
  tail -n +2 "$private/bundle" > "$APPLE_API_KEY"
  printf '%s' "$MACOS_CERT_PASSWORD" > "$private/password"
  printf '%s' "$MACOS_CERT_P12_BASE64" | base64 -D > "$private/id.p12"
  unset MACOS_CERT_PASSWORD MACOS_CERT_P12_BASE64 APPLE_ASC_KEY_BUNDLE_B64
  /usr/bin/openssl pkcs12 -in "$private/id.p12" -passin "file:$private/password" -nodes -out "$private/id.pem"

  security list-keychains -d user > "$private/search-list"
  keychains=()
  while IFS= read -r path; do
    keychains+=("$path")
  done < <(sed -E 's/^[[:space:]]*"(.*)"$/\1/' "$private/search-list")
  [[ ${#keychains[@]} -gt 0 ]] || fail 'Cannot read the user keychain search list.'
  password=$(openssl rand -hex 32)
  printf 'create-keychain -p %s "%s"\n' "$password" "$CSC_KEYCHAIN" | security -i >/dev/null 2>&1 || fail 'Cannot create signing keychain.'
  security set-keychain-settings -lut 7200 "$CSC_KEYCHAIN"
  security list-keychains -d user -s "$CSC_KEYCHAIN" "${keychains[@]}"
  security import "$private/id.pem" -k "$CSC_KEYCHAIN" -f pemseq -T /usr/bin/codesign
  rm -f "$private"/{bundle,password,id.p12,id.pem}
  printf 'set-key-partition-list -S apple-tool:,apple: -s -k %s "%s"\n' "$password" "$CSC_KEYCHAIN" | security -i >/dev/null 2>&1 || fail 'Cannot grant codesign access.'
  unset password
  CSC_NAME=$(security find-identity -v -p codesigning "$CSC_KEYCHAIN" | sed -n 's/.*"Developer ID Application: \(.*\)"$/\1/p')
  [[ -n $CSC_NAME && $CSC_NAME != *$'\n'* ]] || fail 'Expected one valid Developer ID Application identity.'
  umask "$old_umask"
fi

export APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER CSC_NAME
export CSC_IDENTITY_AUTO_DISCOVERY=true
# Only an app built here updates itself: from these releases, whose SHA256SUMS
# is signed with the private half of this key (src/main/updates.ts).
releases=https://api.github.com/repos/wynn-dev/tasty-desk/releases
pnpm exec electron-builder --mac --publish never \
  -c.extraMetadata.updates.releases="$releases" \
  -c.extraMetadata.updates.key=MCowBQYDK2VwAyEAL2Ey30BLCnjntXKzRaft+LIjZQc/22FcskJ4+4NfBXo= \
  -c.forceCodeSigning=true \
  -c.mac.identity="$CSC_NAME" \
  -c.mac.hardenedRuntime=true \
  -c.mac.gatekeeperAssess=false \
  -c.mac.entitlements=build/entitlements.mac.plist \
  -c.mac.entitlementsInherit=build/entitlements.mac.plist \
  -c.mac.notarize=true

# The apps inside are stapled; sign and notarize the disk images too so the
# download itself passes Gatekeeper.
for arch in arm64 x64; do
  base="dist/Tasty-Desk-$version-$arch"
  dmg="$base.dmg"
  [[ -f $dmg && -f $base.zip ]] || fail "Missing $arch artifacts for $version."
  echo "== $dmg"
  "${sign[@]}" --sign "Developer ID Application: $CSC_NAME" "$dmg"
  xcrun notarytool submit "$dmg" --key "$APPLE_API_KEY" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER" --wait
  xcrun stapler staple "$dmg"
  codesign --verify --strict "$dmg"
  xcrun stapler validate "$dmg"
  spctl -a -t open --context context:primary-signature -vv "$dmg"

  echo "== $base.zip"
  ditto -x -k "$base.zip" "$private/$arch"
  app="$private/$arch/Tasty Desk.app"
  plist="$app/Contents/Info.plist"
  [[ $(plutil -extract CFBundleShortVersionString raw "$plist") == "$version" ]] || fail 'App version mismatch.'
  [[ $(plutil -extract CFBundleDisplayName raw "$plist") == 'Tasty Desk' ]] || fail 'App name mismatch.'
  [[ $(lipo -archs "$app/Contents/MacOS/Tasty Desk") == "${arch/x64/x86_64}" ]] || fail 'App architecture mismatch.'
  grep -aqF "\"$releases\"" "$app/Contents/Resources/app.asar" || fail "The $arch app would not find its updates."
  # Read back from the built app: it must refuse to run as Node, with Node's debugger or from changed code.
  node scripts/check-fuses.mjs "$app" || fail "Wrong Electron fuses in the $arch app."
  codesign --verify --deep --strict "$app"
  xcrun stapler validate "$app"
  spctl --assess --type execute -vv "$app"
done

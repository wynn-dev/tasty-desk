#!/usr/bin/env bash
# Build, sign with Developer ID, notarize and staple the macOS app (arm64 + x64).
#
# Needs, on the release Mac only (never in the repo):
#   - a "Developer ID Application" certificate in the login keychain
#   - an App Store Connect API key (.p8) with at least the Developer role
#
#   APPLE_API_KEY=/path/AuthKey_XXXX.p8 APPLE_API_KEY_ID=XXXX APPLE_API_ISSUER=<issuer uuid> \
#   CSC_NAME="Your Company (TEAMID)" scripts/release-mac.sh
set -euo pipefail
: "${APPLE_API_KEY:?path to the .p8 key}" "${APPLE_API_KEY_ID:?key id}" "${APPLE_API_ISSUER:?issuer id}" "${CSC_NAME:?Developer ID identity, e.g. Acme Inc (TEAMID)}"
[ -f "$APPLE_API_KEY" ] || { echo "key file not found: $APPLE_API_KEY" >&2; exit 1; }
export APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER CSC_NAME
export CSC_IDENTITY_AUTO_DISCOVERY=true
cd "$(dirname "$0")/.."   # apps/desktop

pnpm build
pnpm exec electron-builder --mac --publish never \
  -c.mac.identity="$CSC_NAME" \
  -c.mac.hardenedRuntime=true \
  -c.mac.gatekeeperAssess=false \
  -c.mac.entitlements=build/entitlements.mac.plist \
  -c.mac.entitlementsInherit=build/entitlements.mac.plist \
  -c.mac.notarize=true "$@"

# The apps inside are stapled; sign and notarize the disk images too so the
# download itself passes Gatekeeper.
for dmg in dist/*.dmg; do
  echo "== $dmg"
  codesign --force --sign "Developer ID Application: $CSC_NAME" --timestamp "$dmg"
  xcrun notarytool submit "$dmg" --key "$APPLE_API_KEY" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER" --wait
  xcrun stapler staple "$dmg"
  spctl -a -t open --context context:primary-signature -vv "$dmg"
done

for app in dist/mac*/*.app; do
  echo "== $app"
  codesign --verify --deep --strict "$app"
  xcrun stapler validate "$app"
  spctl --assess --type execute -vv "$app"
done

#!/usr/bin/env bash
# Build, sign, check and validate the iPhone app; with --upload, send it to TestFlight (internal testing only).
#
#   scripts/release-ios.sh <build-number>             # everything but the upload
#   scripts/release-ios.sh <build-number> --upload
#
# Needs a Mac with Xcode 27, Node, pnpm and One CLI 3.18. No certificate or profile has to be installed: Apple signs
# with the team's cloud-managed Apple Distribution certificate. The API keys come from the environment, never from the
# repo or a command line:
#   APPLE_API_ISSUER                 the issuer id
#   APPLE_ASC_KEY_BUNDLE_B64         an App Manager key: account lists, validation and upload
#   APPLE_ASC_ADMIN_KEY_BUNDLE_B64   an Admin key, for signing only: Apple refuses cloud signing to App Manager keys
# Each bundle is base64 of the key's file name (AuthKey_<key id>.p8), a newline, and the file's text.
set -euo pipefail

BUNDLE_ID=dev.wynn.tastydesk
TEAM_ID=G6U9X94K54
REPO=https://github.com/wynn-dev/tasty-desk

die() { echo "release-ios: $*" >&2; exit 1; }
step() { echo "== $*"; }

BUILD=${1:-}
[[ $BUILD =~ ^[1-9][0-9]*$ ]] || die "usage: scripts/release-ios.sh <build-number> [--upload]"
case "${2:-}" in
  '') UPLOAD= ;;
  --upload) UPLOAD=1 ;;
  *) die "unknown option $2" ;;
esac
: "${APPLE_API_ISSUER:?the App Store Connect issuer id}" "${APPLE_ASC_KEY_BUNDLE_B64:?the App Manager key, see the top of this script}" \
  "${APPLE_ASC_ADMIN_KEY_BUNDLE_B64:?the Admin key for signing, see the top of this script}"
export APPLE_API_ISSUER
cd "$(dirname "$0")/.."   # apps/mobile

step "Source"
[ -z "${TD_TEST_HOOKS:-}" ] || die "TD_TEST_HOOKS is set: a release never has test hooks"
[ -z "$(git status --porcelain)" ] || die "uncommitted changes: release a clean checkout of main"
git fetch --quiet "$REPO" main
git merge-base --is-ancestor HEAD FETCH_HEAD || die "$(git rev-parse --short HEAD) is not on main"
COMMIT=$(git rev-parse HEAD)
if [ -n "$UPLOAD" ]; then
  # the newest run of each check on this very commit; none at all means they have not started
  # shellcheck disable=SC2016
  curl -fsS "https://api.github.com/repos/${REPO#https://github.com/}/commits/$COMMIT/check-runs?per_page=100" | node -e '
    const runs = JSON.parse(require("fs").readFileSync(0, "utf8")).check_runs
    for (const r of runs) console.log(`check ${r.name}: ${r.conclusion ?? r.status}`)
    process.exit(runs.length && runs.every((r) => r.conclusion === "success") ? 0 : 1)
  ' || die "the GitHub checks of $COMMIT have not all passed: upload a commit of main whose checks are green"
fi
echo "commit $COMMIT, build $BUILD"

umask 077
WORK=$(mktemp -d "${TMPDIR:-/tmp}/tastydesk-release.XXXXXX")
KEYS=$(mktemp -d "${TMPDIR:-/tmp}/tastydesk-key.XXXXXX")
# One builds in .one/native (gigabytes): remove it too, unless it was there before
NATIVE=$PWD/.one/native
[ ! -e "$NATIVE" ] || NATIVE=
trap 'rm -rf "$KEYS" "$WORK" ${NATIVE:+"$NATIVE"}' EXIT
trap 'exit 1' HUP INT TERM

# kept in shell variables, so the build tools below don't get the keys
KEY_BUNDLE=$APPLE_ASC_KEY_BUNDLE_B64 ADMIN_BUNDLE=$APPLE_ASC_ADMIN_KEY_BUNDLE_B64
unset APPLE_ASC_KEY_BUNDLE_B64 APPLE_ASC_ADMIN_KEY_BUNDLE_B64

# use_key <bundle>: writes the key to a private file, for ASC_KEY_FILE and ASC_KEY_ID
use_key() {
  local name
  name=$(printf %s "$1" | base64 -D | head -1 | tr -d '\r')
  [[ $name =~ ^AuthKey_([A-Z0-9]+)\.p8$ ]] || die "a key bundle's first line is not AuthKey_<key id>.p8"
  export ASC_KEY_ID=${BASH_REMATCH[1]} ASC_KEY_FILE=$KEYS/$name
  printf %s "$1" | base64 -D | tail -n +2 > "$ASC_KEY_FILE"
  openssl pkey -in "$ASC_KEY_FILE" -noout 2>/dev/null || die "a key bundle holds no valid private key"
}
drop_key() { rm -f "$ASC_KEY_FILE"; unset ASC_KEY_ID ASC_KEY_FILE; }

step "Archive"
(cd ../.. && pnpm install --frozen-lockfile --ignore-scripts --filter '@tasty-desk/mobile...')
one check   # also writes the generated types a fresh checkout lacks
one release ios --build-number "$BUILD" --expected-bundle-id "$BUNDLE_ID" --archive-only --out "$WORK/archive"
ARCHIVE=$(find "$WORK/archive" -name '*.xcarchive' -prune)
[ -d "$ARCHIVE" ] || die "expected one archive, found: ${ARCHIVE:-none}"
node scripts/check-ios-privacy.mjs "$(find "$ARCHIVE/Products/Applications" -maxdepth 1 -name '*.app')"

step "Signing certificate"
use_key "$KEY_BUNDLE"
node scripts/asc.mjs account > "$WORK/account-before"
drop_key
# Without a managed certificate Xcode would create one, and this account signs other apps: stop instead.
use_key "$ADMIN_BUNDLE"
node scripts/asc.mjs managed > "$WORK/managed-before" || die "not signing"
cat "$WORK/managed-before"

step "Sign"
# Automatic signing with the API key: Xcode signs with the team's cloud-managed certificate and makes the App Store
# profile for this bundle id when there is none. One only makes the archive, whose ad-hoc signature is replaced here.
cat > "$WORK/ExportOptions.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>export</string>
  <key>teamID</key><string>$TEAM_ID</string>
  <key>signingStyle</key><string>automatic</string>
  <key>manageAppVersionAndBuildNumber</key><false/>
  <key>uploadSymbols</key><true/>
  <key>testFlightInternalTestingOnly</key><true/>
</dict></plist>
EOF
EXPORT_FAILED=
xcodebuild -exportArchive -archivePath "$ARCHIVE" -exportOptionsPlist "$WORK/ExportOptions.plist" \
  -exportPath "$WORK/export" -allowProvisioningUpdates \
  -authenticationKeyPath "$ASC_KEY_FILE" -authenticationKeyID "$ASC_KEY_ID" -authenticationKeyIssuerID "$APPLE_API_ISSUER" || EXPORT_FAILED=1
node scripts/asc.mjs managed > "$WORK/managed-after" || die "could not list the managed certificates after signing"
drop_key
use_key "$KEY_BUNDLE"
node scripts/asc.mjs account > "$WORK/account-after"
drop_key
# also after a failed export: it can change the account too. A new profile for this app is expected the first time.
diff "$WORK/managed-before" "$WORK/managed-after" || die "signing changed the team's managed certificates"
diff "$WORK/account-before" "$WORK/account-after" > "$WORK/account.diff" || { echo "the account changed:"; cat "$WORK/account.diff"; }
! grep -q '"type":"certificates"' "$WORK/account.diff" || die "signing changed the team's certificates"
[ -z "$EXPORT_FAILED" ] || die "the export failed"
IPA=$(find "$WORK/export" -name '*.ipa')
[ -f "$IPA" ] || die "expected one .ipa, found: ${IPA:-none}"

step "Check $IPA"
unzip -q "$IPA" -d "$WORK/ipa"
APP=$(find "$WORK/ipa/Payload" -maxdepth 1 -name '*.app')
node scripts/check-ios-privacy.mjs "$APP"
info() { plutil -extract "$1" raw "$APP/Info.plist"; }
[ "$(info CFBundleIdentifier)" = "$BUNDLE_ID" ] || die "wrong bundle id: $(info CFBundleIdentifier)"
[ "$(info CFBundleVersion)" = "$BUILD" ] || die "wrong build number: $(info CFBundleVersion)"

codesign --verify --deep --strict --verbose=2 "$APP"
SIGNATURE=$(codesign -dvv "$APP" 2>&1)
grep -E '^(Authority|TeamIdentifier)=' <<<"$SIGNATURE"
grep -q "^TeamIdentifier=$TEAM_ID$" <<<"$SIGNATURE" || die "not signed by team $TEAM_ID"
grep -q '^Authority=Apple Distribution: ' <<<"$SIGNATURE" || die "not signed with an Apple Distribution certificate"
(cd "$WORK" && codesign -d --extract-certificates "$APP" 2>/dev/null)
openssl x509 -inform DER -in "$WORK/codesign0" -noout -serial -dates
SERIAL=$(openssl x509 -inform DER -in "$WORK/codesign0" -noout -serial | sed 's/^serial=0*//')
grep -qiE "\"serialNumber\":\"0*$SERIAL\"" "$WORK/managed-before" || die "not signed with the managed certificate listed above"

# exactly what a TestFlight build of this app needs: anything else is a debug build or a capability nobody asked for
codesign -d --entitlements - --xml "$APP" 2>/dev/null | plutil -convert json -o "$WORK/entitlements.json" -
cat "$WORK/entitlements.json"; echo
node - "$WORK/entitlements.json" "$TEAM_ID" "$BUNDLE_ID" <<'JS' || die "unexpected entitlements"
const [file, team, bundle] = process.argv.slice(2)
const want = {
  'application-identifier': `${team}.${bundle}`,
  'beta-reports-active': true,
  'com.apple.developer.team-identifier': team,
  'get-task-allow': false,
}
const sorted = (o) => JSON.stringify(Object.entries(o).sort())
process.exit(sorted(JSON.parse(require('fs').readFileSync(file, 'utf8'))) === sorted(want) ? 0 : 1)
JS

# strings only a TD_TEST_HOOKS=1 build contains (app/App.tsx, lib/fixtures.ts, lib/device.ts)
for marker in fixture-cmd 'Test iPhone' td.test.biometry; do
  ! grep -rqaF -- "$marker" "$APP" || die "the build has test hooks ($marker)"
done
echo "no test hooks"

step "Validate with Apple"
use_key "$KEY_BUNDLE"
AUTH=(--api-key "$ASC_KEY_ID" --api-issuer "$APPLE_API_ISSUER" --p8-file-path "$ASC_KEY_FILE")
xcrun altool --validate-app "$IPA" "${AUTH[@]}"

if [ -z "$UPLOAD" ]; then
  echo "Build $BUILD is signed and valid. Not uploaded, and the build output is removed."
  exit 0
fi
step "Upload to TestFlight"
xcrun altool --upload-package "$IPA" "${AUTH[@]}"
echo "Uploaded build $BUILD. It shows in TestFlight once Apple has processed it."

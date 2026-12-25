#!/bin/sh
# Get a booted iPhone simulator ready for `one test` (once per boot).
#   scripts/sim-for-tests.sh <udid>
#
# - One's test runner sends touches through CoreSimulator's old HID channel.
#   Once the simulator's dtuhidd has run (Device Hub, or another tool driving
#   the simulator), it ignores that channel: every touch "succeeds", the app
#   sees none, and tests end with "did not acknowledge settle".
# - Static text is only in the accessibility tree, which getByText reads, while
#   accessibility is on.
# - A link opened from outside the app (simctl openurl, as the pairing suite
#   does) is asked about once per simulator: "Open in Tasty Desk?". Left
#   unanswered it takes every later touch. The answer is given here.
set -eu
udid=${1:?usage: scripts/sim-for-tests.sh <booted simulator udid>}
sim() { xcrun simctl spawn "$udid" "$@"; }

for key in AccessibilityEnabled ApplicationAccessibilityEnabled; do
  sim defaults write com.apple.Accessibility "$key" -bool true
done
sim defaults write com.apple.launchservices.schemeapproval 'com.apple.CoreSimulator.CoreSimulatorBridge-->tastydesk' -string dev.wynn.tastydesk

if sim launchctl list | grep -q com.apple.coredevice.dtuhidd; then
  sim launchctl bootout system/com.apple.coredevice.dtuhidd 2>/dev/null
  # restarts SpringBoard too
  sim launchctl kickstart -k user/foreground/com.apple.backboardd
  sleep 12
fi

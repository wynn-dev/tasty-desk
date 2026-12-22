#!/bin/zsh
# Startup budgets on a simulator (see docs/PERFORMANCE.md).
# Needs: a paired app with lock-on-open off, a running tdsrv, AGENT_DEVICE set to
# the agent-device command bound to the simulator, UDID of that simulator.
#   cold:   relaunch the app N times; the app logs a TDPERF line per milestone
#   resume: background it for 10 s, bring it back; the app logs the resume time
AD=${AGENT_DEVICE:?set AGENT_DEVICE}; UDID=${UDID:?set UDID}; N=${N:-8}
LOG=$(mktemp)
xcrun simctl spawn $UDID log stream --style compact --predicate 'process == "TastyDesk"' > $LOG 2>/dev/null &
STREAM=$!
sleep 2
for i in $(seq 1 $N); do
  $AD open dev.wynn.tastydesk --relaunch >/dev/null 2>&1
  sleep 4
done
for i in $(seq 1 $N); do
  $AD home >/dev/null 2>&1; sleep 10
  $AD open dev.wynn.tastydesk >/dev/null 2>&1; sleep 3
done
sleep 1; kill $STREAM
# cold launches: the line that reports firstLive; resumes: lines with a resume time
grep -o 'TDPERF {.*}' $LOG | sed 's/^TDPERF //' | awk '/"firstLive"/ && !/"resume"/ {print "cold   " $0} /"resume"/ {print "resume " $0}'

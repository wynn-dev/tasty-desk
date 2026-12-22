#!/bin/zsh
# usage: td-bench.sh <mode> <rate>   (inner Duo screen; 20 s run, CPU over the middle 15 s)
AD=${AGENT_DEVICE:?set AGENT_DEVICE to the agent-device command bound to an unfolded iPhone Duo simulator}
MODE=$1; RATE=${2:-900}
$AD open dev.wynn.tastydesk "tastydesk:///bench?mode=$MODE&seconds=20&rate=$RATE" --relaunch >/dev/null 2>&1
sleep 1.5; $AD press 785 341 >/dev/null 2>&1
sleep 3
PID=$(pgrep -f "Tasty Desk.app/TastyDesk" | head -1)
secs() { awk -F'[:.]' '{ if (NF==4) printf "%.2f\n", $1*3600+$2*60+$3+$4/100; else printf "%.2f\n", $1*60+$2+$3/100 }' }
app() { ps -o cputime= -p $PID | secs }
# the simulator's own system processes (backboardd = render server, SpringBoard, ...)
sim() { ps -A -o cputime=,command= | grep -E "simruntime|CoreSimulator" | grep -v TastyDesk | grep -v grep | awk '{print $1}' | secs | awk '{s+=$1} END {printf "%.2f", s}' }
a0=$(app); s0=$(sim); sleep 15; a1=$(app); s1=$(sim)
sleep 5
RES=$($AD snapshot 2>&1 | grep -o '{"frames[^}]*}' | head -1)
echo "$MODE rate=$RATE app=$(echo "scale=1; ($a1-$a0)*100/15" | bc)% sim=$(echo "scale=1; ($s1-$s0)*100/15" | bc)% $RES"

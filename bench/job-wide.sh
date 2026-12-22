export MODE=wide ROUNDS=3 ORDER='before after after5'
set -eu
export ELECTRON_DISABLE_SANDBOX=1
MAIN=381f835373e33ee6d73700a9c0af7cc28b6a7e7a; HEAD_SHA=8c06f1590f6a337bbc353b0491bb1c0f57f58418
D=$(mktemp -d); cd $D
for d in before after after5; do git clone -q https://github.com/wynn-dev/tasty-desk.git $d; done
(cd before; git checkout -q $MAIN; git show d3793b0 -- apps/desktop/src/renderer/src/styles.css | git apply)
for d in after after5; do (cd $d; git checkout -q $HEAD_SHA; git -c user.name=b -c user.email=b@b merge -q $MAIN -m m); done
sed -i "s/^export const DEFAULT_CHAIN_COLUMNS.*/export const DEFAULT_CHAIN_COLUMNS: readonly ChainColumnId[] = ['oi', 'iv', 'delta', 'bid', 'ask']/" after5/packages/core/src/options/chainView.ts
for d in before after after5; do
  if [ "$MODE" = wide ]; then python3 - $d/apps/desktop/src/main/bench.ts <<'P'
import re,sys
p=sys.argv[1]; s=open(p).read()
for w,sym in (("w1","SPY"),("w2","QQQ")):
    s,n=re.subn(r"const "+w+r": PanelSeed\[\] = \[.*?\n  \]","const "+w+": PanelSeed[] = [{ component: 'chain', params: { link: 'none', symbol: '"+sym+"', window: 40 } }]",s,flags=re.S)
    assert n==1
open(p,"w").write(s)
P
  fi
  (cd $d; pnpm install --frozen-lockfile >$D/$d.i 2>&1 || { tail -30 $D/$d.i; exit 1; }; cd apps/desktop; npx electron-vite build --minify false >$D/$d.b 2>&1 || { tail -30 $D/$d.b; exit 1; })
done
bench() { echo "## $1" | tee -a $D/nums; (cd $1/apps/desktop; XDG_DATA_HOME=$(mktemp -d) xvfb-run -a -s "-screen 0 1920x1200x24" node scripts/bench.mjs --no-build --runs 1 --out $D/r-$1 2>&1 | grep -E "^run|rror" | grep -v dbus | head -4) | tee -a $D/nums; }
sleep 60
bench before >/dev/null; rm $D/nums
for i in $(seq $ROUNDS); do for d in $ORDER; do bench $d; done; for d in $(echo $ORDER | tac -s' ' | tr '\n' ' '); do bench $d; done; done
base64 -d > prof.mjs <<'P'
Ly8gdXNhZ2U6IG5vZGUgcHJvZi5tanMgPGFwcHMvZGVza3RvcCBkaXI+IDxzZWNvbmRzPiA8dGFn
PgppbXBvcnQgeyBzcGF3biB9IGZyb20gJ25vZGU6Y2hpbGRfcHJvY2VzcycKaW1wb3J0IHsgbWtk
dGVtcFN5bmMsIHdyaXRlRmlsZVN5bmMgfSBmcm9tICdub2RlOmZzJwppbXBvcnQgeyBqb2luLCBy
ZXNvbHZlIH0gZnJvbSAnbm9kZTpwYXRoJwppbXBvcnQgeyBjcmVhdGVSZXF1aXJlIH0gZnJvbSAn
bm9kZTptb2R1bGUnCmltcG9ydCB7IHBhdGhUb0ZpbGVVUkwgfSBmcm9tICdub2RlOnVybCcKY29u
c3Qgcm9vdCA9IHJlc29sdmUocHJvY2Vzcy5hcmd2WzJdKSwgc2VjcyA9IE51bWJlcihwcm9jZXNz
LmFyZ3ZbM10pLCB0YWcgPSBwcm9jZXNzLmFyZ3ZbNF0KY29uc3QgZWxlY3Ryb24gPSBjcmVhdGVS
ZXF1aXJlKGpvaW4ocm9vdCwgJ3BhY2thZ2UuanNvbicpKSgnZWxlY3Ryb24nKQpjb25zdCB7IHN0
YXJ0U2ltU2VydmVyIH0gPSBhd2FpdCBpbXBvcnQocGF0aFRvRmlsZVVSTChqb2luKHJvb3QsICdz
Y3JpcHRzL3NpbS1zZXJ2ZXIubWpzJykpKQpjb25zdCBzZXJ2ZXIgPSBhd2FpdCBzdGFydFNpbVNl
cnZlcih7IGVudjogeyBUQVNUWV9NT0NLX1JBVEU6ICcxMCcgfSB9KQpjb25zdCBwYWlyaW5nID0g
c2VydmVyLnBhaXIoJ3JlYWQscHJldmlldycpCmNvbnN0IHRtcCA9IHByb2Nlc3MuZW52LlRNUERJ
UiB8fCAnL3RtcCcKY29uc3QgcG9ydCA9IDkzMzMgKyBNYXRoLmZsb29yKE1hdGgucmFuZG9tKCkg
KiA1MDApCmNvbnN0IGVudiA9IHsgLi4ucHJvY2Vzcy5lbnYsIFRBU1RZX0JFTkNIOiAnMScsIFRB
U1RZX0RFU0tfUEFJUjogcGFpcmluZy5saW5rLCBUQVNUWV9ERVNLX0hPTUU6IG1rZHRlbXBTeW5j
KGpvaW4odG1wLCAncHJvZi0nKSksIFRBU1RZX0JFTkNIX1NFQ09ORFM6IFN0cmluZyhzZWNzICsg
NjApLCBUQVNUWV9CRU5DSF9XQVJNVVA6ICc1JywgVEFTVFlfTU9DS19SQVRFOiAnMTAnLCBUQVNU
WV9CRU5DSF9TWU1CT0xTOiAnMTUwJywgVEFTVFlfQkVOQ0hfT1VUOiBqb2luKHRtcCwgJ3Byb2Yt
b3V0JykgfQpkZWxldGUgZW52LkVMRUNUUk9OX1JVTl9BU19OT0RFCmNvbnN0IGNoaWxkID0gc3Bh
d24oZWxlY3Ryb24sIFtgLS1yZW1vdGUtZGVidWdnaW5nLXBvcnQ9JHtwb3J0fWAsICctLW5vLXNh
bmRib3gnLCByb290XSwgeyBlbnYsIHN0ZGlvOiAnaW5oZXJpdCcgfSkKY29uc3Qgc2xlZXAgPSAo
bXMpID0+IG5ldyBQcm9taXNlKChyKSA9PiBzZXRUaW1lb3V0KHIsIG1zKSkKbGV0IHBhZ2VzID0g
W10KZm9yIChsZXQgayA9IDA7IGsgPCAxNjAgJiYgcGFnZXMubGVuZ3RoIDwgMjsgaysrKSB7IGF3
YWl0IHNsZWVwKDUwMCk7IHRyeSB7IHBhZ2VzID0gKGF3YWl0IChhd2FpdCBmZXRjaChgaHR0cDov
LzEyNy4wLjAuMToke3BvcnR9L2pzb25gKSkuanNvbigpKS5maWx0ZXIoKHApID0+IHAudHlwZSA9
PT0gJ3BhZ2UnKSB9IGNhdGNoIHt9IH0KYXdhaXQgc2xlZXAoNzAwMCkKY29uc29sZS5sb2coJ3Bh
Z2VzJywgcGFnZXMubGVuZ3RoKQphd2FpdCBQcm9taXNlLmFsbChwYWdlcy5tYXAoYXN5bmMgKHAs
IGkpID0+IHsKICBjb25zdCB3cyA9IG5ldyBXZWJTb2NrZXQocC53ZWJTb2NrZXREZWJ1Z2dlclVy
bCkKICBhd2FpdCBuZXcgUHJvbWlzZSgocikgPT4gKHdzLm9ub3BlbiA9IHIpKQogIGxldCBpZCA9
IDA7IGNvbnN0IHdhaXQgPSBuZXcgTWFwKCkKICB3cy5vbm1lc3NhZ2UgPSAobSkgPT4geyBjb25z
dCBkID0gSlNPTi5wYXJzZShtLmRhdGEpOyB3YWl0LmdldChkLmlkKT8uKGQucmVzdWx0KTsgfQog
IGNvbnN0IHNlbmQgPSAobWV0aG9kLCBwYXJhbXMpID0+IG5ldyBQcm9taXNlKChyKSA9PiB7IHdh
aXQuc2V0KCsraWQsIHIpOyB3cy5zZW5kKEpTT04uc3RyaW5naWZ5KHsgaWQsIG1ldGhvZCwgcGFy
YW1zIH0pKSB9KQogIGF3YWl0IHNlbmQoJ1Byb2ZpbGVyLmVuYWJsZScpOyBhd2FpdCBzZW5kKCdQ
cm9maWxlci5zZXRTYW1wbGluZ0ludGVydmFsJywgeyBpbnRlcnZhbDogMjAwIH0pCiAgY29uc3Qg
aW5mbyA9IGF3YWl0IHNlbmQoJ1J1bnRpbWUuZXZhbHVhdGUnLCB7IHJldHVybkJ5VmFsdWU6IHRy
dWUsIGV4cHJlc3Npb246IGBbLi4uZG9jdW1lbnQucXVlcnlTZWxlY3RvckFsbCgnY2FudmFzJyld
LmZpbHRlcihjPT5jLl9fZ3JpZCkubWFwKGM9PltjLmNsaWVudFdpZHRoLGMuY2xpZW50SGVpZ2h0
LEpTT04uc3RyaW5naWZ5KGMuX19ncmlkLmNvbHVtbnM/LigpKV0pYCB9KQogIGF3YWl0IHNlbmQo
J1Byb2ZpbGVyLnN0YXJ0Jyk7IGF3YWl0IHNsZWVwKHNlY3MgKiAxMDAwKQogIGNvbnN0IHsgcHJv
ZmlsZSB9ID0gYXdhaXQgc2VuZCgnUHJvZmlsZXIuc3RvcCcpCiAgd3JpdGVGaWxlU3luYyhqb2lu
KHRtcCwgYCR7dGFnfS0ke2l9LmNwdXByb2ZpbGVgKSwgSlNPTi5zdHJpbmdpZnkocHJvZmlsZSkp
CiAgY29uc3QgYnkgPSBuZXcgTWFwKCksIG5vZGVzID0gbmV3IE1hcChwcm9maWxlLm5vZGVzLm1h
cCgobikgPT4gW24uaWQsIG5dKSkKICBjb25zdCBwYXJlbnQgPSBuZXcgTWFwKCk7IGZvciAoY29u
c3QgbiBvZiBwcm9maWxlLm5vZGVzKSBmb3IgKGNvbnN0IGMgb2Ygbi5jaGlsZHJlbiA/PyBbXSkg
cGFyZW50LnNldChjLCBuLmlkKQogIGNvbnN0IHNlbGYgPSBuZXcgTWFwKCk7IHByb2ZpbGUuc2Ft
cGxlcy5mb3JFYWNoKChzLCBrKSA9PiBzZWxmLnNldChzLCAoc2VsZi5nZXQocykgPz8gMCkgKyAo
cHJvZmlsZS50aW1lRGVsdGFzW2tdID8/IDApKSkKICBjb25zdCBpbmNsID0gbmV3IE1hcCgpCiAg
Y29uc3QgbmFtZSA9IChuKSA9PiBgJHtuLmNhbGxGcmFtZS5mdW5jdGlvbk5hbWUgfHwgJyhhbm9u
KSd9OiR7bi5jYWxsRnJhbWUubGluZU51bWJlciArIDF9YAogIGZvciAoY29uc3QgW25pZCwgdF0g
b2Ygc2VsZikgewogICAgY29uc3Qgbm0gPSBuYW1lKG5vZGVzLmdldChuaWQpKTsgYnkuc2V0KG5t
LCAoYnkuZ2V0KG5tKSA/PyAwKSArIHQpCiAgICBjb25zdCBzZWVuID0gbmV3IFNldCgpOyBmb3Ig
KGxldCB4ID0gbmlkOyB4OyB4ID0gcGFyZW50LmdldCh4KSkgeyBjb25zdCBtID0gbmFtZShub2Rl
cy5nZXQoeCkpOyBpZiAoIXNlZW4uaGFzKG0pKSB7IHNlZW4uYWRkKG0pOyBpbmNsLnNldChtLCAo
aW5jbC5nZXQobSkgPz8gMCkgKyB0KSB9IH0KICB9CiAgY29uc3QgZiA9IChtLCBrKSA9PiBbLi4u
bV0uc29ydCgoYSwgYikgPT4gYlsxXSAtIGFbMV0pLnNsaWNlKDAsIGspLm1hcCgoW24sIHRdKSA9
PiBgJHsodCAvIHNlY3MgLyAxMDAwMCkudG9GaXhlZCgyKX0lICR7bn1gKS5qb2luKCdcbiAgJykK
ICBjb25zb2xlLmxvZyhgIyMjIyAke3RhZ30gd2luZG93ICR7aX0gJHtKU09OLnN0cmluZ2lmeShp
bmZvPy5yZXN1bHQ/LnZhbHVlKX1cblNFTEZcbiAgJHtmKGJ5LCAxNil9XG5UT1RBTFxuICAke2Yo
aW5jbCwgMjQpfWApCiAgd3MuY2xvc2UoKQp9KSkKY2hpbGQua2lsbCgpOyBhd2FpdCBzZXJ2ZXIu
c3RvcCgpOyBwcm9jZXNzLmV4aXQoMCkK
P
for d in $ORDER; do TMPDIR=$D XDG_DATA_HOME=$(mktemp -d) timeout 150 xvfb-run -a -s "-screen 0 1920x1200x24" node prof.mjs $d/apps/desktop 20 $d 2>&1 | grep -v "dbus\|ERROR\|DevTools\|^$"; done
echo NUMBERS; cat $D/nums | paste - -

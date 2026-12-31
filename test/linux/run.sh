#!/bin/sh
# Tests the installed packages in a real pappai: sh test/linux/run.sh PAPPAI_SOURCE [KIT_SOURCE [TEST_OPTIONS...]].
# Needs Docker, and pappai-tui next to this folder or in TUI_SOURCE.
set -eu
here=$(cd "$(dirname "$0")/../.." && pwd)
kit=$(cd "${2:-$here/../pappai-agent-kit}" && pwd)
tui=$(cd "${TUI_SOURCE:-$here/../pappai-tui}" && pwd)
ctx=$(mktemp -d)
docker build -q -t pappai-test-agents -f "$1/Dockerfile.test" "$1" >/dev/null
(cd "$kit" && npm pack --silent --pack-destination "$ctx" >/dev/null) & (cd "$tui" && npm pack --silent --pack-destination "$ctx" >/dev/null) & (cd "$here" && npm pack --silent --pack-destination "$ctx" >/dev/null) & wait
mv "$ctx"/flinbein-pappai-agent-kit-*.tgz "$ctx/kit.tgz"
mv "$ctx"/flinbein-pappai-tui-*.tgz "$ctx/tui.tgz"
mv "$ctx"/flinbein-pappai-app-mcp-*.tgz "$ctx/mcp.tgz"
cp -r "$here/test/servers" "$here/test/linux" "$ctx/"
docker build -q -t pappai-test-mcp -f "$ctx/linux/Dockerfile" "$ctx" >/dev/null
shift $(($# > 1 ? 2 : 1))
# Every test has a workspace of its own, so the parts run in containers of their own at the same time.
shards=${SHARDS:-3} i=0 failed=0 pids=
while [ $i -lt "$shards" ]; do
  i=$((i + 1))
  docker run --rm --tmpfs /tmp:exec,size=1g --tmpfs /workspace:exec,size=512m --cap-add SYS_ADMIN --security-opt seccomp=unconfined --cgroupns=private -e "SHARD=$i/$shards" pappai-test-mcp \
    node --enable-experimental-regexp-engine-on-excessive-backtracks --test --test-timeout=40000 --test-reporter=spec "$@" tests/mcp-app.test.ts > "$ctx/$i.log" 2>&1 &
  pids="$pids $!"
done
for p in $pids; do wait "$p" || failed=1; done
cat "$ctx"/*.log
exit $failed

#!/bin/sh
# End-to-end demo against the bundled mock upstreams. No API key and no network needed.
#   sh examples/run-demo.sh
set -u
cd "$(dirname "$0")/.." || exit 1
NODE="${NODE:-node}"
STATE=/tmp/fahg-demo-state.json
rm -f "$STATE"

export DEMO_QUOTA_KEY=sk-demo-quota-xxx
export DEMO_FLAKY_KEY=sk-demo-flaky-xxx
export DEMO_GOOD_KEY=sk-demo-good-xxx

"$NODE" test/mock-upstreams.mjs >/tmp/fahg-demo-mock.log 2>&1 &
MOCK=$!
sleep 0.6
trap 'kill $MOCK 2>/dev/null; rm -f "$STATE"' EXIT

echo "### 1. probe every channel in parallel: who is alive right now?"
"$NODE" bin/fahg.mjs probe --config examples/demo.config.json --state "$STATE"

echo
echo "### 2. serve. Cooldowns are 2s in this demo, so we wait them out and watch a request"
echo "###    walk the two best-rated (broken) channels before it lands on the healthy one."
"$NODE" bin/fahg.mjs serve --config examples/demo.config.json --state "$STATE" --no-initial-probe >/tmp/fahg-demo-gw.log 2>&1 &
GW=$!
trap 'kill $MOCK $GW 2>/dev/null; rm -f "$STATE"' EXIT
sleep 0.8
sleep 2.2

curl -s -D /tmp/fahg-demo-h1 \
  http://127.0.0.1:8788/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Hello from the demo"}]}'
echo
echo "--- which channel answered, and after how many attempts"
grep -i '^x-fahg' /tmp/fahg-demo-h1

echo
echo "### 3. same request, immediately again: the 429 channel is cooling down, so it is not"
echo "###    even dialled — one attempt instead of three."
curl -s -D /tmp/fahg-demo-h2 \
  http://127.0.0.1:8788/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Hello again"}]}' >/dev/null
grep -i '^x-fahg' /tmp/fahg-demo-h2

echo
echo "### 4. pool health and counters"
curl -s http://127.0.0.1:8788/stats
echo
echo "### gateway log"
cat /tmp/fahg-demo-gw.log

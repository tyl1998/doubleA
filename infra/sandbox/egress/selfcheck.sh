#!/bin/sh
# egress 制品自检（P1-25b-8）：不依赖外网，只看代理的**策略判定状态**。
#   ① 无策略 ⇒ deny ['*']（v2 冷启动默认全拒）
#   ② 写入 allow 策略后 ≤5s 热重载生效
set -eu

fail() { printf 'egress selfcheck: %s\n' "$1" >&2; exit 1; }

node --version >/dev/null 2>&1 || fail 'node 不可用'
test -f /app/egress-proxy.mjs || fail '/app/egress-proxy.mjs 缺失'

tmp="$(mktemp -d)"
port=3129
log="$tmp/egress.log"
policy="$tmp/policy.json"

EGRESS_PORT="$port" \
EGRESS_LISTEN_HOST=127.0.0.1 \
EGRESS_POLICY_FILE="$policy" \
EGRESS_POLICY_REFRESH_MS=250 \
node /app/egress-proxy.mjs >"$log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; rm -rf "$tmp"' EXIT INT TERM

ready=0
i=0
while [ "$i" -lt 100 ]; do
  if node -e "fetch('http://127.0.0.1:${port}/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" >/dev/null 2>&1; then
    ready=1
    break
  fi
  i=$((i + 1))
  sleep 0.05
done
[ "$ready" = 1 ] || { cat "$log"; fail '代理没有在 5s 内响应 /healthz'; }

node -e '
  const port = process.argv[1]
  fetch(`http://127.0.0.1:${port}/healthz`)
    .then((r) => r.json())
    .then((body) => {
      const denyAll = body.mode === "BLACKLIST" && Array.isArray(body.deny) && body.deny.includes("*")
      process.exit(denyAll ? 0 : 1)
    })
    .catch(() => process.exit(1))
' "$port" || fail "无策略时不是 deny ['*']"

printf '%s' '{"allow":["example.com"],"deny":[],"modelHosts":[]}' >"$policy"

updated=0
i=0
while [ "$i" -lt 120 ]; do
  if node -e '
    const port = process.argv[1]
    fetch(`http://127.0.0.1:${port}/healthz`)
      .then((r) => r.json())
      .then((body) => process.exit(Array.isArray(body.allow) && body.allow.includes("example.com") ? 0 : 1))
      .catch(() => process.exit(1))
  ' "$port" >/dev/null 2>&1; then
    updated=1
    break
  fi
  i=$((i + 1))
  sleep 0.05
done
[ "$updated" = 1 ] || { cat "$log"; fail '策略文件写入后没有在 5s 内热重载'; }

printf 'egress selfcheck: ok（无策略 deny [*]，策略写入后热重载生效）\n'
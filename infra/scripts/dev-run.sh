#!/usr/bin/env bash
# =====================================================================
# dev-run.sh — 一键拉起「浏览器能打开」的完整开发环境
#
# 覆盖七步（每步都可单独跳过）：
#   ① 依赖服务 postgres / redis / minio —— 复用 dev-up.sh，已在跑则跳过
#   ② 建表 + 种子账号 + 分区续期 —— db:deploy / db:seed / db:partitions（全部幂等）
#   ③ 后端  tsx watch  → http://127.0.0.1:<BACKEND_INTERNAL_PORT>（默认 BACKEND_PORT+1）
#   ④ 路由网关 router:dev → http://127.0.0.1:<ROUTER_PORT>（默认 13000；只走 /api）
#   ⑤ 前端  vite       → http://localhost:5174（dev 代理目标 = 网关）
#   ⑥ sandbox-host     → http://127.0.0.1:<SANDBOX_HOST_PORT>（P1-25b；默认启动，--no-host 跳过）
#   ⑦ sandbox-builder  → http://127.0.0.1:<SANDBOX_BUILDER_PORT>（P1-25c；默认启动，--no-builder 跳过）
#
# ★ 为什么要网关（2026-10-21）：调试「多机 / 沙箱流路由 / 粘性 / 负载感知 / 实例发现」时，
#   浏览器必须经网关进；不经网关时那一整层代码根本不参与，权限/路由问题在 dev 里看不见。
#   后端因此**退到内网端口**（`ROUTER_UPSTREAMS` 指向它，网关再对外），与五角色部署形态一致。
#
# ★ P1-25 执行面（2026-11-26）：e-4 起执行面**固定为 host**，后端不再自己连 Docker，
#   容器归 sandbox-host ⇒ 本脚本**默认启动 ⑥**（`--no-host` 只用于 host 在别的机器上、
#   且与控制面共享同一个 Redis 的形态）。host / builder 的 env 由 **进程环境 +
#   node --env-file=infra/.env** 提供（这两个包不像 backend/router 那样自己读 .env），
#   且 dev 专用的 state / workspace / 回调地址在这里补默认值。
#
# ③④⑤⑥⑦ 在**后台**跑；日志 → .dev-logs/{backend,gateway,frontend,host,builder,db,seed}.log
#                      pid  → .pids/{backend,gateway,frontend,host,builder}.pid
# （两个目录都在 .gitignore 里；不要往里放别的东西）
#
# 停止：bash infra/scripts/dev-stop.sh（只收应用层，依赖服务留着）
#      bash infra/scripts/dev-stop.sh --infra （连依赖服务一起停）
#
# 用法：
#   bash infra/scripts/dev-run.sh
#   bash infra/scripts/dev-run.sh --no-infra     # 依赖服务已在跑，跳过 ①
#   bash infra/scripts/dev-run.sh --no-db        # 跳过 ②（不想每次跑迁移/种子）
#   bash infra/scripts/dev-run.sh --no-install   # 不自动补 pnpm install
#   bash infra/scripts/dev-run.sh --no-gateway   # 跳过 ④，前端直连后端（单机最小调试）
#   bash infra/scripts/dev-run.sh --host         # 兼容旧用法（现在默认即开启 ⑥）
#   bash infra/scripts/dev-run.sh --no-host      # 跳过 ⑥（host 在别的机器上、共享同一 Redis 时用）
#   bash infra/scripts/dev-run.sh --builder      # 兼容旧用法（现在默认即开启 ⑦）
#   bash infra/scripts/dev-run.sh --no-builder   # 跳过 ⑦（单机只要执行面、不做按需构建时用）
#   bash infra/scripts/dev-run.sh --force        # 已在跑？先停再起
#   bash infra/scripts/dev-run.sh --timeout 180  # 单步等待上限（秒，默认 90）
#
# ⚠️ 要真派活给沙箱，host 冷启动必须能从 release.json 按 digest 拉到
#    toolbox / agent / runtime / 侧车制品：先 `pnpm release:build` 产出签名 `release.json`
#    （SANDBOX_RELEASE_FILE 指到它）。host ready=false 时看 .dev-logs/host.log。
# =====================================================================

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$INFRA_DIR/.." && pwd)"
ENV_FILE="$INFRA_DIR/.env"
LOG_DIR="$REPO_ROOT/.dev-logs"
PID_DIR="$REPO_ROOT/.pids"

FRONTEND_PORT=5174
BACKEND_PORT=13000      # infra/.env 的值；网关开启时它是**网关对外端口**
BACKEND_INTERNAL_PORT='' # 网关模式下后端实际监听（= BACKEND_PORT + 1），下面算
GATEWAY_PORT=''          # = BACKEND_PORT；仅在网关开启时占用

DO_INFRA=1
DO_DB=1
DO_INSTALL=1
DO_GATEWAY=1
FORCE=0
TIMEOUT_SEC=90

# P1-25 执行面（e-4 起固定 host）：sandbox-host / builder 默认都启动（单机需要"选择即构建"）。
HOST_MODE='on'       # on | off
BUILDER_MODE='on'    # on | off
DO_HOST=0
DO_BUILDER=0

while [ $# -gt 0 ]; do
  case "$1" in
    --no-infra)    DO_INFRA=0 ;;
    --no-db)       DO_DB=0 ;;
    --no-install)  DO_INSTALL=0 ;;
    --no-gateway)  DO_GATEWAY=0 ;;
    --host)        HOST_MODE='on' ;;
    --no-host)     HOST_MODE='off' ;;
    --builder)     BUILDER_MODE='on' ;;
    --no-builder)  BUILDER_MODE='off' ;;
    --force)       FORCE=1 ;;
    --timeout)     shift; TIMEOUT_SEC="${1:-90}" ;;
    --)            : ;;   # `pnpm dev -- --no-infra` 会把孤立 -- 传进来，忽略
    -h|--help)     sed -n '2,45p' "$0"; exit 0 ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
  shift
done

C_R=$'\033[31m'; C_G=$'\033[32m'; C_Y=$'\033[33m'; C_C=$'\033[36m'; C_D=$'\033[90m'; C_X=$'\033[0m'
step() { printf '\n%s=== %s ===%s\n' "$C_C" "$1" "$C_X"; }
ok()   { printf '  %s[OK]%s %s\n' "$C_G" "$C_X" "$1"; }
warn() { printf '  %s[!!]%s %s\n' "$C_Y" "$C_X" "$1"; }
info() { printf '  %s[--]%s %s\n' "$C_D" "$C_X" "$1"; }
fail() { printf '\n%s[FAIL]%s %s\n' "$C_R" "$C_X" "$1" >&2; exit 1; }

# -- 小工具 ------------------------------------------------------------

env_value() {
  [ -f "$ENV_FILE" ] || { echo ''; return; }
  awk -F= -v k="$1" '$1==k {print $2; found=1} END{if(!found) print ""}' "$ENV_FILE" 2>/dev/null
}

# 进程环境优先、infra/.env 补缺（与 backend/router / node --env-file 的口径一致）。
# P1-25 的 host / builder 变量走它：用户 export 的值不能被 .env 里的旧值盖掉。
env_any() {
  local v="${!1-}"
  [ -n "$v" ] || v="$(env_value "$1")"
  printf '%s' "$v"
}

# curl 打 localhost 必带 --noproxy '*'；打不通返回 000
http_code() {
  curl -s -o /dev/null -w '%{http_code}' --noproxy '*' --max-time 3 "$1" 2>/dev/null || echo 000
}

port_busy()  { lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }
port_pids()  { lsof -nP -tiTCP:"$1" -sTCP:LISTEN 2>/dev/null | tr '\n' ' '; }

pid_alive() { # <pid文件>
  [ -f "$1" ] || return 1
  local p; p="$(cat "$1" 2>/dev/null)"
  [ -n "$p" ] && kill -0 "$p" 2>/dev/null
}

wait_until() { # <描述> <秒> <判定命令…>
  local desc="$1" secs="$2"; shift 2
  local i=0
  while [ "$i" -lt "$secs" ]; do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 1; i=$((i + 1))
  done
  warn "等待超时：${desc}（${secs}s）"
  return 1
}

backend_up()  { [ "$(http_code "http://127.0.0.1:${BACKEND_INTERNAL_PORT}/health")" = '200' ]; }
gateway_up()  { [ "$(http_code "http://127.0.0.1:${GATEWAY_PORT}/router/health")" = '200' ]; }
frontend_up() {
  [ "$(http_code "http://localhost:${FRONTEND_PORT}/")" = '200' ] && return 0
  # vite 只绑 IPv6 [::1]：localhost 解析到 127.0.0.1 优先时要补这一发
  [ "$(http_code "http://[::1]:${FRONTEND_PORT}/")" = '200' ]
}
# sandbox-host 的 /host/health 免签名（密钥未下发也能探活）；builder 没有免签名端点，
# 用 TCP 监听作为"进程已起"的判据（capabilities 需要控制面签名，脚本不去伪造）。
host_up()    { [ "$(http_code "http://${HOST_PROBE_HOST}:${HOST_PORT}/host/health")" = '200' ]; }
builder_up() { port_busy "$BUILDER_PORT"; }

# -- 0. 前置 -----------------------------------------------------------

cd "$REPO_ROOT" || fail "无法进入仓库根: $REPO_ROOT"

step 'Preflight'

# macOS + OrbStack：docker 不在非交互 shell 的 PATH 里
DOCKER_BIN="$(command -v docker 2>/dev/null || true)"
if [ -z "$DOCKER_BIN" ] && [ -x /usr/local/bin/docker ]; then
  DOCKER_BIN=/usr/local/bin/docker
  export PATH="/usr/local/bin:$PATH"
fi

command -v pnpm >/dev/null 2>&1 || fail '找不到 pnpm（先装：corepack enable / npm i -g pnpm）'
ok "pnpm $(pnpm --version)"

# Node 版本闸门（本仓 engines: node >=22）。Prisma 7 的 @prisma/dev 依赖 ESM-only 的
# zeptomatch，Node 20 的 require() 会以 ERR_REQUIRE_ESM 崩在 ② 的 `pnpm db:deploy`，
# 而错误被埋在 .dev-logs/db.log 里、表层只看到"启动失败"。在这里显式拦一道，给可执行的修法。
NODE_MAJOR="$(node -v 2>/dev/null | sed -E 's/^v?([0-9]+).*/\1/')"
[ -n "$NODE_MAJOR" ] || fail '找不到 node（本仓要求 Node ≥22）。用 nvm：nvm install 22 && nvm use 22'
if [ "$NODE_MAJOR" -lt 22 ]; then
  fail "Node 版本过低：当前 $(node -v)，本仓要求 ≥22。Prisma 7 会在 db:deploy 以 ERR_REQUIRE_ESM 崩溃。\
切到 22 再来：nvm install 22 && nvm use 22（永久：nvm alias default 22）"
fi
ok "Node $(node -v)"

if [ "$DO_INFRA" -eq 1 ]; then
  [ -n "$DOCKER_BIN" ] || fail '找不到 docker（OrbStack / Docker Desktop 装了吗）'
  "$DOCKER_BIN" version --format '{{.Server.Version}}' >/dev/null 2>&1 \
    || fail 'Docker engine 不可达。请先启动 OrbStack / Docker Desktop。'
  ok "Docker engine 可达（$(basename "$DOCKER_BIN")）"
fi

if [ ! -f "$ENV_FILE" ]; then
  fail "缺少 ${ENV_FILE}（可从 infra/.env.example 复制；dev-up.sh 也会自动补，但请先填好密钥）"
fi
ok "env 文件: infra/.env"

env_port="$(env_value BACKEND_PORT)"; [ -n "$env_port" ] && BACKEND_PORT="$env_port"

if [ "$DO_GATEWAY" -eq 1 ]; then
  # 端口三者必须两两不同：网关对外 = BACKEND_PORT（infra/.env 的口径，被 `pnpm router:dev` 直接读到），
  # 后端**退到内网** BACKEND_PORT+1（`ROUTER_UPSTREAMS` 指向它），前端 5174。
  GATEWAY_PORT="$BACKEND_PORT"
  BACKEND_INTERNAL_PORT=$((BACKEND_PORT + 1))
  [ "$BACKEND_INTERNAL_PORT" -le 65535 ] || fail "BACKEND_PORT=${BACKEND_PORT} 太大：网关模式下后端要用 +1 端口"
  ok "后端内网端口: ${BACKEND_INTERNAL_PORT}（+1，网关回连它） 网关端口: ${GATEWAY_PORT}（= infra/.env 的 BACKEND_PORT）"
else
  GATEWAY_PORT=''
  BACKEND_INTERNAL_PORT="$BACKEND_PORT"
  ok "后端端口: ${BACKEND_INTERNAL_PORT}（来自 infra/.env；--no-gateway：前端直连）"
fi
ok "前端端口: ${FRONTEND_PORT}（vite strictPort）"

# 沙箱代理 listener（出口②）的端口必须与业务/网关/前端错开：
#   `backend/src/index.ts` 是 `app.listen(BACKEND_PORT)` 之后才 `startSandboxListener()`，
#   两者撞口时**业务 app 先绑成功**、listener 只 warn 一句 `EADDRINUSE` 就放弃
#   ⇒ 容器里的 git 凭据 / workspace / mcp 代理全部打到一个不认识它们的 app 上（统一信封 404），
#   表面症状是"git clone 失败 / 没有工具"，而日志里只有一行 WARN。见 docs/06。
SANDBOX_CALLBACK_PORT="$(env_value SANDBOX_CALLBACK_PORT)"; [ -n "$SANDBOX_CALLBACK_PORT" ] || SANDBOX_CALLBACK_PORT=13001
[ "$SANDBOX_CALLBACK_PORT" -gt 0 ] 2>/dev/null || fail "SANDBOX_CALLBACK_PORT 非法：${SANDBOX_CALLBACK_PORT}"
if [ "$SANDBOX_CALLBACK_PORT" = "$BACKEND_INTERNAL_PORT" ] || [ "$SANDBOX_CALLBACK_PORT" = "$GATEWAY_PORT" ] || [ "$SANDBOX_CALLBACK_PORT" = "$FRONTEND_PORT" ]; then
  fail "SANDBOX_CALLBACK_PORT=${SANDBOX_CALLBACK_PORT} 与业务端口冲突（后端 ${BACKEND_INTERNAL_PORT}${GATEWAY_PORT:+ / 网关 $GATEWAY_PORT} / 前端 ${FRONTEND_PORT}）。
      沙箱 listener 会以 EADDRINUSE 静默失败 ⇒ 容器侧 git 凭据与 workspace/mcp 代理全部 404。
      改 infra/.env 的 SANDBOX_CALLBACK_PORT（推荐 14001），并把 SANDBOX_BACKEND_URL 的端口一起改。"
fi
ok "沙箱回调端口: ${SANDBOX_CALLBACK_PORT}（与业务端口错开）"

# -- P1-25 执行面：host / builder 的开关与 dev 缺省 ----------------------
#
# 这两个包**不读 infra/.env**（只有 backend/router 自己读），所以启动时用
# `node --env-file=infra/.env`，进程环境里再补 dev 专用默认值。
# 12-factor 口径：进程环境优先于 env 文件（Node 的 --env-file 也是这个语义）。

# P1-25e-4 删除了 SANDBOX_EXECUTION / WORKSPACE_DATA_PLANE 开关：执行面固定 host，
# 后端是否连 Docker 不再由 env 决定 ⇒ 这里只按 --host / --no-host 决定起不起 host。
case "$HOST_MODE" in
  on)  DO_HOST=1 ;;
  off) DO_HOST=0 ;;
esac
[ "$BUILDER_MODE" = 'on' ] && DO_BUILDER=1 || DO_BUILDER=0

HOST_PORT="$(env_any SANDBOX_HOST_PORT)";       [ -n "$HOST_PORT" ] || HOST_PORT=7300
BUILDER_PORT="$(env_any SANDBOX_BUILDER_PORT)"; [ -n "$BUILDER_PORT" ] || BUILDER_PORT=7400
[ "$HOST_PORT" -gt 0 ] 2>/dev/null    || fail "SANDBOX_HOST_PORT 非法：${HOST_PORT}"
[ "$BUILDER_PORT" -gt 0 ] 2>/dev/null || fail "SANDBOX_BUILDER_PORT 非法：${BUILDER_PORT}"

if [ "$DO_HOST" -eq 1 ]; then
  # ⚠️ 容器要能回连 host API ⇒ 默认必须听 0.0.0.0（只绑回环时容器够不到）。
  #    host 自己仍以 127.0.0.1 上报给本机后端。
  HOST_BIND="$(env_any SANDBOX_HOST_BIND)";           [ -n "$HOST_BIND" ] || HOST_BIND='0.0.0.0'
  case "$HOST_BIND" in 0.0.0.0|::|'[::]') HOST_PROBE_HOST='127.0.0.1' ;; *) HOST_PROBE_HOST="$HOST_BIND" ;; esac
  case "$HOST_BIND" in 127.0.0.1|localhost|::1) warn "SANDBOX_HOST_BIND=${HOST_BIND}：容器回连 host API 会失败（应改成 0.0.0.0）" ;; esac
  HOST_ADVERTISE_HOST="$(env_any SANDBOX_HOST_ADVERTISE_HOST)"
  [ -n "$HOST_ADVERTISE_HOST" ] || HOST_ADVERTISE_HOST='127.0.0.1'
  HOST_ID="$(env_any SANDBOX_HOST_ID)";               [ -n "$HOST_ID" ] || HOST_ID="$(hostname)-dev-host"

  # host 的运行时根：dev 默认落仓库内 .dev-data，避免非 root 进程写 /var/lib/doubulea。
  HOST_STATE_ROOT="$(env_any SANDBOX_HOST_STATE_ROOT)"; [ -n "$HOST_STATE_ROOT" ] || HOST_STATE_ROOT="$REPO_ROOT/.dev-data/sandbox-host"
  HOST_WORKSPACE_ROOT="$(env_any SANDBOX_HOST_WORKSPACE_ROOT)"
  [ -n "$HOST_WORKSPACE_ROOT" ] || HOST_WORKSPACE_ROOT="$(env_any WORKSPACE_ROOT)"
  [ -n "$HOST_WORKSPACE_ROOT" ] || HOST_WORKSPACE_ROOT="$HOST_STATE_ROOT/workspaces"

  # 回调一律走网关的内部入口（P1-25b-5）；--no-gateway 时退回后端自己的 listener。
  HOST_CALLBACK_PORT_TARGET="$BACKEND_INTERNAL_PORT"
  [ -n "$GATEWAY_PORT" ] && HOST_CALLBACK_PORT_TARGET="$GATEWAY_PORT"
  HOST_CALLBACK_URL="$(env_any SANDBOX_HOST_CALLBACK_URL)"
  [ -n "$HOST_CALLBACK_URL" ] || HOST_CALLBACK_URL="http://127.0.0.1:${HOST_CALLBACK_PORT_TARGET}"

  # ⚠️ 两个名字不同：backend 读 SANDBOX_RELEASE_FILE，host 读 SANDBOX_HOST_RELEASE_FILE。
  #    host 优先用 host 专属项；都没配时用发布产物的默认路径（下面同时喂给两边）。
  RELEASE_FILE="$(env_any SANDBOX_HOST_RELEASE_FILE)"
  [ -n "$RELEASE_FILE" ] || RELEASE_FILE="$(env_any SANDBOX_RELEASE_FILE)"
  if [ -z "$RELEASE_FILE" ]; then
    if [ -f "$HOST_STATE_ROOT/release.json" ]; then RELEASE_FILE="$HOST_STATE_ROOT/release.json"
    else RELEASE_FILE="$REPO_ROOT/release-dist/release.json"; fi
  fi

  HOST_SIGNING_KEY="$(env_any SANDBOX_HOST_SIGNING_KEY)"
  HOST_SIGNING_KEY_FILE="$(env_any SANDBOX_HOST_SIGNING_KEY_FILE)"
  if [ -z "$HOST_SIGNING_KEY" ] && [ -z "$HOST_SIGNING_KEY_FILE" ]; then
    fail "sandbox-host 需要 SANDBOX_HOST_SIGNING_KEY（或 SANDBOX_HOST_SIGNING_KEY_FILE）。
      没有签名密钥 ⇒ 除 /host/health 外的端点全部拒绝验签。先在 infra/.env 配好再跑。"
  fi
  if [ -n "$HOST_SIGNING_KEY_FILE" ] && [ ! -f "$HOST_SIGNING_KEY_FILE" ]; then
    fail "SANDBOX_HOST_SIGNING_KEY_FILE 指向的文件不存在：${HOST_SIGNING_KEY_FILE}"
  fi
  [ -f "$RELEASE_FILE" ] || fail "sandbox-host 需要签名 release.json：${RELEASE_FILE} 不存在。
      先跑 pnpm release:build（或把 SANDBOX_RELEASE_FILE 指向已有产物）。"

  mkdir -p "$HOST_STATE_ROOT" "$HOST_WORKSPACE_ROOT" \
    || fail "无法创建 host 目录（state=${HOST_STATE_ROOT} workspace=${HOST_WORKSPACE_ROOT}）"
  if grep -q '"sameAs"' "$RELEASE_FILE" 2>/dev/null; then
    warn "release.json 仍是 egress / relay / docker-cli 的占位 digest（P1-25b-8）"
    warn "  ⇒ host 会以 ready=false 起（egress-placeholder）。要真起沙箱先 pnpm release:build 重出制品清单。"
  fi
  ok "sandbox-host: ${HOST_ID}  端口 ${HOST_PORT}  state=${HOST_STATE_ROOT}"
  ok "host 回调 → ${HOST_CALLBACK_URL}（网关内部入口 / 控制面的 /internal/sandbox/*）"
fi

if [ "$DO_BUILDER" -eq 1 ]; then
  BUILDER_BIND="$(env_any SANDBOX_BUILDER_BIND)"; [ -n "$BUILDER_BIND" ] || BUILDER_BIND='127.0.0.1'
  BUILDER_ADVERTISE_HOST="$(env_any SANDBOX_BUILDER_ADVERTISE_HOST)"
  [ -n "$BUILDER_ADVERTISE_HOST" ] || BUILDER_ADVERTISE_HOST='127.0.0.1'
  BUILDER_ID="$(env_any SANDBOX_BUILDER_ID)"; [ -n "$BUILDER_ID" ] || BUILDER_ID="$(hostname)-dev-builder"

  BUILDER_RUNTIME_CONTEXT="$(env_any SANDBOX_BUILDER_RUNTIME_CONTEXT)"
  [ -n "$BUILDER_RUNTIME_CONTEXT" ] || BUILDER_RUNTIME_CONTEXT="$INFRA_DIR/sandbox/runtime"
  BUILDER_STATE_ROOT="$(env_any SANDBOX_BUILDER_STATE_ROOT)"; [ -n "$BUILDER_STATE_ROOT" ] || BUILDER_STATE_ROOT="$REPO_ROOT/.dev-data/sandbox-builder"

  # 推送目标：没显式配就从 release.json 的 registry 取（与 host 的 registry 白名单同一份来源）
  BUILDER_REGISTRY="$(env_any SANDBOX_BUILDER_REGISTRY)"
  if [ -z "$BUILDER_REGISTRY" ]; then
    BUILDER_RELEASE_FILE="${RELEASE_FILE:-$REPO_ROOT/release-dist/release.json}"
    if [ -f "$BUILDER_RELEASE_FILE" ]; then
      BUILDER_REGISTRY="$(node -e 'const j=require(process.argv[1]); process.stdout.write(typeof j.build?.registry === "string" ? j.build.registry : "")' "$BUILDER_RELEASE_FILE" 2>/dev/null)"
    fi
  fi
  if [ -z "$BUILDER_REGISTRY" ]; then
    warn "builder 没有 registry（SANDBOX_BUILDER_REGISTRY 为空且 release.json 没有 build.registry）"
    warn "  ⇒ 构建会尝试推到 Docker Hub；单机请配 localhost:5000 或让 release.json 带 registry。"
  fi

  BUILDER_SIGNING_KEY="$(env_any SANDBOX_BUILDER_SIGNING_KEY)"
  BUILDER_SIGNING_KEY_FILE="$(env_any SANDBOX_BUILDER_SIGNING_KEY_FILE)"
  if [ -z "$BUILDER_SIGNING_KEY" ] && [ -z "$BUILDER_SIGNING_KEY_FILE" ]; then
    # 单机 dev 的默认密钥（与 host 的 dev-host-secret 同口径）：backend / builder 两边都从进程环境拿到同一份
    BUILDER_SIGNING_KEY='dev-builder-secret'
    warn "未配置 SANDBOX_BUILDER_SIGNING_KEY ⇒ 本次 dev 使用固定密钥（仅本机；部署必须显式配置）"
  fi
  if [ -n "$BUILDER_SIGNING_KEY_FILE" ] && [ ! -f "$BUILDER_SIGNING_KEY_FILE" ]; then
    fail "SANDBOX_BUILDER_SIGNING_KEY_FILE 指向的文件不存在：${BUILDER_SIGNING_KEY_FILE}"
  fi
  [ -f "$BUILDER_RUNTIME_CONTEXT/Dockerfile" ] || fail "builder 的 runtime 构建上下文不可用：${BUILDER_RUNTIME_CONTEXT}（缺 Dockerfile）"
  mkdir -p "$BUILDER_STATE_ROOT" || fail "无法创建 builder state 目录：${BUILDER_STATE_ROOT}"
  ok "sandbox-builder: ${BUILDER_ID}  端口 ${BUILDER_PORT}  context=${BUILDER_RUNTIME_CONTEXT}"
fi

if [ "$DO_HOST" -eq 0 ]; then
  warn "本次 --no-host：控制面不会有可用 host —— 只有 host 在别的机器上、且与控制面共享同一个 Redis 时才成立。"
  warn "否则工作区树 / 沙箱派活都会 502（app.m358 / 没有可用的沙箱 host）。"
fi

if [ "$DO_HOST" -eq 1 ] || [ "$DO_BUILDER" -eq 1 ]; then
  [ -n "$DOCKER_BIN" ] || fail '找不到 docker（sandbox-host / builder 都走 docker CLI）'
  "$DOCKER_BIN" version --format '{{.Server.Version}}' >/dev/null 2>&1 \
    || fail 'Docker engine 不可达。请先启动 OrbStack / Docker Desktop。'
fi

# host / builder 端口不要撞业务端口；两者同时起时也不能互撞
BASE_PORTS=("$BACKEND_INTERNAL_PORT" "$FRONTEND_PORT" "$SANDBOX_CALLBACK_PORT")
[ -n "$GATEWAY_PORT" ] && BASE_PORTS+=("$GATEWAY_PORT")
if [ "$DO_HOST" -eq 1 ]; then
  for p in "${BASE_PORTS[@]}"; do
    [ "$HOST_PORT" != "$p" ] || fail "SANDBOX_HOST_PORT=${HOST_PORT} 与其它端口冲突（业务 / 回调 / builder）"
  done
  if [ "$DO_BUILDER" -eq 1 ] && [ "$HOST_PORT" = "$BUILDER_PORT" ]; then
    fail "SANDBOX_HOST_PORT=${HOST_PORT} 与 SANDBOX_BUILDER_PORT 相同"
  fi
  ok "host 端口 ${HOST_PORT}（与业务端口错开）"
fi
if [ "$DO_BUILDER" -eq 1 ]; then
  for p in "${BASE_PORTS[@]}"; do
    [ "$BUILDER_PORT" != "$p" ] || fail "SANDBOX_BUILDER_PORT=${BUILDER_PORT} 与其它端口冲突（业务 / 回调 / host）"
  done
  ok "builder 端口 ${BUILDER_PORT}（与业务端口错开）"
fi

# 后端本次要补的进程环境（release 文件 / 本地 builder 目标）
BACKEND_EXTRA_ENV=()
if [ "$DO_HOST" -eq 1 ]; then
  # 容器里的 /api/sandbox/* 必须打到 **host listener**（P1-25 设计稿 §9），不是网关。
  # ⚠️ 控制面的执行面已固定为 host（e-4），不再有 SANDBOX_EXECUTION 开关。
  # ★ 地址优先用显式配置（infra/.env / 进程环境）：macOS / Windows 的沙箱在 internal 网络里
  #   **解析不了 host.docker.internal**（OrbStack 实测 EAI_AGAIN），必须指向与沙箱网双宿的 relay
  #   （infra/.env 默认 `http://doubulea-sandbox-relay:14001`，relay 再转发到 host listener）。
  #   Linux 同宿主也可以直接用 relay（或显式给宿主机地址）；留空才退回 host.docker.internal。
  CONTAINER_BACKEND_URL="$(env_any SANDBOX_BACKEND_URL)"
  if [ -z "$CONTAINER_BACKEND_URL" ]; then
    CONTAINER_BACKEND_URL="http://host.docker.internal:${HOST_PORT}"
    case "$(uname -s)" in
      Linux) warn 'Linux dev：host.docker.internal 不走 --add-host 时可能不可解析；建议在 infra/.env 显式给 SANDBOX_BACKEND_URL' ;;
    esac
  fi
  BACKEND_EXTRA_ENV+=(
    "SANDBOX_RELEASE_FILE=$RELEASE_FILE"
    "SANDBOX_BACKEND_URL=$CONTAINER_BACKEND_URL"
  )
  info "容器回调地址：SANDBOX_BACKEND_URL=${CONTAINER_BACKEND_URL}（host listener）"
fi
if [ "$DO_BUILDER" -eq 1 ]; then
  BUILDER_URL_CFG="$(env_any SANDBOX_BUILDER_URL)"
  BUILDER_TARGETS_CFG="$(env_any SANDBOX_BUILDER_TARGETS)"
  if [ -z "$BUILDER_URL_CFG" ] && [ -z "$BUILDER_TARGETS_CFG" ]; then
    BACKEND_EXTRA_ENV+=("SANDBOX_BUILDER_ID=$BUILDER_ID" "SANDBOX_BUILDER_URL=http://127.0.0.1:${BUILDER_PORT}")
    # 本地 builder 的密钥与控制面必须是同一份（.env 里没配时上面给了 dev 默认值）
    if [ -n "$BUILDER_SIGNING_KEY_FILE" ]; then
      BACKEND_EXTRA_ENV+=("SANDBOX_BUILDER_SIGNING_KEY_FILE=$BUILDER_SIGNING_KEY_FILE")
    elif [ -n "$BUILDER_SIGNING_KEY" ]; then
      BACKEND_EXTRA_ENV+=("SANDBOX_BUILDER_SIGNING_KEY=$BUILDER_SIGNING_KEY")
    fi
    info "后端 builder 目标：${BUILDER_ID}@http://127.0.0.1:${BUILDER_PORT}（本次进程环境）"
  elif [ -n "$BUILDER_TARGETS_CFG" ]; then
    info "后端 builder 目标来自 SANDBOX_BUILDER_TARGETS=${BUILDER_TARGETS_CFG}"
  else
    info "后端 builder 目标来自 SANDBOX_BUILDER_URL=${BUILDER_URL_CFG}"
  fi
fi

mkdir -p "$LOG_DIR" "$PID_DIR"

# -- 已在跑？ ----------------------------------------------------------

already=0
pid_alive "$PID_DIR/backend.pid"  && { warn "后端已在跑（pid $(cat "$PID_DIR/backend.pid")）";  already=1; }
pid_alive "$PID_DIR/gateway.pid"  && { warn "网关已在跑（pid $(cat "$PID_DIR/gateway.pid")）";  already=1; }
pid_alive "$PID_DIR/frontend.pid" && { warn "前端已在跑（pid $(cat "$PID_DIR/frontend.pid")）"; already=1; }
[ "$DO_HOST" -eq 1 ]    && pid_alive "$PID_DIR/host.pid"    && { warn "sandbox-host 已在跑（pid $(cat "$PID_DIR/host.pid")）"; already=1; }
[ "$DO_BUILDER" -eq 1 ] && pid_alive "$PID_DIR/builder.pid" && { warn "sandbox-builder 已在跑（pid $(cat "$PID_DIR/builder.pid")）"; already=1; }
true
if [ "$already" -eq 1 ]; then
  if [ "$FORCE" -eq 1 ]; then
    info '--force：先把已有的进程停掉再起'
    bash "$SCRIPT_DIR/dev-stop.sh" || fail 'dev-stop.sh 失败，先手工收干净再重试'
  else
    fail "已在运行。要重启：bash infra/scripts/dev-run.sh --force（或先跑 dev-stop.sh）"
  fi
fi

# 注意后端不再用 BACKEND_PORT 直接监听（网关模式下它是网关的端口）
CHECK_PORTS=("$BACKEND_INTERNAL_PORT" "$FRONTEND_PORT")
[ -n "$GATEWAY_PORT" ] && CHECK_PORTS+=("$GATEWAY_PORT")
[ "$DO_HOST" -eq 1 ] && CHECK_PORTS+=("$HOST_PORT")
[ "$DO_BUILDER" -eq 1 ] && CHECK_PORTS+=("$BUILDER_PORT")
for p in "${CHECK_PORTS[@]}"; do
  [ -n "$p" ] || continue
  if port_busy "$p"; then
    warn "端口 $p 已被别的进程占用：$(port_pids "$p")"
    warn "（前端是 strictPort，占了会直接退出；网关/后端占了多半是别的项目或上次没收干净）"
    fail "端口冲突，先处理掉占用再重试（或 bash infra/scripts/dev-stop.sh --force）"
  fi
done
ok "端口 $(printf '%s ' "${CHECK_PORTS[@]}")空闲"

# -- 依赖安装（首次） ---------------------------------------------------

if [ "$DO_INSTALL" -eq 1 ] && [ ! -d "$REPO_ROOT/node_modules" ]; then
  step '安装依赖（首次，node_modules 不存在）'
  info '输出较多，先写进 .dev-logs/install.log，失败时再打印末尾'
  if ! pnpm install >"$LOG_DIR/install.log" 2>&1; then
    tail -20 "$LOG_DIR/install.log" >&2
    fail "pnpm install 失败，完整日志 $LOG_DIR/install.log"
  fi
  ok '依赖安装完成'
else
  info '依赖已就位（跳过 pnpm install；要强制装用 pnpm install）'
fi

# -- ① 依赖服务 --------------------------------------------------------

INFRA_READY=0
if [ "$DO_INFRA" -eq 1 ]; then
  step '① 依赖服务 postgres / redis / minio'

  infra_ready() {
    local c st
    for c in doubulea-postgres doubulea-redis doubulea-minio; do
      st="$("$DOCKER_BIN" inspect --format \
        '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$c" 2>/dev/null)"
      case "$st" in healthy|running) ;; *) return 1 ;; esac
    done
    return 0
  }

  if infra_ready; then
    ok '三个服务已在跑（跳过 dev-up.sh）'
  else
    info '调 dev-up.sh（构建/拉起/等健康/验收 PG 扩展）'
    extra=''
    "$DOCKER_BIN" image inspect 'doubulea/postgres:pg16-vector-bigm' >/dev/null 2>&1 \
      && extra='--no-build'
    [ -n "$extra" ] && info 'PG 镜像已存在 → 跳过重建（要重建：pnpm infra:build）'
    bash "$SCRIPT_DIR/dev-up.sh" $extra --timeout 180 || fail 'dev-up.sh 失败，见上方输出'
  fi
  INFRA_READY=1
else
  step '① 依赖服务'
  info '已跳过（--no-infra）—— 请确认 pg/redis/minio 已在跑，否则 ②③ 会失败'
fi

# -- ② 建表 + 种子 + 分区 ----------------------------------------------

if [ "$DO_DB" -eq 1 ]; then
  step '② 建表 / 种子账号 / 分区续期（幂等）'

  info 'db:deploy（应用已有迁移，不做 diff）'
  pnpm db:deploy >"$LOG_DIR/db.log" 2>&1 || {
    tail -20 "$LOG_DIR/db.log" >&2
    fail "pnpm db:deploy 失败，完整日志 $LOG_DIR/db.log"
  }
  ok '迁移已应用'

  info 'db:seed（幂等：已存在的账号只跳过、绝不改密码）'
  pnpm db:seed >"$LOG_DIR/seed.log" 2>&1 || {
    tail -20 "$LOG_DIR/seed.log" >&2
    warn '本仓高频原因：backend/generated/prisma 是"半生成"态（上次 prisma generate 被中断过）'
    warn '  修法：rm -rf backend/generated/prisma && pnpm db:generate，再重跑本脚本'
    fail "pnpm db:seed 失败，完整日志 $LOG_DIR/seed.log"
  }
  ok '种子完成'
  if grep -qE '初始密码|initialPassword|密码' "$LOG_DIR/seed.log" 2>/dev/null; then
    warn "种子账号的初始密码只打印一次 → $LOG_DIR/seed.log（别忘了它！）"
    printf '      %s' "$(grep -E 'admin|member|密码' "$LOG_DIR/seed.log" 2>/dev/null | head -4 | tr '\n' ' ' | cut -c1-200)"
    printf '%s\n' "$C_X"
  fi

  info 'db:partitions（messages / usage_records 按月分区续期）'
  pnpm db:partitions >"$LOG_DIR/partitions.log" 2>&1 \
    && ok '分区已续期' \
    || warn "分区续期失败（不致命 —— 只在跨月写库时才炸）：$LOG_DIR/partitions.log"
else
  step '② 建表 / 种子'
  info '已跳过（--no-db）'
fi

# -- ③ 后端 ------------------------------------------------------------

step "③ 后端（tsx watch）→ http://127.0.0.1:${BACKEND_INTERNAL_PORT}"

: >"$LOG_DIR/backend.log"
# ⚠️ 顺手接走 stdin（</dev/null）：vite 把 stdin 的 EOF 当作 Ctrl+D，stdin 一关它就退出
#    （症状 = 日志 "VITE ready" 之后紧跟 [ELIFECYCLE] Command failed）。backend 是 tsx watch、
#    不理会 stdin，一并接走以保持一致。
# ⚠️ 端口用**进程环境**覆盖 `infra/.env`（后端配置是"进程环境优先、文件只补缺"）：
#    网关模式下后端退到 +1，否则 `ROUTER_UPSTREAMS` 与网关自己抢同一个端口。
#    `SANDBOX_INSTANCE_ADVERTISE_ADDR` 一并指向真实端口（默认是 hostname:BACKEND_PORT，
#    那会让网关回连到网关自己）；地址可由 infra/.env 覆盖。
adv_env="$(env_value SANDBOX_INSTANCE_ADVERTISE_ADDR)"
if [ -n "$adv_env" ]; then
  host_part="${adv_env%%:*}"
else
  host_part="$(hostname)"
fi
BACKEND_ADVERTISE_ADDR="${host_part}:${BACKEND_INTERNAL_PORT}"

# ⚠️ 实例 id 默认是 `os.hostname()`，而宿主机上常已跑着**部署形态**的后端（`deploy/scripts/up.sh`，
#    见 `deploy/scripts/_lib.sh`：`SANDBOX_INSTANCE_ADVERTISE_ADDR=host.docker.internal:<BACKEND_PORT>`）。
#    它占着 `sandbox:instance:<hostname>` 的抢注 → dev 后端会以"同名实例在线"拒启。
#    ⇒ dev 后端换一个 `-dev` 后缀的实例名（`infra/.env` 显式配了 SANDBOX_INSTANCE_ID 就尊重它）。
#    代价：本机 dev 起的沙箱账本/队列与部署实例不同名，正好互不干扰。
inst_env="$(env_value SANDBOX_INSTANCE_ID)"
if [ -n "$inst_env" ]; then
  BACKEND_INSTANCE_ID="$inst_env"
else
  BACKEND_INSTANCE_ID="$(hostname)"
fi

backend_env=(
  "BACKEND_PORT=$BACKEND_INTERNAL_PORT"
  "SANDBOX_INSTANCE_ID=$BACKEND_INSTANCE_ID"
  "SANDBOX_INSTANCE_ADVERTISE_ADDR=$BACKEND_ADVERTISE_ADDR"
)
# P1-25：host 模式开关 / release 文件 / 本地 builder 目标（进程环境优先于 infra/.env）
# ⚠️ bash 3.2（macOS 自带）+ set -u 下展开空数组会报 unbound ⇒ 先判长度再拼。
if [ "${#BACKEND_EXTRA_ENV[@]}" -gt 0 ]; then backend_env+=("${BACKEND_EXTRA_ENV[@]}"); fi
env "${backend_env[@]}" nohup pnpm dev:backend >>"$LOG_DIR/backend.log" 2>&1 </dev/null &
BACKEND_PID=$!
echo "$BACKEND_PID" >"$PID_DIR/backend.pid"
info "已后台启动（pid ${BACKEND_PID}，日志 ${LOG_DIR}/backend.log）"
info "监听端口 ${BACKEND_INTERNAL_PORT}；实例 ${BACKEND_INSTANCE_ID} 上报地址 ${BACKEND_ADVERTISE_ADDR}"
if [ "$DO_HOST" -eq 1 ]; then
  info "执行面 host（容器归 sandbox-host；release=${RELEASE_FILE}）"
fi

if wait_until '后端 /health = 200' "$TIMEOUT_SEC" backend_up; then
  ok "后端就绪 —— http://127.0.0.1:${BACKEND_INTERNAL_PORT}/health"
else
  printf '\n%s--- backend.log 末尾 ---%s\n' "$C_D" "$C_X"
  tail -25 "$LOG_DIR/backend.log"
  printf '\n'
  fail "后端 ${TIMEOUT_SEC}s 内没起来（配置校验失败？见上面的日志）"
fi

# -- ④ 网关 ------------------------------------------------------------

if [ "$DO_GATEWAY" -eq 1 ]; then
  step "④ 路由网关（tsx）→ http://127.0.0.1:${GATEWAY_PORT}"

  : >"$LOG_DIR/gateway.log"
  # 端口/上游走进程环境，和 compose 一样优先于 infra/.env：
  #   · `ROUTER_PORT` = BACKEND_PORT（.env 里多半也是这个值，显式传只为防 dev 内网端口被误用）
  #   · `ROUTER_UPSTREAMS` = 本机后端；留空 = 网关不知道转给谁（config.ts 直接拒启）
  #   · `ROUTER_DISCOVERY_SEC=0` —— **dev 里默认关掉自动发现**（可用 `DEV_ROUTER_DISCOVERY_SEC` 打开）：
  #     本机的 Redis 常与**部署形态**共用（`infra/.env` 的 REDIS_URL），注册表里有
  #     `host.docker.internal:13000` / 别的机器 `a`、`jiaxie` 之类**从宿主机根本连不上的地址**；
  #     开着发现，10s 后上游表就被这些地址污染，/api 一半请求 502，看起来像"网关坏了"。
  #     要调"实例发现/负载感知"就把 `DEV_ROUTER_DISCOVERY_SEC=10` 传进来（并确认注册表里的地址可回连）。
  discovery_sec="$(env_value DEV_ROUTER_DISCOVERY_SEC)"
  [ -n "$discovery_sec" ] || discovery_sec=0
  #   · `ROUTER_CONTROLLER_TARGET`（P1-25b-5）= 本机的控制面（后端内网口）：沙箱回调
  #     `/internal/sandbox/*` 只转给它。缺省值虽然是"静态上游第一台"，但显式写死可避免
  #     共享 Redis 时被别的上游抢先。
  ROUTER_HOST=127.0.0.1 \
  ROUTER_PORT="$GATEWAY_PORT" \
  ROUTER_UPSTREAMS="127.0.0.1:${BACKEND_INTERNAL_PORT}" \
  ROUTER_CONTROLLER_TARGET="127.0.0.1:${BACKEND_INTERNAL_PORT}" \
  ROUTER_DISCOVERY_SEC="$discovery_sec" \
  BACKEND_PORT="$BACKEND_INTERNAL_PORT" \
    nohup pnpm router:dev >>"$LOG_DIR/gateway.log" 2>&1 </dev/null &
  GATEWAY_PID=$!
  echo "$GATEWAY_PID" >"$PID_DIR/gateway.pid"
  info "已后台启动（pid ${GATEWAY_PID}，日志 ${LOG_DIR}/gateway.log）"
  info "ROUTER_UPSTREAMS=127.0.0.1:${BACKEND_INTERNAL_PORT}（静态种子）；自动发现 ROUTER_DISCOVERY_SEC=${discovery_sec}（0 = 关闭；要调实例发现/负载感知：DEV_ROUTER_DISCOVERY_SEC=10 再跑）"

  if wait_until "网关 ${GATEWAY_PORT} /router/health = 200" "$TIMEOUT_SEC" gateway_up; then
    ok "网关就绪 —— http://127.0.0.1:${GATEWAY_PORT}/router/health（网关自身探活；/health 已转发后端）"
  else
    printf '\n%s--- gateway.log 末尾 ---%s\n' "$C_D" "$C_X"
    tail -25 "$LOG_DIR/gateway.log"
    printf '\n'
    warn "后端还在后台跑（pid $(cat "$PID_DIR/backend.pid" 2>/dev/null)）"
    warn "整体收掉：bash infra/scripts/dev-stop.sh"
    fail "网关 ${TIMEOUT_SEC}s 内没起来（${GATEWAY_PORT} 被占 / ROUTER_* 配置非法？见上面的日志）"
  fi
else
  step '④ 路由网关'
  info '已跳过（--no-gateway）—— 前端直连后端，路由/粘性那一层不参与调试'
fi

# -- ⑤ 前端 ------------------------------------------------------------

# 前端 dev 代理目标：网关开启时 = 网关（浏览器请求也走网关：/api 粘性、/health，
# 正是生产 nginx 的形态）；--no-gateway 时退回后端。
if [ "$DO_GATEWAY" -eq 1 ]; then
  PROXY_TARGET_PORT="$GATEWAY_PORT"
else
  PROXY_TARGET_PORT="$BACKEND_INTERNAL_PORT"
fi

step "⑤ 前端（vite）→ http://localhost:${FRONTEND_PORT}"

: >"$LOG_DIR/frontend.log"
VITE_DEV_PROXY_TARGET="http://127.0.0.1:${PROXY_TARGET_PORT}" \
  nohup pnpm dev:frontend >>"$LOG_DIR/frontend.log" 2>&1 </dev/null &
FRONTEND_PID=$!
echo "$FRONTEND_PID" >"$PID_DIR/frontend.pid"
info "已后台启动（pid ${FRONTEND_PID}，日志 ${LOG_DIR}/frontend.log）"
info "VITE_DEV_PROXY_TARGET=http://127.0.0.1:${PROXY_TARGET_PORT}（不传会静默串到别的项目）"

if wait_until '前端 5174 可访问' "$TIMEOUT_SEC" frontend_up; then
  ok "前端就绪 —— http://localhost:${FRONTEND_PORT}/"
else
  printf '\n%s--- frontend.log 末尾 ---%s\n' "$C_D" "$C_X"
  tail -25 "$LOG_DIR/frontend.log"
  printf '\n'
  warn "后端/网关这时候已经起来了、还在后台跑"
  warn "整体收掉：bash infra/scripts/dev-stop.sh"
  fail "前端 ${TIMEOUT_SEC}s 内没起来（5174 被占 / 依赖没装？见上面的日志）"
fi

# -- ⑥ sandbox-host（P1-25b） -------------------------------------------

if [ "$DO_HOST" -eq 1 ]; then
  step "⑥ sandbox-host（P1-25b）→ http://127.0.0.1:${HOST_PORT}"

  : >"$LOG_DIR/host.log"
  # 这两个包不会自己读 infra/.env（它们是独立的执行面 / 构建面包），
  # 所以用 node --env-file；进程环境里的 dev 默认值优先于文件。
  # host 的 registry 白名单：manifest 里出现过的 repo 主机（dev 通常是 localhost:5000）。
  # 留空 ⇒ artifacts pull 一律 `registry-not-allowed`，host 永远 ready=false（2026-11-26 实测）。
  HOST_REGISTRIES="$(env_any HOST_ALLOWED_REGISTRIES)"
  if [ -z "$HOST_REGISTRIES" ] && [ -f "$RELEASE_FILE" ]; then
    HOST_REGISTRIES="$(node -e '
      const fs = require("node:fs")
      const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
      const out = new Set()
      const add = (v) => {
        if (typeof v !== "string" || v === "") return
        const host = v.replace(/^https?:\/\//, "").split("/")[0]
        if (host !== "") out.add(host)
      }
      for (const v of Object.values(j.build?.repos ?? {})) add(v)
      add(j.sandbox?.base?.repo)
      add(j.sandbox?.toolbox?.repo)
      process.stdout.write([...out].join(","))
    ' "$RELEASE_FILE" 2>/dev/null)"
    [ -n "$HOST_REGISTRIES" ] && info "host registry 白名单（dev 默认，取自 release.json）：${HOST_REGISTRIES}"
  fi
  # host 平台：从源码跑 host 时 Node 报 darwin/arm64，但容器 / manifest 的平台是 linux/arm64。
  # 不覆盖 ⇒ 每个 runtime 变体都因"平台不覆盖"被跳过（0/7），控制面也不会把 host 当候选。
  # 优先用 manifest 的唯一平台（它才是制品真正覆盖的平台），否则取 docker 引擎并归一写
  # （docker info 在 Apple Silicon 上报 linux/aarch64，而 manifest 写 linux/arm64）。
  HOST_PLATFORM="$(env_any SANDBOX_HOST_PLATFORM)"
  if [ -z "$HOST_PLATFORM" ] && [ -f "$RELEASE_FILE" ]; then
    HOST_PLATFORM="$(node -e '
      const fs = require("node:fs")
      const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
      const list = Array.isArray(j.platforms) ? j.platforms : []
      process.stdout.write(list.length === 1 ? list[0] : "")
    ' "$RELEASE_FILE" 2>/dev/null)"
  fi
  if [ -z "$HOST_PLATFORM" ]; then
    HOST_PLATFORM="$("$DOCKER_BIN" info --format '{{.OSType}}/{{.Architecture}}' 2>/dev/null)"
    case "$HOST_PLATFORM" in
      */aarch64) HOST_PLATFORM="${HOST_PLATFORM%/*}/arm64" ;;
      */x86_64)  HOST_PLATFORM="${HOST_PLATFORM%/*}/amd64" ;;
    esac
  fi
  [ -n "$HOST_PLATFORM" ] && info "host 平台（dev 默认）：${HOST_PLATFORM}"
  host_env=(
    "SANDBOX_HOST_ID=$HOST_ID"
    "SANDBOX_HOST_PORT=$HOST_PORT"
    "SANDBOX_HOST_BIND=$HOST_BIND"
    "SANDBOX_HOST_ADVERTISE_HOST=$HOST_ADVERTISE_HOST"
    "SANDBOX_HOST_PLATFORM=$HOST_PLATFORM"
    "SANDBOX_HOST_STATE_ROOT=$HOST_STATE_ROOT"
    "SANDBOX_HOST_WORKSPACE_ROOT=$HOST_WORKSPACE_ROOT"
    "SANDBOX_HOST_CALLBACK_URL=$HOST_CALLBACK_URL"
    "SANDBOX_HOST_RELEASE_FILE=$RELEASE_FILE"
    "HOST_ALLOWED_REGISTRIES=$HOST_REGISTRIES"
    "HOST_DOCKER_BIN=$DOCKER_BIN"
  )
  nohup env "${host_env[@]}" node --env-file="$ENV_FILE" --import tsx \
    "$REPO_ROOT/sandbox-host/src/main.ts" >>"$LOG_DIR/host.log" 2>&1 </dev/null &
  HOST_PID=$!
  echo "$HOST_PID" >"$PID_DIR/host.pid"
  info "已后台启动（pid ${HOST_PID}，日志 ${LOG_DIR}/host.log）"
  info "state=${HOST_STATE_ROOT} workspace=${HOST_WORKSPACE_ROOT}"
  info "回调 → ${HOST_CALLBACK_URL}"

  if wait_until 'sandbox-host /host/health = 200' "$TIMEOUT_SEC" host_up; then
    host_health="$(curl -s --noproxy '*' --max-time 3 "http://${HOST_PROBE_HOST}:${HOST_PORT}/host/health" 2>/dev/null)"
    case "$host_health" in
      *'"ready":true'*)  ok "sandbox-host 就绪（ready=true）—— http://127.0.0.1:${HOST_PORT}/host/health" ;;
      *) warn 'sandbox-host 已起，但 ready=false（制品 / 侧车 / runtime 还没补齐；见 .dev-logs/host.log）'
         printf '      %s\n' "$(printf '%s' "$host_health" | cut -c1-300)" ;;
    esac
  else
    printf '\n%s--- host.log 末尾 ---%s\n' "$C_D" "$C_X"
    tail -25 "$LOG_DIR/host.log"
    printf '\n'
    warn "后端/网关/前端仍在后台跑；整体收掉：bash infra/scripts/dev-stop.sh"
    fail "sandbox-host ${TIMEOUT_SEC}s 内没起来（release.json / 密钥 / 端口 / state 目录？见上面的日志）"
  fi
else
  step '⑥ sandbox-host'
  info '已跳过（--no-host；仅当 host 在别的机器上、共享同一 Redis 时成立）'
fi

# -- ⑦ sandbox-builder（P1-25c） ----------------------------------------

if [ "$DO_BUILDER" -eq 1 ]; then
  step "⑦ sandbox-builder（P1-25c）→ http://127.0.0.1:${BUILDER_PORT}"

  : >"$LOG_DIR/builder.log"
  builder_env=(
    "SANDBOX_BUILDER_ID=$BUILDER_ID"
    "SANDBOX_BUILDER_PORT=$BUILDER_PORT"
    "SANDBOX_BUILDER_BIND=$BUILDER_BIND"
    "SANDBOX_BUILDER_ADVERTISE_HOST=$BUILDER_ADVERTISE_HOST"
    "SANDBOX_BUILDER_RUNTIME_CONTEXT=$BUILDER_RUNTIME_CONTEXT"
    "SANDBOX_BUILDER_STATE_ROOT=$BUILDER_STATE_ROOT"
    "SANDBOX_BUILDER_REGISTRY=$BUILDER_REGISTRY"
    "SANDBOX_BUILDER_DOCKER_BIN=$DOCKER_BIN"
  )
  if [ -n "$BUILDER_SIGNING_KEY_FILE" ]; then
    builder_env+=("SANDBOX_BUILDER_SIGNING_KEY_FILE=$BUILDER_SIGNING_KEY_FILE")
  else
    builder_env+=("SANDBOX_BUILDER_SIGNING_KEY=$BUILDER_SIGNING_KEY")
  fi
  nohup env "${builder_env[@]}" node --env-file="$ENV_FILE" --import tsx \
    "$REPO_ROOT/sandbox-builder/src/main.ts" >>"$LOG_DIR/builder.log" 2>&1 </dev/null &
  BUILDER_PID=$!
  echo "$BUILDER_PID" >"$PID_DIR/builder.pid"
  info "已后台启动（pid ${BUILDER_PID}，日志 ${LOG_DIR}/builder.log）"
  info "runtime context=${BUILDER_RUNTIME_CONTEXT} state=${BUILDER_STATE_ROOT}"

  if wait_until "sandbox-builder ${BUILDER_PORT} 监听" "$TIMEOUT_SEC" builder_up; then
    ok "sandbox-builder 已就绪（TCP ${BUILDER_PORT}）"
  else
    printf '\n%s--- builder.log 末尾 ---%s\n' "$C_D" "$C_X"
    tail -25 "$LOG_DIR/builder.log"
    printf '\n'
    warn "后端/网关/前端仍在后台跑；整体收掉：bash infra/scripts/dev-stop.sh"
    fail "sandbox-builder ${TIMEOUT_SEC}s 内没起来（签名密钥 / runtime context / 端口？见上面的日志）"
  fi
else
  step '⑦ sandbox-builder'
  info '已跳过（--no-builder；要按需构建 runtime 时去掉这个参数）'
fi

# -- 汇总 --------------------------------------------------------------

step 'Ready'

pg_port="$(env_value POSTGRES_PORT)";        printf '  %sPostgreSQL   127.0.0.1:%s%s\n' "$C_D" "${pg_port:-5432}" "$C_X"
redis_port="$(env_value REDIS_PORT)";        printf '  %sRedis        127.0.0.1:%s%s\n' "$C_D" "${redis_port:-6379}" "$C_X"
minio_api="$(env_value MINIO_API_PORT)";     printf '  %sMinIO API    127.0.0.1:%s%s\n' "$C_D" "${minio_api:-9000}" "$C_X"
printf '  %s后端         http://127.0.0.1:%s%s\n' "$C_D" "$BACKEND_INTERNAL_PORT" "$C_X"
if [ "$DO_GATEWAY" -eq 1 ]; then
  printf '  %s网关         http://127.0.0.1:%s（/api 走这里）%s\n' "$C_D" "$GATEWAY_PORT" "$C_X"
else
  printf '  %s网关         ——（--no-gateway，前端直连后端）%s\n' "$C_D" "$C_X"
fi
printf '  %s前端         http://localhost:%s/%s\n' "$C_G" "$FRONTEND_PORT" "$C_X"
if [ "$DO_HOST" -eq 1 ]; then
  printf '  %s沙箱 host    http://127.0.0.1:%s（%s）%s\n' "$C_D" "$HOST_PORT" "$HOST_ID" "$C_X"
fi
if [ "$DO_BUILDER" -eq 1 ]; then
  printf '  %s构建面       http://127.0.0.1:%s（%s）%s\n' "$C_D" "$BUILDER_PORT" "$BUILDER_ID" "$C_X"
fi

printf '\n  %s日志%s  tail -f .dev-logs/backend.log   /   tail -f .dev-logs/gateway.log   /   tail -f .dev-logs/frontend.log\n' "$C_D" "$C_X"
if [ "$DO_HOST" -eq 1 ]; then
  printf '        %s tail -f .dev-logs/host.log%s\n' "$C_D" "$C_X"
fi
if [ "$DO_BUILDER" -eq 1 ]; then
  printf '        %s tail -f .dev-logs/builder.log%s\n' "$C_D" "$C_X"
fi
printf '  %s账号%s  admin / member（初始密码见 .dev-logs/seed.log；俩都是首登改密态）\n' "$C_D" "$C_X"
printf '  %s停止%s  bash infra/scripts/dev-stop.sh\n' "$C_D" "$C_X"
printf '  %s提示%s  代理没串对？curl -s --noproxy '"'"'*'"'"' http://localhost:%s/api/auth/me 应返回本项目 401 信封\n' "$C_D" "$C_X" "$FRONTEND_PORT"
if [ "$DO_GATEWAY" -eq 1 ]; then
  printf '  %s提示%s  网关看见哪些上游：curl -s --noproxy '"'"'*'"'"' http://127.0.0.1:%s/router/health | jq .discovery\n' "$C_D" "$C_X" "$GATEWAY_PORT"
fi
if [ "$INFRA_READY" -eq 1 ] && [ "$DO_HOST" -eq 0 ]; then
  printf '  %s注意%s  本次未起 host：工作区树 / 沙箱派活没有执行面（确认别的机器上有 host 且共享同一 Redis）\n' "$C_Y" "$C_X"
fi
if [ "$DO_HOST" -eq 1 ]; then
  printf '  %s注意%s  host 形态派活依赖 release.json 里 toolbox/agent/runtime/侧车的 digest 可拉取；ready=false 时 tail -f .dev-logs/host.log\n' "$C_Y" "$C_X"
fi
printf '\n'

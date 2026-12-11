#!/usr/bin/env bash
# =====================================================================
# roles.sh —— **五角色**（backend / gateway / frontend / sandbox-host /
# sandbox-builder）的公共起停、健康判据、摘流与侧车（P1-25e-1）
#
# 被 up.sh / rollout.sh source（依赖 _lib.sh 已 source）。**唯一的角色配置面**：
# rollout 重建时必须与 up.sh 用同一套 docker run 参数，否则"滚动升级"会静默改配置。
#
# 边界（与设计稿 §10.1 / b-8 一致）：
#   · 平台三角色（backend / gateway / frontend）与 sandbox-builder：模板按 `release.json` 的
#     `platform.*` + `build.repos.*` 拉 `{repo}@{digest}`；
#   · sandbox-host：模板只起 host 自己；**egress 归 host**（模板不创建同名容器）；
#   · relay / docker-cli：模板按 `infra.*` 的 digest 起，host 只**如实探测**。
# =====================================================================

# shellcheck shell=bash

ROLE_NAMES='backend gateway frontend sandbox-host sandbox-builder'

role_valid() {
  case "$1" in
    backend|gateway|frontend|sandbox-host|sandbox-builder) return 0 ;;
    *) return 1 ;;
  esac
}

role_container() {
  case "$1" in
    backend) printf '%s' "$C_BACKEND" ;;
    gateway) printf '%s' "$C_GATEWAY" ;;
    frontend) printf '%s' "$C_FRONTEND" ;;
    sandbox-host) printf '%s' "$C_SANDBOX_HOST" ;;
    sandbox-builder) printf '%s' "$C_SANDBOX_BUILDER" ;;
    *) return 1 ;;
  esac
}

role_uses_manifest() {
  case "$1" in
    backend|gateway|frontend|sandbox-host|sandbox-builder) return 0 ;;
    *) return 1 ;;
  esac
}

role_has_default_image() {
  case "$1" in backend|gateway|frontend) return 0 ;; *) return 1 ;; esac
}

# 角色的镜像引用（manifest 优先；legacy 三角色可退回 tag）。失败 ⇒ 由调用方 die。
role_resolve_image() {
  local role="$1" image=''
  if image="$(role_image "$role" 2>/dev/null)" && [ -n "$image" ]; then
    printf '%s' "$image"
    return 0
  fi
  if role_has_default_image "$role"; then
    role_legacy_image "$role"
    return 0
  fi
  return 1
}

# 角色的 env（容器内读，用于迁移守卫 / 摘流 id）
role_container_env() {
  local container="$1" key="$2"
  docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$container" 2>/dev/null \
    | sed -n "s/^${key}=//p" | head -1
}

# ── 摘流 / 恢复（Redis 键；与网关 / 调度读的**同一事实来源**）──────────────
# 不依赖 redis-cli：用 node 直接说 RESP（部署包只有 docker 也能摘流）。
role_redis_cmd() {
  local command="$1" key="$2" value="${3:-1}"
  if [ -z "${REDIS_URL:-}" ]; then
    warn '没有 REDIS_URL ⇒ 无法摘流（继续，但不假装已摘）'
    return 1
  fi
  if command -v redis-cli >/dev/null 2>&1; then
    redis-cli -u "$REDIS_URL" "$command" "$key" ${value:+"$value"} >/dev/null 2>&1
    return $?
  fi
  node -e '
    const net = require("node:net")
    const [urlText, command, key, value] = process.argv.slice(1)
    const url = new URL(urlText)
    const socket = net.connect(Number(url.port || 6379), url.hostname)
    let buffer = ""
    const send = (...parts) => {
      const body = parts.join("\r\n")
      socket.write(`*${parts.length}\r\n${parts.map((part) => `$${Buffer.byteLength(part)}\r\n${part}\r\n`).join("")}`)
      void body
    }
    socket.on("connect", () => {
      if (url.password) send("AUTH", url.password)
      send(command.toUpperCase(), key, ...(value === undefined ? [] : [value]))
      socket.end()
    })
    socket.on("data", (chunk) => { buffer += chunk.toString("utf8") })
    socket.on("error", () => process.exit(1))
    socket.on("close", () => {
      if (buffer.startsWith("-")) process.exit(1)
      process.exit(0)
    })
    setTimeout(() => process.exit(1), 5000)
  ' "$REDIS_URL" "$command" "$key" ${value:+"$value"} >/dev/null 2>&1
}

role_drain() {
  local role="$1" key=''
  case "$role" in
    backend) key="cp:instance-drain:${CONTROL_PLANE_ID:-$INSTANCE_ID}" ;;
    sandbox-host) key="sandbox:host-drain:${SANDBOX_HOST_ID}" ;;
    *) return 0 ;;
  esac
  if role_redis_cmd SET "$key" 1; then
    ok "已摘流（${key}）"
    return 0
  fi
  # ⚠️ 摘流失败 ⇒ 不能继续：控制面仍会把新会话派到这台，滚动期间会撞上"正在停的容器"。
  die "摘流失败（${key}）：检查 REDIS_URL 可达性 / 权限；修好后重跑 rollout"
}

role_undrain() {
  local role="$1" key=''
  case "$role" in
    backend) key="cp:instance-drain:${CONTROL_PLANE_ID:-$INSTANCE_ID}" ;;
    sandbox-host) key="sandbox:host-drain:${SANDBOX_HOST_ID}" ;;
    *) return 0 ;;
  esac
  if role_redis_cmd DEL "$key"; then
    ok "已恢复（删除 ${key}）"
  else
    warn "恢复失败（删除 ${key}）—— 若角色健康，请手工清理这个键"
  fi
}

# ── 迁移守卫（§10.2 / §10.1「rollout 与一次性迁移的先后顺序」）─────────────
# 现在的 v1 节点 = 旧 backend 容器（taskAgent）占着 docker.sock 与 WORKSPACE_ROOT。
# 在它还没被停掉换 host 之前跑 `--role sandbox-host` 会形成双写 ⇒ **明确拒绝**。
role_migration_guard() {
  local host_container="$1" backend_container="$2" backend_exec
  if ! exists "$backend_container"; then
    return 0
  fi
  backend_exec="$(role_container_env "$backend_container" SANDBOX_EXECUTION)"
  # P1-25e-3：不再看 DOUBULEA_NODE_ROLE（档位已删除）。未显式设 SANDBOX_EXECUTION=host
  # 的旧 backend 仍然占着 docker.sock / WORKSPACE_ROOT ⇒ 同样是"未迁移"。
  if [ "$backend_exec" != 'host' ]; then
    die "该节点未完成 §10.2 迁移：旧 backend（${backend_container}）仍是 Sandbox 宿主
      （SANDBOX_EXECUTION=${backend_exec:-未设置}），
      仍持有 /var/run/docker.sock 与 ${WORKSPACE_ROOT}。
      先按 §10.2 第 3~4 步停旧执行面并起 sandbox-host，再对这个节点 rollout ——
      否则 host 与旧 backend 会双写同一目录。"
  fi
}

role_assert_migrated_for_host() {
  local host_container="$1"
  if ! exists "$host_container"; then
    die "sandbox-host 角色不存在（${host_container}）：rollout 只替换已存在的角色。
      首次上 v2 请先按 §10.2 迁移并用 `deploy/scripts/up.sh --role sandbox-host` 起 host。"
  fi
  role_migration_guard "$host_container" "$C_BACKEND"
}

# ── docker run 参数（**唯一一份**；up.sh 与 rollout.sh 都走这里）────────────
# 用法：role_docker_args <role> <image>  ⇒ 全局 ROLE_ARGS（不含 `docker` 本体）
role_docker_args() {
  local role="$1" image="$2"
  ROLE_ARGS=()
  case "$role" in
    backend) role_backend_args "$image" ;;
    gateway) role_gateway_args "$image" ;;
    frontend) role_frontend_args "$image" ;;
    sandbox-host) role_host_args "$image" ;;
    sandbox-builder) role_builder_args "$image" ;;
    *) die "未知角色：$role" ;;
  esac
}

role_backend_args() {
  local image="$1"
  ROLE_ARGS=(
    run -d --name "$C_BACKEND" --restart unless-stopped
    --network host
    -e NODE_ENV=production -e LOG_PRETTY=false -e TZ="$TZ"
    -e DATABASE_URL="$DATABASE_URL" -e REDIS_URL="$REDIS_URL"
    -e S3_ENDPOINT="$S3_ENDPOINT" -e S3_KEY="$S3_KEY" -e S3_SECRET="$S3_SECRET" -e S3_BUCKET="$POSTGRES_DB"
    -e CREDENTIAL_MASTER_KEY="$CREDENTIAL_MASTER_KEY"
    -e SESSION_TTL_HOURS="${SESSION_TTL_HOURS:-12}"
    -e SESSION_COOKIE_SECURE="${SESSION_COOKIE_SECURE:-}"
    -e CORS_ORIGINS="${CORS_ORIGINS:-}"
    -e CHATBOT_CONCURRENCY="${CHATBOT_CONCURRENCY:-50}" -e SANDBOX_CONCURRENCY="${SANDBOX_CONCURRENCY:-10}"
    -e SANDBOX_CALLBACK_PORT="${SANDBOX_CALLBACK_PORT:-13001}"
    # 容器眼里的 host listener 地址：默认走本机 sandbox-host 角色起的 relay
    # （relay listen=SANDBOX_CALLBACK_PORT，target=SANDBOX_HOST_PORT）。
    -e SANDBOX_BACKEND_URL="${SANDBOX_BACKEND_URL:-http://${C_RELAY}:${SANDBOX_CALLBACK_PORT:-13001}}"
    -e SANDBOX_INSTANCE_ID="$INSTANCE_ID"
    -e SANDBOX_INSTANCE_ADVERTISE_ADDR="$ADVERTISE_ADDR"
    -e CONTROL_PLANE_ID="${CONTROL_PLANE_ID:-$INSTANCE_ID}"
    -e BACKEND_PORT="$BACKEND_PORT" -e WORKSPACE_ROOT="$WORKSPACE_ROOT"
    -e DOUBULEA_SANDBOX_ROLE=backend
    -e DOUBULEA_CONTAINER_NAME="$C_BACKEND"
    -e SANDBOX_HOST_SIGNING_KEY="${SANDBOX_HOST_SIGNING_KEY:-}"
    -e SANDBOX_HOST_SIGNING_KEY_FILE="${SANDBOX_HOST_SIGNING_KEY_FILE:-}"
    -e SANDBOX_RELEASE_FILE="${SANDBOX_RELEASE_FILE:-}"
    -e SANDBOX_BUILDER_ID="${SANDBOX_BUILDER_ID:-}"
    -e SANDBOX_BUILDER_URL="${SANDBOX_BUILDER_URL:-}"
    -e SANDBOX_BUILDER_TARGETS="${SANDBOX_BUILDER_TARGETS:-}"
    -e SANDBOX_BUILDER_SIGNING_KEY="${SANDBOX_BUILDER_SIGNING_KEY:-}"
    -e SANDBOX_EGRESS_PUSH_SEC="${SANDBOX_EGRESS_PUSH_SEC:-30}"
    -e SANDBOX_NPM_REGISTRY="${SANDBOX_NPM_REGISTRY:-}"
    -e SANDBOX_APT_MIRROR="${SANDBOX_APT_MIRROR:-}"
    -e SANDBOX_APT_MIN_BPS="${SANDBOX_APT_MIN_BPS:-}"
    -e SANDBOX_NODE_DIST_MIRROR="${SANDBOX_NODE_DIST_MIRROR:-}"
    -e SANDBOX_RUST_DIST_MIRROR="${SANDBOX_RUST_DIST_MIRROR:-}"
    --health-cmd "node -e \"fetch('http://127.0.0.1:${BACKEND_PORT}/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\""
    --health-interval 15s --health-timeout 5s --health-retries 10 --health-start-period 40s
  )

  # v2：控制面**不碰** docker.sock / WORKSPACE 字节（设计稿 §3.2）。release.json 只读挂载给
  # runtime / toolbox / agent 的 digest 来源；workspace 字节走 host 签名 API。
  if release_available; then
    ROLE_ARGS+=( -v "$(release_file_path):/opt/doubulea/release.json:ro" )
    ROLE_ARGS+=( -e SANDBOX_RELEASE_FILE=/opt/doubulea/release.json )
  fi
  if [ -n "${SANDBOX_HOST_SIGNING_KEY_FILE:-}" ] && [ -f "${SANDBOX_HOST_SIGNING_KEY_FILE}" ]; then
    ROLE_ARGS+=( -v "${SANDBOX_HOST_SIGNING_KEY_FILE}:/opt/doubulea/host-signing.key:ro" )
    ROLE_ARGS+=( -e SANDBOX_HOST_SIGNING_KEY_FILE=/opt/doubulea/host-signing.key )
  fi
  ROLE_ARGS+=( "$image" )
}

role_gateway_args() {
  local image="$1"
  ROLE_ARGS=(
    run -d --name "$C_GATEWAY" --restart unless-stopped
    -e DOUBULEA_SANDBOX_ROLE=router -e NODE_ENV=production -e LOG_PRETTY=false -e TZ="$TZ"
    -e ROUTER_HOST=0.0.0.0 -e ROUTER_PORT="$GATEWAY_PORT"
    -e ROUTER_UPSTREAMS="${ROUTER_UPSTREAMS:-$ADVERTISE_ADDR}"
    -e ROUTER_DISCOVERY_SEC=10 -e ROUTER_LOAD_AWARE=true
    -e ROUTER_UPSTREAM_TIMEOUT_MS=30000 -e ROUTER_UPSTREAM_TIMEOUT_LONG_MS=900000
    -e SANDBOX_INSTANCE_HEARTBEAT_SEC=30 -e SANDBOX_OWNER_KEY_PREFIX=sandbox:owner
    -e BACKEND_PORT="$BACKEND_PORT" -e REDIS_URL="$REDIS_URL"
    -p "${GATEWAY_PORT}:${GATEWAY_PORT}"
    --health-cmd "node -e \"fetch('http://127.0.0.1:${GATEWAY_PORT}/router/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\""
    --health-interval 15s --health-timeout 5s --health-retries 10 --health-start-period 20s
    --add-host host.docker.internal:host-gateway
    --entrypoint node "$image" /app/backend/dist/backend/src/router/main.js
  )
}

role_frontend_args() {
  local image="$1"
  ROLE_ARGS=(
    run -d --name "$C_FRONTEND" --restart unless-stopped
    -e ROUTER_UPSTREAM="${FRONTEND_UPSTREAM:-http://host.docker.internal:${GATEWAY_PORT}}"
    -e CLIENT_MAX_BODY_MB=100
    --add-host host.docker.internal:host-gateway
    -p "${FRONTEND_PORT}:80"
    --health-cmd 'wget -qO- http://127.0.0.1/ >/dev/null || exit 1'
    --health-interval 15s --health-timeout 5s --health-retries 10 --health-start-period 5s
    "$image"
  )
}

role_host_args() {
  local image="$1" release_mount='' trust_mount='' signing_mount='' release_env='/opt/doubulea/release.json'
  if release_available; then
    release_mount="$(release_file_path)"
  fi
  if [ -n "${SANDBOX_HOST_TRUSTED_KEY_FILE:-}" ] && [ -f "${SANDBOX_HOST_TRUSTED_KEY_FILE}" ]; then
    trust_mount="$SANDBOX_HOST_TRUSTED_KEY_FILE"
  fi
  if [ -n "${SANDBOX_HOST_SIGNING_KEY_FILE:-}" ] && [ -f "${SANDBOX_HOST_SIGNING_KEY_FILE}" ]; then
    signing_mount="$SANDBOX_HOST_SIGNING_KEY_FILE"
  fi

  ROLE_ARGS=(
    run -d --name "$C_SANDBOX_HOST" --restart unless-stopped
    --network host
    -v /var/run/docker.sock:/var/run/docker.sock
    --group-add "$DOCKER_SOCKET_GID"
    -v "${SANDBOX_HOST_WORKSPACE_ROOT}:${SANDBOX_HOST_WORKSPACE_ROOT}"
    -v "${SANDBOX_HOST_STATE_ROOT}:${SANDBOX_HOST_STATE_ROOT}"
    -v "${SANDBOX_HOST_EGRESS_POLICY_DIR}:${SANDBOX_HOST_EGRESS_POLICY_DIR}"
    -v "${SANDBOX_HOST_SKILL_RUNTIME_ROOT}:${SANDBOX_HOST_SKILL_RUNTIME_ROOT}"
    -e NODE_ENV=production -e TZ="$TZ"
    -e SANDBOX_HOST_ID="$SANDBOX_HOST_ID"
    -e SANDBOX_HOST_PORT="$SANDBOX_HOST_PORT"
    -e SANDBOX_HOST_BIND=0.0.0.0
    -e SANDBOX_HOST_ADVERTISE_HOST="$SANDBOX_HOST_ADVERTISE_HOST"
    -e SANDBOX_HOST_STATE_ROOT="$SANDBOX_HOST_STATE_ROOT"
    -e SANDBOX_HOST_WORKSPACE_ROOT="$SANDBOX_HOST_WORKSPACE_ROOT"
    -e SANDBOX_HOST_SKILL_RUNTIME_ROOT="$SANDBOX_HOST_SKILL_RUNTIME_ROOT"
    -e SANDBOX_HOST_EGRESS_POLICY_DIR="$SANDBOX_HOST_EGRESS_POLICY_DIR"
    -e SANDBOX_HOST_EGRESS_CONTAINER="$SANDBOX_HOST_EGRESS_CONTAINER"
    -e SANDBOX_HOST_EGRESS_PORT="$SANDBOX_HOST_EGRESS_PORT"
    -e SANDBOX_HOST_SLOTS="$SANDBOX_HOST_SLOTS"
    -e SANDBOX_HOST_NETWORK="$SANDBOX_HOST_NETWORK"
    -e REDIS_URL="$REDIS_URL" -e SANDBOX_HOST_REDIS_URL="$REDIS_URL"
    -e SANDBOX_HOST_CALLBACK_URL="${SANDBOX_HOST_CALLBACK_URL:-http://${INSTANCE_IP}:${GATEWAY_PORT}}"
    -e SANDBOX_HOST_CONTROL_PLANES="${SANDBOX_HOST_CONTROL_PLANES:-}"
    -e SANDBOX_HOST_RELEASE_FILE="$release_env"
    -e HOST_ALLOWED_REGISTRIES="${HOST_ALLOWED_REGISTRIES:-}"
    -e HOST_ARTIFACT_REPO_PREFIX="${HOST_ARTIFACT_REPO_PREFIX:-doubulea/}"
    --health-cmd "node -e \"fetch('http://127.0.0.1:${SANDBOX_HOST_PORT}/host/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\""
    --health-interval 15s --health-timeout 5s --health-retries 20 --health-start-period 20s
  )

  # host / builder 的 env schema 是 `z.string().min(1).optional()`（空串不是"未设置"）⇒
  # 空值一律不传，否则 `-e S3_SECRET=` 会让 host 起不来。
  if [ -n "$SANDBOX_HOST_SIGNING_KEY" ]; then
    ROLE_ARGS+=( -e SANDBOX_HOST_SIGNING_KEY="$SANDBOX_HOST_SIGNING_KEY" )
  fi
  # url 类 env 也不能传空串（`z.string().url()` 会把 "" 判非法）
  [ -n "${SANDBOX_HOST_RELAY_URL:-}" ] && ROLE_ARGS+=( -e SANDBOX_HOST_RELAY_URL="$SANDBOX_HOST_RELAY_URL" )
  [ -n "${HOST_REGISTRY_PROXY_URL:-}" ] && ROLE_ARGS+=( -e HOST_REGISTRY_PROXY_URL="$HOST_REGISTRY_PROXY_URL" )
  [ -n "${HOST_REGISTRY_PROXY_TOKEN:-}" ] && ROLE_ARGS+=( -e HOST_REGISTRY_PROXY_TOKEN="$HOST_REGISTRY_PROXY_TOKEN" )
  [ -n "${HOST_REGISTRY_USERNAME:-}" ] && ROLE_ARGS+=( -e HOST_REGISTRY_USERNAME="$HOST_REGISTRY_USERNAME" )
  [ -n "${HOST_REGISTRY_PASSWORD:-}" ] && ROLE_ARGS+=( -e HOST_REGISTRY_PASSWORD="$HOST_REGISTRY_PASSWORD" )
  if [ -n "$S3_SECRET" ] && [ -n "$S3_ENDPOINT" ] && [ -n "$S3_KEY" ] && [ -n "$POSTGRES_DB" ]; then
    ROLE_ARGS+=( -e S3_ENDPOINT="$S3_ENDPOINT" -e S3_KEY="$S3_KEY" -e S3_SECRET="$S3_SECRET" -e S3_BUCKET="$POSTGRES_DB" )
  fi
  if [ -n "$release_mount" ]; then
    ROLE_ARGS+=( -v "${release_mount}:${release_env}:ro" )
  fi
  if [ -n "$trust_mount" ]; then
    ROLE_ARGS+=( -v "${trust_mount}:/opt/doubulea/release.pub.pem:ro" )
    ROLE_ARGS+=( -e SANDBOX_HOST_TRUSTED_KEY_FILE=/opt/doubulea/release.pub.pem )
  fi
  if [ -n "$signing_mount" ]; then
    ROLE_ARGS+=( -v "${signing_mount}:/opt/doubulea/host-signing.key:ro" )
    ROLE_ARGS+=( -e SANDBOX_HOST_SIGNING_KEY_FILE=/opt/doubulea/host-signing.key )
  fi
  ROLE_ARGS+=( "$image" )
}

role_builder_args() {
  local image="$1" runtime_context='' docker_config=''
  if [ -n "${SANDBOX_BUILDER_RUNTIME_CONTEXT:-}" ] && [ -d "${SANDBOX_BUILDER_RUNTIME_CONTEXT}" ]; then
    runtime_context="$SANDBOX_BUILDER_RUNTIME_CONTEXT"
  fi
  if [ -n "${SANDBOX_BUILDER_DOCKER_CONFIG:-}" ] && [ -d "${SANDBOX_BUILDER_DOCKER_CONFIG}" ]; then
    docker_config="$SANDBOX_BUILDER_DOCKER_CONFIG"
  fi

  ROLE_ARGS=(
    run -d --name "$C_SANDBOX_BUILDER" --restart unless-stopped
    --network host
    -v /var/run/docker.sock:/var/run/docker.sock
    --group-add "$DOCKER_SOCKET_GID"
    -v "${SANDBOX_BUILDER_STATE_ROOT}:${SANDBOX_BUILDER_STATE_ROOT}"
    -e NODE_ENV=production -e TZ="$TZ"
    -e SANDBOX_BUILDER_ID="$SANDBOX_BUILDER_ID"
    -e SANDBOX_BUILDER_PORT="$SANDBOX_BUILDER_PORT"
    -e SANDBOX_BUILDER_BIND=0.0.0.0
    -e SANDBOX_BUILDER_ADVERTISE_HOST="$SANDBOX_BUILDER_ADVERTISE_HOST"
    -e SANDBOX_BUILDER_STATE_ROOT="$SANDBOX_BUILDER_STATE_ROOT"
    -e SANDBOX_BUILDER_RUNTIME_CONTEXT="${SANDBOX_BUILDER_RUNTIME_CONTEXT:-/opt/doubulea/runtime}"
    -e SANDBOX_BUILDER_REGISTRY="$SANDBOX_BUILDER_REGISTRY"
    -e SANDBOX_BUILDER_BASE_REPO="$SANDBOX_BUILDER_BASE_REPO"
    -e SANDBOX_BUILDER_RUNTIME_REPO="$SANDBOX_BUILDER_RUNTIME_REPO"
    -e SANDBOX_BUILDER_PLATFORMS="$SANDBOX_BUILDER_PLATFORMS"
    -e SANDBOX_BUILDER_MAX_CONCURRENCY="$SANDBOX_BUILDER_MAX_CONCURRENCY"
    -e SANDBOX_NPM_REGISTRY="${SANDBOX_NPM_REGISTRY:-https://registry.npmjs.org}"
    -e SANDBOX_APT_MIRROR="${SANDBOX_APT_MIRROR:-}"
    -e SANDBOX_APT_MIN_BPS="${SANDBOX_APT_MIN_BPS:-32}"
    -e SANDBOX_NODE_DIST_MIRROR="${SANDBOX_NODE_DIST_MIRROR:-}"
    -e SANDBOX_RUST_DIST_MIRROR="${SANDBOX_RUST_DIST_MIRROR:-}"
    -e SANDBOX_UV_INDEX_URL="${SANDBOX_UV_INDEX_URL:-}"
    -e SANDBOX_PYPI_INDEX_URL="${SANDBOX_PYPI_INDEX_URL:-}"
    -e SANDBOX_NODE_IMAGE="${SANDBOX_NODE_IMAGE:-node:22-bookworm-slim}"
    -e SANDBOX_BUILDER_DOCKER_BIN="${SANDBOX_BUILDER_DOCKER_BIN:-docker}"
  )

  if [ -n "$SANDBOX_BUILDER_SIGNING_KEY" ]; then
    ROLE_ARGS+=( -e SANDBOX_BUILDER_SIGNING_KEY="$SANDBOX_BUILDER_SIGNING_KEY" )
  fi
  if [ -n "$runtime_context" ]; then
    ROLE_ARGS+=( -v "${runtime_context}:/opt/doubulea/runtime:ro" )
  fi
  if [ -n "$docker_config" ]; then
    # buildx 会在 DOCKER_CONFIG 下写 buildx 状态 ⇒ 必须可写（凭据本身仍由运维控制）
    ROLE_ARGS+=( -v "${docker_config}:/opt/docker-config" )
    ROLE_ARGS+=( -e SANDBOX_BUILDER_DOCKER_CONFIG=/opt/docker-config )
  fi
  if [ -n "${SANDBOX_BUILDER_SIGNING_KEY_FILE:-}" ] && [ -f "${SANDBOX_BUILDER_SIGNING_KEY_FILE}" ]; then
    ROLE_ARGS+=( -v "${SANDBOX_BUILDER_SIGNING_KEY_FILE}:/opt/doubulea/builder-signing.key:ro" )
    ROLE_ARGS+=( -e SANDBOX_BUILDER_SIGNING_KEY_FILE=/opt/doubulea/builder-signing.key )
  fi
  ROLE_ARGS+=( "$image" )
}

# ── 侧车（relay / docker-cli；egress 归 host）──────────────────────────────
role_sidecar_refs() {
  SIDECAR_EGRESS_REF="$(release_sidecar_ref egress 2>/dev/null || true)"
  SIDECAR_RELAY_REF="$(release_sidecar_ref relay 2>/dev/null || true)"
  SIDECAR_DOCKER_CLI_REF="$(release_sidecar_ref dockerCli 2>/dev/null || true)"
  if release_available && { [ -z "$SIDECAR_EGRESS_REF" ] || [ -z "$SIDECAR_RELAY_REF" ] || [ -z "$SIDECAR_DOCKER_CLI_REF" ]; }; then
    die "release.json 缺 infra.* / build.repos['infra.*'] 三侧车（$(release_file_path)）"
  fi
}

role_ensure_sidecar_images() {
  role_sidecar_refs
  [ -n "$SIDECAR_EGRESS_REF" ] && ensure_image "$SIDECAR_EGRESS_REF"
  [ -n "$SIDECAR_RELAY_REF" ] && ensure_image "$SIDECAR_RELAY_REF"
  [ -n "$SIDECAR_DOCKER_CLI_REF" ] && ensure_image "$SIDECAR_DOCKER_CLI_REF"
}

role_start_docker_cli() {
  [ -n "$SIDECAR_DOCKER_CLI_REF" ] || return 0
  if running "$C_DOCKER_CLI" && [ "$(container_image_ref "$C_DOCKER_CLI")" = "$SIDECAR_DOCKER_CLI_REF" ]; then
    ok 'docker-cli 侧车已在运行（digest 一致）'
    return 0
  fi
  drop "$C_DOCKER_CLI"
  for vol in doubulea-docker-bin doubulea-docker-buildx; do
    docker volume create "$vol" >/dev/null 2>&1 || true
    # 卷默认 root:root 755 ⇒ 放权给侧车（非 root，C16 要求）；必须 `--user 0` 才改得动
    docker run --rm --user 0 --entrypoint sh -v "${vol}:/vol" "$SIDECAR_DOCKER_CLI_REF" -c 'chmod 0777 /vol' >/dev/null 2>&1 || true
  done
  docker run -d --name "$C_DOCKER_CLI" --restart unless-stopped --network none \
    -v doubulea-docker-bin:/opt/bin -v doubulea-docker-buildx:/opt/plugins \
    --entrypoint /bin/sh "$SIDECAR_DOCKER_CLI_REF" -lc '
      mkdir -p /opt/bin /opt/plugins
      cp /usr/local/bin/docker /opt/bin/docker && chmod 0755 /opt/bin/docker
      if [ -f /usr/local/libexec/docker/cli-plugins/docker-buildx ]; then
        cp /usr/local/libexec/docker/cli-plugins/docker-buildx /opt/plugins/docker-buildx && chmod 0755 /opt/plugins/docker-buildx
      fi
      exec sleep infinity' >/dev/null || die "docker-cli 侧车起不来（docker logs ${C_DOCKER_CLI}）"
  wait_up "$C_DOCKER_CLI" 60
  ok 'docker-cli 侧车已启动（按 release digest）'
}

role_wait_network() {
  local timeout="${1:-60}" i=0
  while [ "$i" -lt "$timeout" ]; do
    [ "$(docker network inspect -f '{{.Name}}' "$SANDBOX_HOST_NETWORK" 2>/dev/null)" = "$SANDBOX_HOST_NETWORK" ] && return 0
    i=$((i + 2)); sleep 2
  done
  die "等不到沙箱网 ${SANDBOX_HOST_NETWORK}（host 没建出来？docker logs ${C_SANDBOX_HOST}）"
}

role_start_relay() {
  [ -n "$SIDECAR_RELAY_REF" ] || return 0
  local publish=() relay_port="${RELAY_HOST_PORT:-}"
  if [ -n "$relay_port" ]; then
    publish=( -p "127.0.0.1:${relay_port}:${SANDBOX_CALLBACK_PORT:-13001}" )
  fi
  if running "$C_RELAY" && [ "$(container_image_ref "$C_RELAY")" = "$SIDECAR_RELAY_REF" ]; then
    ok 'sandbox-relay 已在运行（digest 一致）'
  else
    drop "$C_RELAY"
    docker run -d --name "$C_RELAY" --restart unless-stopped \
      --network bridge --add-host host.docker.internal:host-gateway \
      ${publish[@]+"${publish[@]}"} \
      -e RELAY_LISTEN_PORT="${SANDBOX_CALLBACK_PORT:-13001}" \
      -e RELAY_TARGET_HOST="${RELAY_TARGET_HOST:-host.docker.internal}" \
      -e RELAY_TARGET_PORT="${RELAY_TARGET_PORT:-${SANDBOX_HOST_PORT:-7300}}" \
      "$SIDECAR_RELAY_REF" >/dev/null || die "relay 起不来（docker logs ${C_RELAY}）"
    wait_up "$C_RELAY" 60
    ok 'sandbox-relay 已启动（按 release digest）'
  fi
  if docker network connect "$SANDBOX_HOST_NETWORK" "$C_RELAY" >/dev/null 2>&1; then
    ok "sandbox-relay 已接入 ${SANDBOX_HOST_NETWORK}"
  elif docker network inspect -f '{{range .Containers}}{{.Name}} {{end}}' "$SANDBOX_HOST_NETWORK" 2>/dev/null | grep -qw "$C_RELAY"; then
    ok "sandbox-relay 本来就在 ${SANDBOX_HOST_NETWORK}"
  else
    warn "sandbox-relay 接不上 ${SANDBOX_HOST_NETWORK}（见 docker network inspect）"
  fi
}

# 起 sidecar **容器**（镜像必须先由调用方 `role_ensure_sidecar_images` 拉好；
# egress 不在这里：host 自己按 digest 起停）
role_start_sidecar_containers() {
  role_start_docker_cli
  role_wait_network 90
  role_start_relay
}

# ── 健康 / 侧车探测 ────────────────────────────────────────────────────
role_wait_health() {
  local role="$1" container="$2" timeout="${3:-180}"
  case "$role" in
    backend|gateway|frontend|sandbox-host)
      wait_up "$container" "$timeout"
      ;;
    sandbox-builder)
      wait_tcp 127.0.0.1 "$SANDBOX_BUILDER_PORT" "$timeout"
      ok "${container} 运行中（TCP ${SANDBOX_BUILDER_PORT}）"
      ;;
  esac
}

role_http_get() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --noproxy '*' --max-time 5 "$1" 2>/dev/null
  else
    node -e "fetch('$1').then(r=>r.text()).then(t=>process.stdout.write(t)).catch(()=>process.exit(1))" 2>/dev/null
  fi
}

# host 的探测地址。⚠️ 必须对**宿主**发：`role_host_args` 用 `--network host` + `SANDBOX_HOST_BIND=0.0.0.0`，
# 所以应答方是容器内的进程；而 127.0.0.1 在开发机上常被 `pnpm dev` 起的宿主 host 占着
# （2026-11-26 实测：读到 dev 进程的 hostId，签名探测 401 host-id-mismatch ⇒ rollout 永远失败）。
# 依次尝试 127.0.0.1 / ::1 / 宿主 IP —— 谁回的是**这台容器**（hostId 匹配）就用谁。
role_host_probe_base() {
  local base
  for base in "http://127.0.0.1:${SANDBOX_HOST_PORT}" "http://[::1]:${SANDBOX_HOST_PORT}" \
    "http://${SANDBOX_HOST_ADVERTISE_HOST:-$INSTANCE_IP}:${SANDBOX_HOST_PORT}"; do
    if [ -n "$(role_http_get "${base}/host/health" || true)" ]; then
      printf '%s' "$base"
      return 0
    fi
  done
  return 1
}

# 从 `/host/health` 读**实际** hostId（部署方可能没设 SANDBOX_HOST_ID，host 退化成 hostname:p<pid>；
# 摘流键与签名探测都必须用这台 host 自己的 id，而不是配置里那个可能是空的默认值）。
role_host_actual_id() {
  local base body=''
  base="$(role_host_probe_base || true)"
  [ -n "$base" ] || return 0
  body="$(role_http_get "${base}/host/health" || true)"
  printf '%s' "$body" | sed -n 's/.*"hostId"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1
}

# host：`/host/health` ready=true 且 `GET /host/sidecars` 三项都 `status=running`
# （egress 由 host 按 digest 起停；relay / docker-cli 由部署模板起，host 用容器 `State.Running` 如实判定）
role_wait_host_ready() {
  local container="$1" timeout="${2:-600}" i=0 body='' probe_base=''
  while [ "$i" -lt "$timeout" ]; do
    probe_base="$(role_host_probe_base || true)"
    [ -n "$probe_base" ] && body="$(role_http_get "${probe_base}/host/health" || true)"
    case "$body" in
      *'"ready":true'*)
        break
        ;;
    esac
    i=$((i + 5)); sleep 5
  done
  case "$body" in
    *'"ready":true'*) ok "sandbox-host ready=true（${probe_base}/host/health）" ;;
    *)
      printf '      %s\n' "$(printf '%s' "$body" | cut -c1-300)"
      die "sandbox-host 在 ${timeout}s 内没有 ready=true（制品/侧车/runtime 未齐？docker logs ${container}）"
      ;;
  esac

  # 验收要求：GET /host/sidecars 三项 present（不是"我看 docker 在"）
  local sidecars='' attempt=0 probe_id="$SANDBOX_HOST_ID" actual_id=''
  actual_id="$(role_host_actual_id || true)"
  [ -n "$actual_id" ] && probe_id="$actual_id"
  while [ "$attempt" -lt 12 ]; do
    if sidecars="$(docker exec -i \
      -e PROBE_KIND=host \
      -e PROBE_BASE="${probe_base}" \
      -e PROBE_PATH=/host/sidecars \
      -e PROBE_ID="$probe_id" \
      -e PROBE_CHECK=sidecars \
      "$container" node --input-type=module - <"$DEPLOY_DIR/docker/signed-probe.mjs" 2>/dev/null)"; then
      ok 'GET /host/sidecars：egress / relay / docker-cli 三项 present'
      return 0
    fi
    attempt=$((attempt + 1)); sleep 5
  done
  printf '      %s\n' "$(printf '%s' "$sidecars" | cut -c1-300)"
  die 'GET /host/sidecars 三项不是都 running（egress 侧车没起 / relay / docker-cli 容器 Exited？看上一行与 docker ps -a）'
}

role_builder_idle() {
  local container="$1" rc=0
  docker exec -i \
    -e PROBE_KIND=builder \
    -e PROBE_BASE="http://127.0.0.1:${SANDBOX_BUILDER_PORT}" \
    -e PROBE_PATH=/builder/capabilities \
    -e PROBE_ID="$SANDBOX_BUILDER_ID" \
    -e PROBE_CHECK=builder-idle \
    "$container" node --input-type=module - <"$DEPLOY_DIR/docker/signed-probe.mjs" >/dev/null 2>&1 || rc=$?
  # 0 = 空闲；1 = 有构建；其它（3 = 非 2xx / 读不到）由调用方按"无法确认"处理
  case "$rc" in
    0) return 0 ;;
    1) return 1 ;;
    *) return 2 ;;
  esac
}

# ── 起 / 重启一个角色 ─────────────────────────────────────────────────
role_ensure_image_for() {
  local role="$1" image
  image="$(role_resolve_image "$role")" || die "没有 ${role} 的镜像引用：$(
    role_has_default_image "$role" \
      && echo "release.json 缺该角色，且 deploy.env 没有 tag 默认值" \
      || echo "sandbox-host / sandbox-builder 必须由 release.json 的 platform.* + build.repos.* 指定"
  )"
  # ⚠️ 调用方用 `image="$(role_ensure_image_for …)"` 捕获；ensure_image 的进度输出走 stderr，
  #    否则 " [OK] …" 会拼进镜像引用（docker run 直接报错）。
  ensure_image "$image" >&2
  printf '%s' "$image"
}

role_exists() { exists "$(role_container "$1")"; }

# 执行面 / 构建面没有签名密钥时，host 会拒一切签名 API、builder 会回 403 —— 起之前先报清楚。
role_require_signing_key() {
  local role="$1" key file
  case "$role" in
    sandbox-host) key="${SANDBOX_HOST_SIGNING_KEY:-}"; file="${SANDBOX_HOST_SIGNING_KEY_FILE:-}" ;;
    sandbox-builder) key="${SANDBOX_BUILDER_SIGNING_KEY:-}"; file="${SANDBOX_BUILDER_SIGNING_KEY_FILE:-}" ;;
    backend)
      key="${SANDBOX_HOST_SIGNING_KEY:-}"; file="${SANDBOX_HOST_SIGNING_KEY_FILE:-}"
      ;;
    *) return 0 ;;
  esac
  if [ -z "$key" ] && { [ -z "$file" ] || [ ! -f "$file" ]; }; then
    case "$role" in
      sandbox-host) die "sandbox-host 需要 SANDBOX_HOST_SIGNING_KEY 或 SANDBOX_HOST_SIGNING_KEY_FILE（与控制面同一份 HMAC）" ;;
      sandbox-builder) die "sandbox-builder 需要 SANDBOX_BUILDER_SIGNING_KEY 或 SANDBOX_BUILDER_SIGNING_KEY_FILE（与控制面同一份 HMAC）" ;;
      backend) die "backend 需要 SANDBOX_HOST_SIGNING_KEY（调 host 签名 API）" ;;
    esac
  fi
}

role_up() {
  local role="$1" image container delay="${2:-0}"
  role_valid "$role" || die "未知角色：${role}（可用：${ROLE_NAMES}）"
  role_require_signing_key "$role"
  container="$(role_container "$role")"
  [ "$delay" -gt 0 ] && sleep "$delay"

  if role_exists "$role" && running "$container" && [ "${FORCE_ROLE:-0}" != '1' ]; then
    ok "${role} 已在运行（${container}）"
    return 0
  fi

  if [ "$role" = 'sandbox-host' ]; then
    release_validate_roles
    role_migration_guard "$container" "$C_BACKEND"
  fi
  if [ "$role" = 'sandbox-builder' ] && ! release_available; then
    die "sandbox-builder 需要 release.json（platform.sandboxBuilder + build.repos.sandboxBuilder）"
  fi
  if [ "$role" = 'backend' ] && ! release_available; then
    die "backend 需要 release.json（SANDBOX_RELEASE_FILE）"
  fi

  # ★ 侧车镜像必须**先于 host 启动**就绪：host 的 bootstrap 只在启动时判/拉侧车（失败会以
  #   `ready=false` 注册），模板晚一步拉好不会让它自动恢复。
  if [ "$role" = 'sandbox-host' ]; then
    role_ensure_sidecar_images
  fi

  image="$(role_ensure_image_for "$role")" || die "无法准备 ${role} 的镜像（见上面的错误）"
  role_docker_args "$role" "$image"
  drop "$container"
  docker "${ROLE_ARGS[@]}" >/dev/null || die "${container} 起不来：docker logs ${container}"
  role_wait_health "$role" "$container" "${ROLE_TIMEOUT:-180}"

  if [ "$role" = 'sandbox-host' ]; then
    role_start_sidecar_containers
    role_wait_host_ready "$container" "${ROLE_TIMEOUT:-600}"
  fi
  ok "${role} 已启动（${container}）"
}

# 供 rollout 用：在旧容器还在时先摘流，重建失败可恢复
role_rollout() {
  local role="$1" container old_image new_image actual_host_id delay="${2:-0}" stop_timeout="${ROLE_STOP_TIMEOUT:-30}"
  role_valid "$role" || die "未知角色：${role}（可用：${ROLE_NAMES}）"
  # host 的 SIGTERM 要先 flush workspace 冷备，默认宽限给到 120s（可用 --stop-timeout 覆盖）
  [ "$role" = 'sandbox-host' ] && [ -z "${ROLE_STOP_TIMEOUT:-}" ] && stop_timeout=120
  role_require_signing_key "$role"
  container="$(role_container "$role")"

  # rollout 只替换**已经存在**的角色（§10.1：它不负责把旧 backend 换成 host）
  if ! exists "$container"; then
    die "角色 ${role} 不存在（${container}）：rollout 只替换已存在的角色。
      首次上线请先用 `deploy/scripts/up.sh --role ${role}`；v1 节点请先按 §10.2 迁移。"
  fi
  if [ "$role" = 'sandbox-host' ]; then
    role_assert_migrated_for_host "$container"
  fi
  if [ "$role" = 'sandbox-builder' ] && [ "${ROLLOUT_FORCE:-0}" != '1' ]; then
    role_builder_idle "$container"
    case "$?" in
      0) ok 'builder 空闲（running=0 queued=0）' ;;
      2) warn '读不到 builder capabilities（密钥/端点？）—— 继续，但无法确认没有在跑的构建' ;;
      *) die 'builder 仍有在跑的构建（running/queued > 0）：等它们结束，或加 --force 强制滚动' ;;
    esac
  fi

  release_validate_roles
  # 同 role_up：侧车镜像先于 host 重启就绪（bootstrap 不会在启动后补判）
  [ "$role" = 'sandbox-host' ] && role_ensure_sidecar_images
  new_image="$(role_resolve_image "$role")" || die "release.json 缺 ${role} 的 platform.* + build.repos.*"
  old_image="$(container_image_ref "$container")"
  [ -n "$old_image" ] || old_image="$container"

  info "${role}：${old_image} → ${new_image}"

  # 1) pull（按 digest）。**先 pull 再摘流**：拉取失败时这台角色还没被摘流，不会留下"没人调度"的状态。
  ensure_image "$new_image"

  # 2) 摘流（新会话不再派到这台）。host 用 `/host/health` 的**实际** hostId（配置可能为空）。
  if [ "$role" = 'sandbox-host' ]; then
    actual_host_id="$(role_host_actual_id || true)"
    [ -n "$actual_host_id" ] && SANDBOX_HOST_ID="$actual_host_id"
  fi
  role_drain "$role"

  # 3) 重建（停旧 → 新配置起）
  info "重建 ${container}"
  docker stop --timeout "$stop_timeout" "$container" >/dev/null 2>&1 || true
  drop "$container"
  role_docker_args "$role" "$new_image"
  if ! docker "${ROLE_ARGS[@]}" >/dev/null; then
    warn "${role} 新容器起不来：回滚到旧镜像"
    role_docker_args "$role" "$old_image"
    docker "${ROLE_ARGS[@]}" >/dev/null || warn "${role} 回滚也失败了 —— 手工介入：docker logs / docker ps -a"
    die "${role} rollout 失败（已尝试回滚到 ${old_image}）"
  fi

  # 4) 健康
  # 子 shell：`wait_up` / `role_wait_host_ready` 里的 die 只退子 shell，父进程还能回滚
  local healthy=1
  ( role_wait_health "$role" "$container" "${ROLE_TIMEOUT:-180}" ) && healthy=0
  if [ "$healthy" -eq 0 ] && [ "$role" = 'sandbox-host' ]; then
    ( role_start_sidecar_containers && role_wait_host_ready "$container" "${ROLE_TIMEOUT:-600}" ) || healthy=1
  fi
  if [ "$healthy" -ne 0 ]; then
    warn "${role} 健康检查失败：回滚到旧镜像"
    docker stop --timeout "$stop_timeout" "$container" >/dev/null 2>&1 || true
    drop "$container"
    role_docker_args "$role" "$old_image"
    docker "${ROLE_ARGS[@]}" >/dev/null || warn "${role} 回滚也失败了 —— 手工介入"
    role_undrain "$role"
    die "${role} rollout 健康失败（已回滚）"
  fi

  # 5) 恢复
  role_undrain "$role"
  ok "${role} rollout 完成（${new_image}）"
}
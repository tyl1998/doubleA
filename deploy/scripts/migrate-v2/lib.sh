#!/usr/bin/env bash
# =====================================================================
# lib.sh —— `migrate-v2/**` 的公共函数（被 migrate.sh / cleanup-v1.sh source）
#
# 依赖 `../_lib.sh` 的 env / docker / release.json 原语与 `../roles.sh` 的角色模板。
# 这里只做**迁移专用**的事：状态目录、在**新后端镜像里**跑零依赖 node 脚本、
# Redis 小工具、卷拷贝与校验、旧实例映射模板。
#
# ⚠️ 状态目录固定 `deploy/.generated/migrate-v2/`（已 gitignore）：
#   state.env          已完成步骤 / 旧 backend 容器名 / hostId
#   instance-map.json  旧 instanceId → 新 hostId（**必须由人确认**）
#   image-digests.json 旧 image tag → top digest（跨节点由人合并且定版）
#   runtimes.json     动态 runtime 桶导入清单（见 metadata.mjs 的字段说明）
#   volumes.tsv        旧具名卷 → bind 目录的拷贝记录（第 1 步；第 9 步才删卷）
#   backup/            PG dump / S3 清单 / workspace / skills 备份
#   metadata-report.json / verify-report.json
# =====================================================================

# shellcheck shell=bash

MIG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIG_STATE_DIR="${MIG_STATE_DIR:-$GEN_DIR/migrate-v2}"
MIG_STATE_FILE="$MIG_STATE_DIR/state.env"
MIG_BACKUP_DIR="$MIG_STATE_DIR/backup"
MIG_CONTAINER_STATE='/opt/migrate-state'

mig_init_state() {
  mkdir -p "$MIG_STATE_DIR" "$MIG_BACKUP_DIR"
  chmod 700 "$MIG_STATE_DIR" "$MIG_BACKUP_DIR" 2>/dev/null || true
  [ -f "$MIG_STATE_FILE" ] || : >"$MIG_STATE_FILE"
}

mig_load_state() {
  mig_init_state
  # shellcheck disable=SC1090
  . "$MIG_STATE_FILE"
}

# 只改一行，不追加重复项（state.env 会被 source 回来）
mig_set_state() {
  local key="$1" value="$2" tmp
  mig_init_state
  tmp="${MIG_STATE_FILE}.tmp"
  {
    grep -v "^${key}=" "$MIG_STATE_FILE" 2>/dev/null || true
    printf '%s=%q\n' "$key" "$value"
  } >"$tmp"
  mv "$tmp" "$MIG_STATE_FILE"
  export "$key=$value"
}

mig_require_step() {
  local key="$1" hint="$2"
  eval "local value=\"\${${key}:-}\""
  [ "$value" = '1' ] || die "前置步骤未完成（${key}）：${hint}"
}

mig_require_yes() {
  local what="$1"
  [ "${MIG_YES:-0}" = '1' ] || die "${what}：确认后加 --yes 重跑（先用 --dry-run 看一眼）"
}

mig_require_force() {
  local what="$1"
  [ "${MIG_FORCE:-0}" = '1' ] || die "${what}：有在飞回合时拒绝继续；显式 cancel 后再跑，或加 --force（不推荐）"
}

# ── 新后端镜像（migration runner 的宿主）─────────────────────────────────
# 只读 deploy 的迁移脚本挂到镜像内同一路径 ⇒ `import 'pg'` / `import 'ioredis'` 能解析到
# `/app/node_modules`（ESM 按脚本 URL 向上找 node_modules，挂到别处会找不到）。
mig_backend_image() {
  if [ -n "${MIG_BACKEND_IMAGE:-}" ]; then
    printf '%s' "$MIG_BACKEND_IMAGE"
    return 0
  fi
  local image
  image="$(role_ensure_image_for backend)" || return 1
  MIG_BACKEND_IMAGE="$image"
  export MIG_BACKEND_IMAGE
  printf '%s' "$image"
}

mig_run_backend_shell() {
  local script="$1" image
  image="$(mig_backend_image)" || die '拿不到新 backend 镜像（release.json 的 platform.backend + build.repos.backend）'
  docker run --rm --network host \
    -e DATABASE_URL="$DATABASE_URL" -e REDIS_URL="$REDIS_URL" \
    -e S3_ENDPOINT="$S3_ENDPOINT" -e S3_KEY="$S3_KEY" -e S3_SECRET="$S3_SECRET" -e S3_BUCKET="$POSTGRES_DB" \
    -e TZ="${TZ:-Asia/Shanghai}" \
    --entrypoint sh "$image" -lc "$script"
}

# 在镜像里跑 `deploy/scripts/migrate-v2/<script>`；状态目录可读写（报告落回宿主）。
mig_run_node_script() {
  local script="$1" image
  shift || true
  image="$(mig_backend_image)" || die '拿不到新 backend 镜像（release.json）'
  docker run --rm --network host --user 0 \
    -v "$MIG_DIR:/app/deploy/scripts/migrate-v2:ro" \
    -v "$MIG_STATE_DIR:$MIG_CONTAINER_STATE" \
    -e DATABASE_URL="$DATABASE_URL" -e REDIS_URL="$REDIS_URL" \
    -e S3_ENDPOINT="$S3_ENDPOINT" -e S3_KEY="$S3_KEY" -e S3_SECRET="$S3_SECRET" -e S3_BUCKET="$POSTGRES_DB" \
    -e SANDBOX_OWNER_KEY_PREFIX="${SANDBOX_OWNER_KEY_PREFIX:-sandbox:owner}" \
    -e WORKSPACE_OWNER_KEY_PREFIX="${WORKSPACE_OWNER_KEY_PREFIX:-workspace:owner}" \
    -e SANDBOX_OWNER_TTL_SEC="${SANDBOX_OWNER_TTL_SEC:-7200}" \
    -e WORKSPACE_RETENTION_DAYS="${WORKSPACE_RETENTION_DAYS:-7}" \
    -e SANDBOX_RUNTIME_REPO="${SANDBOX_RUNTIME_REPO:-doubulea/sandbox-runtime}" \
    -e TZ="${TZ:-Asia/Shanghai}" \
    --entrypoint node "$image" "/app/deploy/scripts/migrate-v2/$script" "$@"
}

# Redis 单命令（脚本在镜像里，用 ioredis；宿主不需要 node / redis-cli）
mig_redis() {
  local command="$1"; shift || true
  mig_run_node_script redis-tool.mjs "$command" "$@"
}

mig_redis_count() {
  local pattern="$1"
  mig_redis count "$pattern" | tr -d '[:space:]'
}

mig_wait_redis_key() {
  local key="$1" timeout="${2:-60}" i=0
  while [ "$i" -lt "$timeout" ]; do
    if [ "$(mig_redis exists "$key" | tr -d '[:space:]')" = '1' ]; then
      return 0
    fi
    i=$((i + 2)); sleep 2
  done
  return 1
}

# ── 旧 backend（v1）────────────────────────────────────────────────────
mig_old_instance_id() {
  local id=''
  if exists "$C_BACKEND"; then
    id="$(role_container_env "$C_BACKEND" SANDBOX_INSTANCE_ID)"
  elif exists "${C_BACKEND}-v1"; then
    id="$(role_container_env "${C_BACKEND}-v1" SANDBOX_INSTANCE_ID)"
  fi
  [ -n "$id" ] || id="${INSTANCE_ID:-local}"
  printf '%s' "$id"
}

mig_old_backend_is_v1() {
  local container="$1" execution
  execution="$(role_container_env "$container" SANDBOX_EXECUTION)"
  # P1-25e-3：档位已删除；判据只剩"是否已切到 SANDBOX_EXECUTION=host"。
  # v1 容器没有这个变量（或仍是 legacy）⇒ 旧执行面。
  [ "$execution" != 'host' ]
}

# ── 卷（v1 遗留具名卷 → 宿主 bind 目录）──────────────────────────────────
mig_volume_conversation() {
  local volume="$1" cid=''
  cid="$(docker volume inspect -f '{{ index .Labels "doubulea.conversation" }}' "$volume" 2>/dev/null || true)"
  if [ -z "$cid" ]; then
    case "$volume" in
      doubulea-sandbox-work-*) cid="${volume#doubulea-sandbox-work-}" ;;
      doubulea-work-*)         cid="${volume#doubulea-work-}" ;;
      *) return 1 ;;
    esac
  fi
  case "$cid" in
    [0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*) ;;
    *) return 1 ;;
  esac
  printf '%s' "$cid"
}

mig_list_old_volumes() {
  docker volume ls -q 2>/dev/null | grep -E '^doubulea-(sandbox-)?work-' || true
}

mig_copy_volume() {
  local volume="$1" target="$2" image
  image="$(mig_backend_image)" || return 1
  mkdir -p "$target"
  # `/from` 是卷根（= `_data`）；`cp -a` 合并进已有目录（不覆盖为空的旧工作区）
  docker run --rm --user 0 --network none \
    -v "$volume:/from:ro" -v "$target:/to" \
    --entrypoint sh "$image" -lc 'set -e; cp -a /from/. /to/; chown -R 10001:10001 /to' >/dev/null || return 1
  docker run --rm --user 0 --network none \
    -v "$volume:/from:ro" -v "$target:/to:ro" \
    -v "$MIG_DIR:/app/deploy/scripts/migrate-v2:ro" \
    --entrypoint node "$image" /app/deploy/scripts/migrate-v2/verify-copy.mjs /from /to
}

# 把卷列表写成 TSV（name / conversationId / target / verified），cleanup 与 verify 都读它
mig_write_volumes_tsv() {
  local out="$1"; shift
  local tmp="${out}.tmp" volume cid target
  : >"$tmp"
  for volume in "$@"; do
    cid="$(mig_volume_conversation "$volume" || true)"
    [ -n "$cid" ] || continue
    target="$WORKSPACE_ROOT/$cid"
    printf '%s\t%s\t%s\t%s\n' "$volume" "$cid" "$target" '1' >>"$tmp"
  done
  mv "$tmp" "$out"
}

# 校验已迁移卷的字节仍在（第 8/9 步复用；不修改任何东西）
mig_verify_volume_targets() {
  local tsv="$1" image volume cid target ok=1
  [ -f "$tsv" ] || { warn "没有卷拷贝记录（${tsv}）"; return 0; }
  image="$(mig_backend_image)" || return 1
  while IFS=$'\t' read -r volume cid target _; do
    [ -n "$volume" ] || continue
    if ! docker run --rm --user 0 --network none \
      -v "$volume:/from:ro" -v "$target:/to:ro" \
      -v "$MIG_DIR:/app/deploy/scripts/migrate-v2:ro" \
      --entrypoint node "$image" /app/deploy/scripts/migrate-v2/verify-copy.mjs /from /to >/dev/null; then
      warn "卷 ${volume} → ${target} 校验失败"
      ok=0
    fi
  done <"$tsv"
  [ "$ok" -eq 1 ]
}

# ── 旧镜像 digest ───────────────────────────────────────────────────────
# 从本机镜像的 RepoDigests 里挑**同仓库**的 top digest（多仓库镜像只取自己的）。
mig_digest_for_image() {
  local image="$1" repo digests line digest=''
  # digest 引用没有 tag：`repo@sha256:…` ⇒ 直接返回
  case "$image" in
    *@sha256:*) printf '%s' "${image#*@}"; return 0 ;;
  esac
  repo="${image%:*}"
  digests="$(docker image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$image" 2>/dev/null || true)"
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    case "$line" in
      "$repo"@sha256:*) digest="${line#*@}"; break ;;
    esac
  done <<<"$digests"
  [ -n "$digest" ] || return 1
  printf '%s' "$digest"
}

mig_json_escape() {
  # 只用于 migration 状态文件里的短字符串（镜像 ref / id / digest），不含控制字符
  local value="$1"
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  printf '%s' "$value"
}
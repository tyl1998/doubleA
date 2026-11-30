#!/usr/bin/env bash
# =====================================================================
# rollout.sh —— **按角色滚动替换**（Linux / macOS；P1-25e-1）
#
#   bash scripts/rollout.sh --role backend       --manifest release.json
#   bash scripts/rollout.sh --role gateway       --manifest release.json
#   bash scripts/rollout.sh --role frontend      --manifest release.json
#   bash scripts/rollout.sh --role sandbox-host  --manifest release.json
#   bash scripts/rollout.sh --role sandbox-builder --manifest release.json
#
#   # 多角色 / 全部（按默认发布顺序：host/builder → 控制面 → 网关 → 前端）
#   bash scripts/rollout.sh --role sandbox-host --role backend --role gateway --role frontend
#   bash scripts/rollout.sh --all --manifest release.json
#
# 流程（每个角色）：摘流 → pull(按 digest) → 停旧 → 按同一套模板重建 → 健康 → 恢复。
# 失败 ⇒ 自动用**旧镜像**按同一套模板重建（回滚），并保持摘流标记（人工介入时可见）。
#
# 两条硬规则（设计稿 §10.1）：
#   ① rollout **只替换已存在的角色**，不负责把 v1 backend 换成 sandbox-host；
#   ② 对还在跑 v1 的节点（旧 backend = taskAgent，持有 docker.sock / WORKSPACE_ROOT）跑
#      `--role sandbox-host` **直接拒绝**：那会形成双写。先按 §10.2 第 3~4 步完成迁移。
#
# 选项：
#   --manifest <release.json>   发布清单（缺省 SANDBOX_RELEASE_FILE 或 deploy/release.json）
#   --env <deploy.env>          配置（也可用 DEPLOY_ENV_FILE）
#   --timeout <秒>              单角色健康等待（默认 180；sandbox-host 默认 600）
#   --stop-timeout <秒>         docker stop 宽限（默认 30；sandbox-host 建议 ≥ 120，先 flush）
#   --all                       五角色全部，按默认发布顺序
#   --force                     builder 有在跑构建也强制滚动
#   --skip-check                跳过 release:check（**只允许本地排障**）
#   --dry-run                   只打印将要做的事，不 pull / 不重建 / 不写 Redis
#   -h | --help
#
# ⚠️ Windows：**不支持 rollout.sh**（Docker Desktop 上 sandbox-host / builder 需要宿主 socket
#    与 host 网络）。Windows 用 `scripts/up.ps1 -Force` 换镜像，见 docs/Windows.md。
# =====================================================================

set -uo pipefail
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/_lib.sh"
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/roles.sh"

ROLE_TARGETS=()
MANIFEST_ARG=''
TIMEOUT_ARG=''
STOP_TIMEOUT_ARG=''
ROLLOUT_FORCE=0
SKIP_CHECK=0
DRY_RUN=0
ALL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --role) shift; ROLE_TARGETS+=("${1:-}") ;;
    --manifest) shift; MANIFEST_ARG="${1:-}" ;;
    --env) shift; export DEPLOY_ENV_FILE="${1:-}" ;;
    --timeout) shift; TIMEOUT_ARG="${1:-}" ;;
    --stop-timeout) shift; STOP_TIMEOUT_ARG="${1:-}" ;;
    --all) ALL=1 ;;
    --force) ROLLOUT_FORCE=1 ;;
    --skip-check) SKIP_CHECK=1 ;;
    --dry-run) DRY_RUN=1 ;;
    -h|--help) sed -n '2,38p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) die "未知参数：$1（见 --help）" ;;
  esac
  shift
done

_pre_roles="${ROLE_TARGETS[*]:-}"
case ",${_pre_roles// /,}," in
  *",sandbox-host,"*|*",sandbox-builder,"*|*",,"*) export NEEDS_DOCKER_SOCKET=1 ;;
esac
case ",${_pre_roles// /,}," in
  ',,'|*",backend,"*) ;;
  *) export ROLE_ONLY=1 ;;
esac
prepare
require_cmd docker '安装 Docker（macOS 可用 OrbStack / Docker Desktop）'
docker info >/dev/null 2>&1 || die 'Docker daemon 不通'

# --manifest 必须**在 prepare 之后**生效：load_env 会把 env 文件里的空 SANDBOX_RELEASE_FILE 灌进来。
if [ -n "$MANIFEST_ARG" ]; then
  [ -f "$MANIFEST_ARG" ] || die "找不到 manifest：$MANIFEST_ARG"
  export SANDBOX_RELEASE_FILE="$MANIFEST_ARG"
fi
[ -n "$TIMEOUT_ARG" ] && export ROLE_TIMEOUT="$TIMEOUT_ARG"
[ -n "$STOP_TIMEOUT_ARG" ] && export ROLE_STOP_TIMEOUT="$STOP_TIMEOUT_ARG"
[ "$ROLLOUT_FORCE" -eq 1 ] && export ROLLOUT_FORCE=1

if [ "$ALL" -eq 1 ]; then
  # 默认发布顺序（§10.1）：host/builder → 控制面 → 网关 → 前端
  ROLE_TARGETS=(sandbox-host sandbox-builder backend gateway frontend)
fi
if [ "${#ROLE_TARGETS[@]}" -eq 0 ]; then
  die '必须给 --role <role>（可重复）或 --all'
fi
for role in "${ROLE_TARGETS[@]}"; do
  role="${role//[[:space:]]/}"
  role_valid "$role" || die "未知角色：${role}（可用：${ROLE_NAMES}）"
done

step '前置检查'
release_validate_roles
if [ "$SKIP_CHECK" -eq 0 ]; then
  release_verify_signature
else
  warn '--skip-check：跳过 release:check 验签（只允许本地排障）'
fi
for role in "${ROLE_TARGETS[@]}"; do
  role="${role//[[:space:]]/}"
  container="$(role_container "$role")"
  exists "$container" || die "角色 ${role} 不存在（${container}）：rollout 只替换已存在的角色。
    首次上线用 `deploy/scripts/up.sh --role ${role}`；v1 节点先按 §10.2 迁移。"
  [ "$role" = 'sandbox-host' ] && role_assert_migrated_for_host "$container"
done

if [ "$DRY_RUN" -eq 1 ]; then
  step 'dry-run'
  for role in "${ROLE_TARGETS[@]}"; do
    role="${role//[[:space:]]/}"
    printf '  %-16s %s → %s\n' "$role" "$(container_image_ref "$(role_container "$role")")" "$(role_resolve_image "$role")"
  done
  printf '\n  未执行 pull / 重建 / 摘流。\n\n'
  exit 0
fi

step "rollout：${ROLE_TARGETS[*]}"
for role in "${ROLE_TARGETS[@]}"; do
  role="${role//[[:space:]]/}"
  role_rollout "$role"
done
ok '全部角色 rollout 完成'
printf '\n  校验：bash scripts/status.sh\n  回滚：用上一份 release.json 再跑一遍 rollout（同一命令，换 --manifest）\n\n'
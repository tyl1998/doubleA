#!/usr/bin/env bash
# =====================================================================
# cleanup-v1.sh —— 迁移第 9 步 · **不可逆点**（P1-25e-2；设计稿 §10.2 第 9 步）
#
#   bash scripts/migrate-v2/cleanup-v1.sh --confirm DELETE-V1-DATA --manual-ok
#   bash scripts/migrate-v2/cleanup-v1.sh --confirm DELETE-V1-DATA --manual-ok --dry-run
#
# 只会删除**迁移已经记录并校验过**的东西：
#   ① 保留的旧 backend 容器（`<backend>-v1`）与旧镜像（images.tsv / runtime-images.tsv）；
#   ② 第 1 步记录在 volumes.tsv 里的旧具名卷（删容器之后；删除前**再校验一次**源卷内容仍在 bind 目录）；
#   ③ 显式列在 cleanup-files.txt（或 --files <清单>）里的旧 compose / MODE 文件。
#
# 守卫（缺一不可）：
#   · `migrate.sh verify` 通过（MIG_VERIFIED=1）；
#   · 第 2 步备份仍在（MIG_BACKUP_PATH）；
#   · 操作员显式 `--confirm DELETE-V1-DATA`；
#   · 操作员显式 `--manual-ok`（确认 ChatBot/TaskAgent/workspace/skill/artifact/egress/builder
#     与回滚演练已经人工验收）。
#
# 执行后回滚窗口关闭（设计稿 §10.3）。
#
# 选项：
#   --confirm DELETE-V1-DATA   必填（防手滑；值必须逐字匹配）
#   --manual-ok                必填（人工验收确认）
#   --files <清单>             旧文件清单（缺省读 .generated/migrate-v2/cleanup-files.txt）
#   --keep-images              不删旧镜像（只删卷 / 旧容器 / 文件）
#   --dry-run                  只打印将删除什么
#   --env / --manifest         同 migrate.sh
# =====================================================================

set -uo pipefail
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/../_lib.sh"
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/../roles.sh"
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

CONFIRM=''
MANUAL_OK=0
MIG_DRY=0
KEEP_IMAGES=0
FILES_LIST=''
MANIFEST_ARG=''

while [ $# -gt 0 ]; do
  case "$1" in
    --confirm) shift; CONFIRM="${1:-}" ;;
    --manual-ok) MANUAL_OK=1 ;;
    --dry-run) MIG_DRY=1 ;;
    --keep-images) KEEP_IMAGES=1 ;;
    --files) shift; FILES_LIST="${1:-}" ;;
    --manifest) shift; MANIFEST_ARG="${1:-}" ;;
    --env) shift; export DEPLOY_ENV_FILE="${1:-}" ;;
    -h|--help) sed -n '2,35p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) die "未知参数：$1（见 --help）" ;;
  esac
  shift
done
export MIG_DRY

export NEEDS_DOCKER_SOCKET=1
prepare
require_cmd docker '安装 Docker'
docker info >/dev/null 2>&1 || die 'Docker daemon 不通'
if [ -n "$MANIFEST_ARG" ]; then
  [ -f "$MANIFEST_ARG" ] || die "找不到 manifest：$MANIFEST_ARG"
  export SANDBOX_RELEASE_FILE="$MANIFEST_ARG"
fi
mig_load_state

[ "${MIG_CLEANUP_DONE:-0}" = '1' ] && die '第 9 步已经执行过（MIG_CLEANUP_DONE=1）：不要重跑'
[ "$CONFIRM" = 'DELETE-V1-DATA' ] || die '第 9 步不可逆：必须显式 --confirm DELETE-V1-DATA'
[ "$MANUAL_OK" -eq 1 ] || die '第 9 步不可逆：必须显式 --manual-ok（人工验收 + 回滚演练已通过）'
mig_require_step MIG_VERIFIED '先跑 migrate.sh verify（自动校验 + 手动验收）'
[ "${MIG_BACKUP_DONE:-0}" = '1' ] || die '缺第 2 步备份记录'
[ -n "${MIG_BACKUP_PATH:-}" ] && [ -d "${MIG_BACKUP_PATH}" ] || die "备份目录不存在：${MIG_BACKUP_PATH:-（未记录）}"

step '第 9 步（不可逆）：删除 v1 遗留数据 / 旧容器 / 旧镜像'
warn '执行后回滚窗口关闭（设计稿 §10.3）。第 1 步的备份仍保留，可人工恢复。'

# ── ① 旧 backend 容器 / 旧镜像 ────────────────────────────────────────
step '旧 backend 容器与旧镜像'
if [ -n "${MIG_OLD_BACKEND_CONTAINER:-}" ] && exists "$MIG_OLD_BACKEND_CONTAINER"; then
  if [ "$MIG_DRY" -eq 1 ]; then
    info "【dry-run】docker rm ${MIG_OLD_BACKEND_CONTAINER}"
  else
    if running "$MIG_OLD_BACKEND_CONTAINER"; then die "${MIG_OLD_BACKEND_CONTAINER} 还在运行：先 stop，再重跑本步"; fi
    docker rm "$MIG_OLD_BACKEND_CONTAINER" >/dev/null || die "删旧 backend 容器失败：${MIG_OLD_BACKEND_CONTAINER}"
    ok "已删除旧 backend 容器 ${MIG_OLD_BACKEND_CONTAINER}"
  fi
else
  info '没有保留的旧 backend 容器（跳过）'
fi

# ── ② 旧具名卷（删容器之后：停着的旧容器也会占住卷）────────────────────
step '旧具名卷（删除前再校验一次）'
if [ -f "$MIG_STATE_DIR/volumes.tsv" ] && [ -s "$MIG_STATE_DIR/volumes.tsv" ]; then
  if ! mig_verify_volume_targets "$MIG_STATE_DIR/volumes.tsv"; then
    die '有卷的 bind 目录校验失败：**一个都不删**。先修数据 / 重跑 preflight'
  fi
  ok '所有卷的源内容都已在 bind 目录中'
  while IFS=$'\t' read -r volume cid target _; do
    [ -n "$volume" ] || continue
    if [ "$MIG_DRY" -eq 1 ]; then
      info "【dry-run】docker volume rm ${volume}（目标 ${target}）"
    else
      docker volume rm "$volume" >/dev/null 2>&1 || die "删卷失败：${volume}（先确认没有容器还在挂它）"
      ok "已删除卷 ${volume}"
    fi
  done <"$MIG_STATE_DIR/volumes.tsv"
else
  info '没有旧具名卷记录（跳过）'
fi

if [ "$KEEP_IMAGES" -eq 1 ]; then
  info '--keep-images：跳过旧镜像删除'
else
  OLD_IMAGES=()
  OLD_IMAGES_COUNT=0
  for file in "$MIG_STATE_DIR/images.tsv" "$MIG_STATE_DIR/runtime-images.tsv"; do
    [ -f "$file" ] || continue
    while IFS=$'\t' read -r image _ _; do
      [ -n "$image" ] || continue
      OLD_IMAGES+=("$image")
      OLD_IMAGES_COUNT=$((OLD_IMAGES_COUNT + 1))
    done < <(tail -n +2 "$file")
  done
  # 去重
  if [ "$OLD_IMAGES_COUNT" -gt 0 ]; then
    while IFS= read -r image; do
      # 防止 images.tsv 被迁移完成后重跑 preflight 刷新成“当前镜像”：仍被任何容器引用的跳过
      if [ -n "$(docker ps -aq --filter "ancestor=${image}" 2>/dev/null)" ]; then
        warn "镜像仍被容器引用，跳过：${image}"
        continue
      fi
      if [ "$MIG_DRY" -eq 1 ]; then
        info "【dry-run】docker image rm ${image}"
      elif docker image rm "$image" >/dev/null 2>&1; then
        ok "已删除旧镜像 ${image}"
      else
        warn "删镜像失败（可能仍被容器引用 / 多 tag 共享）：${image}"
      fi
    done < <(printf '%s\n' "${OLD_IMAGES[@]}" | sort -u)
  else
    info '没有旧镜像记录（跳过）'
  fi
fi

# ── ③ 旧镜像 / 旧 compose / MODE 文件 ──────────────────────────────────────────
step '旧 compose / MODE 文件'
files_list="${FILES_LIST:-$MIG_STATE_DIR/cleanup-files.txt}"
if [ -f "$files_list" ]; then
  while IFS= read -r file; do
    case "$file" in ''|\#*) continue ;; esac
    if [ ! -e "$file" ]; then
      info "已不存在：$file"
      continue
    fi
    if [ "$MIG_DRY" -eq 1 ]; then
      info "【dry-run】rm -f ${file}"
    else
      rm -f -- "$file" || die "删除文件失败：$file"
      ok "已删除 ${file}"
    fi
  done <"$files_list"
else
  info "没有文件清单（${files_list}）：旧 compose / MODE 文件请手工确认后删除，或写入该清单重跑"
fi

mig_set_state MIG_CLEANUP_DONE 1
mig_set_state MIG_ROLLBACK_WINDOW_CLOSED 1
printf '\n'
ok '第 9 步完成：回滚窗口已关闭（旧 manifest / DB 备份仍在，人工恢复始终可行）'
printf '  状态：bash scripts/migrate-v2/migrate.sh status\n\n'
#!/usr/bin/env bash
# =====================================================================
# migrate.sh —— v1 → v2 一次性迁移（P1-25e-2；设计稿 §10.2 第 1~8 步）
#
# 第 1~8 步是**可回滚窗口**（第 9 步不可逆点单独在 cleanup-v1.sh）。
#
#   bash scripts/migrate-v2/migrate.sh preflight [--dry-run]
#   bash scripts/migrate-v2/migrate.sh backup
#   bash scripts/migrate-v2/migrate.sh drain [--wait 300] [--force]
#   bash scripts/migrate-v2/migrate.sh stop-v1 --yes
#   bash scripts/migrate-v2/migrate.sh start-host
#   bash scripts/migrate-v2/migrate.sh start-control-plane
#   bash scripts/migrate-v2/migrate.sh metadata --apply --yes
#   bash scripts/migrate-v2/migrate.sh cutover --yes
#   bash scripts/migrate-v2/migrate.sh verify
#   bash scripts/migrate-v2/migrate.sh rollback-owners --apply --yes   # 回滚窗口内，配合恢复 PG 备份
#   bash scripts/migrate-v2/migrate.sh status
#
# 每个子命令都幂等、可重跑；状态落在 deploy/.generated/migrate-v2/（已 gitignore）。
# 详细步骤 / 回滚 / 多节点顺序见 deploy/docs/迁移-v1到v2.md。
#
# 选项：
#   --manifest <release.json>       发布清单（缺省 SANDBOX_RELEASE_FILE 或 deploy/release.json）
#   --env <deploy.env>              配置（也可用 DEPLOY_ENV_FILE）
#   --dry-run                       只打印将要做的事（不写库 / 不拷贝 / 不删容器）
#   --yes                           允许破坏性 / 写库步骤（stop-v1 / metadata --apply / cutover）
#   --force                         有在飞回合 / 容器时也继续（**不推荐**）
#   --wait <秒>                     drain 等待在飞回合收尾的秒数（默认 0）
#   --delete-unknown-owner-keys     显式删除指向“映射表里没有的旧 id”的 owner 键（默认拒绝）
#   --keep-gateway                  drain 时**不**停 gateway（默认停：设计稿 §10.2 第 2 步「停止旧 gateway 新会话」）
#   -h | --help
#
# ⚠️ 顺序不可颠倒：`stop-v1` 之后 host 才能启动（否则 host 与旧 backend 双写 docker.sock /
#    WORKSPACE_ROOT）；`metadata --apply` 必须在 host + 控制面都起来之后（先确认新实例在线）。
# ⚠️ 多节点：第 1/3/4 步是**本机动作**，每台 v1 节点各跑一遍；第 2/5/6/7/8 步在控制面节点
#    跑一次（映射 / digest 用各节点 `*.local.json` 人工合并）。
# =====================================================================

set -uo pipefail
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/../_lib.sh"
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/../roles.sh"
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

STEP=''
MANIFEST_ARG=''
MIG_YES=0
MIG_DRY=0
MIG_FORCE=0
MIG_WAIT=0
MIG_APPLY=0
MIG_DELETE_UNKNOWN=0
MIG_KEEP_GATEWAY=0

while [ $# -gt 0 ]; do
  case "$1" in
    preflight|backup|drain|stop-v1|start-host|start-control-plane|metadata|cutover|verify|rollback-owners|status)
      STEP="$1" ;;
    --manifest) shift; MANIFEST_ARG="${1:-}" ;;
    --env) shift; export DEPLOY_ENV_FILE="${1:-}" ;;
    --dry-run) MIG_DRY=1 ;;
    --yes) MIG_YES=1 ;;
    --force) MIG_FORCE=1 ;;
    --apply) MIG_APPLY=1 ;;
    --delete-unknown-owner-keys) MIG_DELETE_UNKNOWN=1 ;;
    --keep-gateway) MIG_KEEP_GATEWAY=1 ;;
    --wait) shift; MIG_WAIT="${1:-0}" ;;
    -h|--help) sed -n '2,36p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) die "未知参数：$1（见 --help）" ;;
  esac
  shift
done

if [ -z "$STEP" ]; then
  sed -n '2,36p' "${BASH_SOURCE[0]}"
  exit 0
fi
export MIG_YES MIG_DRY MIG_FORCE MIG_APPLY MIG_DELETE_UNKNOWN MIG_KEEP_GATEWAY MIG_WAIT

# 迁移永远需要 docker.sock 的 gid（host / 旧 backend 都在本机）
export NEEDS_DOCKER_SOCKET=1
prepare
require_cmd docker '安装 Docker（macOS 可用 OrbStack / Docker Desktop）'
docker info >/dev/null 2>&1 || die 'Docker daemon 不通'
if [ -n "$MANIFEST_ARG" ]; then
  [ -f "$MANIFEST_ARG" ] || die "找不到 manifest：$MANIFEST_ARG"
  export SANDBOX_RELEASE_FILE="$MANIFEST_ARG"
fi

mig_load_state

require_release() {
  release_available || die "缺 release.json：$(release_file_path)（v2 的 host / backend 必须按 digest 引用）"
  release_validate_roles
}

show_active_turns() {
  local active containers
  active="$(mig_redis_count 'chat.active:*' 2>/dev/null || printf '?')"
  containers="$(docker ps -q --filter label=doubulea.role=sandbox 2>/dev/null | wc -l | tr -d '[:space:]')"
  printf '  chat.active 会话 %s 个；运行中的沙箱容器 %s 个\n' "$active" "$containers"
  printf '%s' "$active"
}

wait_no_active_turns() {
  local active="$1" waited=0
  [ "$active" = '0' ] && return 0
  if [ "$active" = '?' ]; then
    MIG_FORCE_ACTIVE='无法读取' mig_require_force "读不到 chat.active 会话数（Redis 不可达？）"
    return 0
  fi
  if [ "$MIG_WAIT" -gt 0 ]; then
    info "等待 ${MIG_WAIT}s 让在飞回合收尾（UI 里显式 cancel 的回合会落失败状态，不是杀容器）"
  fi
  while [ "$waited" -lt "$MIG_WAIT" ]; do
    sleep 5
    waited=$((waited + 5))
    active="$(mig_redis_count 'chat.active:*' 2>/dev/null || printf '?')"
    [ "$active" = '0' ] && { ok '在飞回合已收尾'; return 0; }
  done
  active="$(mig_redis_count 'chat.active:*' 2>/dev/null || printf '?')"
  if [ "$active" = '0' ]; then return 0; fi
  mig_require_force "仍有 chat.active 会话（${active}）：等它们结束，或先在 UI 里显式 cancel（不能只杀容器）"
}

old_instances() {
  local file="$MIG_STATE_DIR/instances.tsv"
  if [ -f "$file" ]; then
    tail -n +2 "$file" | cut -f1 | sed '/^$/d'
  else
    mig_old_instance_id
  fi
}

# ── 第 1 步：预检 ─────────────────────────────────────────────────────
step_preflight() {
  step '第 1 步：预检（卷拷贝 + 校验 / 映射模板 / digest 盘点）'
  [ "${MIG_CLEANUP_DONE:-0}" = '1' ] && die '迁移第 9 步已经执行（回滚窗口已关闭）：不要重跑 preflight'
  require_release
  mig_init_state
  local old_id host_id image
  old_id="$(mig_old_instance_id)"
  host_id="${SANDBOX_HOST_ID}"
  info "旧实例 id ${old_id}；新 host id ${host_id}"

  if exists "$C_BACKEND"; then
    if mig_old_backend_is_v1 "$C_BACKEND"; then
      ok "本机旧 backend（v1）在：$C_BACKEND"
    else
      warn "本机 ${C_BACKEND} 看起来不是 v1（可能已迁移过）；继续只读预检"
    fi
  else
    warn "本机没有 ${C_BACKEND}（已迁移过 / 本机不是执行面？）"
  fi
  if exists "$C_SANDBOX_HOST"; then
    warn "sandbox-host 已存在（${C_SANDBOX_HOST}）：若已迁移完成，本步可跳过"
  fi

  info '读数据库：旧 instanceId / image / 动态 runtime 镜像（只读，写 state 的 inspect.*）'
  mig_run_node_script metadata.mjs inspect \
    --state-dir "$MIG_CONTAINER_STATE" \
    --local-old-id "$old_id" \
    --host-id "$host_id" \
    --write-template >/dev/null || die '数据库预检失败（看上面输出）'

  # 卷：v1 具名卷 → {WORKSPACE_ROOT}/{conversationId}；**不删卷**
  local volumes=()
  local volumes_count=0
  local listed volume cid target
  while IFS= read -r listed; do
    [ -n "$listed" ] || continue
    volumes+=("$listed")
    volumes_count=$((volumes_count + 1))
  done < <(mig_list_old_volumes)
  if [ "$volumes_count" -eq 0 ]; then
    info '没有遗留具名卷（P1-9 之后的工作区已经是宿主 bind 目录）'
  else
    info "发现 ${volumes_count} 个遗留具名卷"
    for volume in "${volumes[@]}"; do
      cid="$(mig_volume_conversation "$volume" || true)"
      [ -n "$cid" ] || die "卷 ${volume} 无法解析出 conversationId（标签缺失且名字不符合 doubulea-work-<uuid>）"
      target="$WORKSPACE_ROOT/$cid"
      if [ "$MIG_DRY" -eq 1 ]; then
        info "【dry-run】拷贝 ${volume} → ${target}，并校验文件数 / 字节数（不删卷）"
        continue
      fi
      [ -d "$target" ] && [ -n "$(ls -A "$target" 2>/dev/null)" ] && warn "目标目录已非空，按合并处理：${target}"
      info "拷贝 ${volume} → ${target}"
      mig_copy_volume "$volume" "$target" || die "卷 ${volume} 拷贝/校验失败（**没有删除源卷**，修好后重跑本步）"
      ok "卷 ${volume} 已拷贝并校验（文件数 / 字节数 / 相对路径）"
    done
  fi
  if [ "$MIG_DRY" -eq 0 ]; then
    if [ "$volumes_count" -eq 0 ]; then : >"$MIG_STATE_DIR/volumes.tsv"; else mig_write_volumes_tsv "$MIG_STATE_DIR/volumes.tsv" "${volumes[@]}"; fi
  fi

  # 旧 image tag → digest（本机 RepoDigests；同一 tag 跨节点不同 digest 时由人定版后合并）
  local local_digest="$MIG_STATE_DIR/image-digests.local.json"
  {
    printf '{\n'
    local first=1 count needs digest
    while IFS=$'\t' read -r image count needs; do
      [ -n "$image" ] || continue
      [ "$needs" = '1' ] || continue
      digest="$(mig_digest_for_image "$image" || true)"
      [ -n "$digest" ] || continue
      [ "$first" -eq 1 ] || printf ',\n'
      printf '  "%s": "%s"' "$(mig_json_escape "$image")" "$(mig_json_escape "$digest")"
      first=0
    done <"$MIG_STATE_DIR/images.tsv"
    [ "$first" -eq 1 ] || printf '\n'
    printf '}\n'
  } >"$local_digest"
  ok "本机 image digest 映射：$local_digest"
  if [ ! -f "$MIG_STATE_DIR/image-digests.json" ]; then
    cp "$local_digest" "$MIG_STATE_DIR/image-digests.json"
    info "已初始化 image-digests.json（多节点请把各节点的 *.local.json 合并定版后再 apply）"
  else
    info '保留已有 image-digests.json（需要重刷本机映射时手工删掉后重跑）'
  fi

  # 动态 runtime 镜像：生成草稿（baseDigest 必须由人确认——v1 镜像没有这个标签）
  local runtime_total=0 runtime_draft=0
  {
    printf '[\n'
    local first_rt=1 tag variant
    while IFS=$'\t' read -r image count; do
      [ -n "$image" ] || continue
      runtime_total=$((runtime_total + 1))
      tag="${image##*:}"
      variant="$(printf '%s' "$tag" | sed -E 's/-v[0-9]+$//')"
      [ "$variant" = "$tag" ] && continue
      digest="$(mig_digest_for_image "$image" || true)"
      [ -n "$digest" ] || continue
      [ "$first_rt" -eq 1 ] || printf ',\n'
      printf '  {"variant": "%s", "image": "%s", "digest": "%s", "baseDigest": null, "status": "superseded", "platforms": [], "builtBy": "legacy-import", "builtAt": %s}' \
        "$(mig_json_escape "$variant")" "$(mig_json_escape "$image")" "$(mig_json_escape "$digest")" "$(date +%s000)"
      first_rt=0
      runtime_draft=$((runtime_draft + 1))
    done < <(tail -n +2 "$MIG_STATE_DIR/runtime-images.tsv")
    [ "$first_rt" -eq 1 ] || printf '\n'
    printf ']\n'
  } >"$MIG_STATE_DIR/runtimes.draft.json"
  if [ "$runtime_total" -eq 0 ]; then
    if [ ! -f "$MIG_STATE_DIR/runtimes.json" ]; then
      printf '[]\n' >"$MIG_STATE_DIR/runtimes.json"
      info '没有动态 runtime 镜像需要导入（runtimes.json = []）'
    fi
  else
    if [ "$runtime_draft" -lt "$runtime_total" ]; then
      warn "有 $((runtime_total - runtime_draft)) 个动态 runtime 镜像在本机拿不到 RepoDigest（草稿只填了 ${runtime_draft}/${runtime_total}）"
    fi
    if [ -f "$MIG_STATE_DIR/runtimes.json" ] && [ ! -s "$MIG_STATE_DIR/runtimes.json" -o "$(tr -d '[:space:]' <"$MIG_STATE_DIR/runtimes.json")" = '[]' ]; then
      warn '已存在 runtimes.json = []：确认这是“显式跳过 runtime 导入”，否则填草稿后覆盖它'
    fi
    warn "发现 ${runtime_total} 个动态 runtime 镜像：填好 $MIG_STATE_DIR/runtimes.draft.json 的 baseDigest 后改名 runtimes.json（详见 metadata.mjs 文件头）"
  fi

  if [ "$MIG_DRY" -eq 0 ]; then mig_set_state MIG_PREFLIGHT_DONE 1; fi
  ok '预检完成（卷未删除；第 9 步之前都能回滚）'
}

# ── 第 2 步：备份 ─────────────────────────────────────────────────────
step_backup() {
  step '第 2 步：备份（PG / S3 清单 / WORKSPACE_ROOT / skills）'
  require_release
  mig_require_step MIG_PREFLIGHT_DONE '先跑 preflight（卷拷贝 + 校验；备份必须包含卷拷贝）'
  local stamp dir
  stamp="$(date +%Y%m%d-%H%M%S)"
  dir="$MIG_BACKUP_DIR/$stamp"
  if [ "$MIG_DRY" -eq 1 ]; then
    info "【dry-run】备份到 ${dir}：pg.dump / s3-inventory.ndjson / workspaces.tar.gz / skills.tar.gz"
    return 0
  fi
  mkdir -p "$dir"

  info "备份 PG（$PG_HOST:$PG_PORT/${POSTGRES_DB}）"
  if command -v pg_dump >/dev/null 2>&1; then
    PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -h "$PG_HOST" -p "$PG_PORT" -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
      -Fc --no-owner --no-privileges -f "$dir/pg.dump" || die "pg_dump 失败（备份目录 ${dir}）"
    ok "pg.dump（$(du -h "$dir/pg.dump" | cut -f1)）"
  else
    local dump_image='' candidate
    for candidate in ${PG_DUMP_IMAGE:-} ${POSTGRES_IMAGE:-} postgres:16-alpine; do
      [ -n "$candidate" ] || continue
      if docker image inspect "$candidate" >/dev/null 2>&1; then dump_image="$candidate"; break; fi
    done
    [ -n "$dump_image" ] || die "宿主没有 pg_dump，也没有可用的 postgres 镜像（设 PG_DUMP_IMAGE=<本地 pg_dump 镜像> 后重跑）"
    info "用容器 pg_dump：$dump_image"
    docker run --rm --network host -v "$dir:/backup" \
      -e PGPASSWORD="$POSTGRES_PASSWORD" --entrypoint pg_dump "$dump_image" \
      -h "$PG_HOST" -p "$PG_PORT" -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
      -Fc --no-owner --no-privileges -f /backup/pg.dump >/dev/null || die "容器 pg_dump 失败（备份目录 ${dir}）"
    ok "pg.dump（$(du -h "$dir/pg.dump" | cut -f1)）"
  fi

  info 'S3 对象清单（只枚举，不下载）'
  mig_run_node_script s3-inventory.mjs "$MIG_CONTAINER_STATE/backup/$stamp/s3-inventory.ndjson" >/dev/null \
    || die 'S3 清单备份失败（检查 S3_ENDPOINT / S3_KEY / S3_SECRET / S3_BUCKET）'
  ok 's3-inventory.ndjson'

  if [ -d "$WORKSPACE_ROOT" ]; then
    info "打包 WORKSPACE_ROOT（${WORKSPACE_ROOT}）"
    COPYFILE_DISABLE=1 tar -C "$(dirname "$WORKSPACE_ROOT")" -czf "$dir/workspaces.tar.gz" "$(basename "$WORKSPACE_ROOT")" \
      || die 'WORKSPACE_ROOT 打包失败（空间不足？）'
    ok "workspaces.tar.gz（$(du -h "$dir/workspaces.tar.gz" | cut -f1)）"
  else
    warn "WORKSPACE_ROOT 不存在：${WORKSPACE_ROOT}（跳过）"
  fi
  local skills_root="${SANDBOX_HOST_SKILL_RUNTIME_ROOT:-$(dirname "$WORKSPACE_ROOT")/skills}"
  if [ -d "$skills_root" ]; then
    info "打包 skills（${skills_root}）"
    COPYFILE_DISABLE=1 tar -C "$(dirname "$skills_root")" -czf "$dir/skills.tar.gz" "$(basename "$skills_root")" \
      || die 'skills 打包失败'
    ok "skills.tar.gz（$(du -h "$dir/skills.tar.gz" | cut -f1)）"
  else
    warn "skills 目录不存在：${skills_root}（跳过）"
  fi

  ( cd "$dir" && { command -v sha256sum >/dev/null 2>&1 && sha256sum ./* >SHA256SUMS || shasum -a 256 ./* >SHA256SUMS; } ) \
    || die '生成 SHA256SUMS 失败'
  mig_set_state MIG_BACKUP_PATH "$dir"
  mig_set_state MIG_BACKUP_DONE 1
  ok "备份完成：${dir}（第 9 步会再次校验它存在）"
}

# ── 第 3 步：摘流 ─────────────────────────────────────────────────────
step_drain() {
  step '第 3 步：摘流（旧实例不再接新会话；等在飞回合收尾）'
  mig_require_step MIG_BACKUP_DONE '先跑 backup（备份完成前不要摘流 / 停服务）'
  require_release
  local old
  while IFS= read -r old; do
    [ -n "$old" ] || continue
    if [ "$MIG_DRY" -eq 1 ]; then
      info "【dry-run】写 sandbox:drain:${old}"
    else
      mig_redis set "sandbox:drain:${old}" 1 >/dev/null || die "摘流失败（sandbox:drain:${old}）：检查 REDIS_URL"
      ok "已摘流（sandbox:drain:${old}）"
    fi
  done < <(old_instances)
  show_active_turns >/dev/null
  wait_no_active_turns "$(mig_redis_count 'chat.active:*' 2>/dev/null || printf '?')"

  # 设计稿 §10.2 第 2 步：**停止旧 gateway 的新会话**。v1 网关没有独立的"只停新会话"开关
  # （摘光上游也会退回完整表），因此迁移窗口内直接停 gateway；cutover 会按 release 重建它。
  if [ "$MIG_KEEP_GATEWAY" -eq 0 ] && exists "$C_GATEWAY"; then
    if [ "$MIG_DRY" -eq 1 ]; then
      info "【dry-run】docker stop ${C_GATEWAY}（迁移窗口内停止新会话；cutover 重建）"
    else
      docker stop --timeout 15 "$C_GATEWAY" >/dev/null 2>&1 || warn "停止 gateway 失败（继续；新会话仍可能进来）"
      mig_set_state MIG_GATEWAY_PAUSED 1
      ok "已停止旧 gateway（${C_GATEWAY}）；cutover 会按 release.json 重建"
    fi
  elif [ "$MIG_KEEP_GATEWAY" -eq 1 ]; then
    info '--keep-gateway：保留 gateway（请自行在入口层停止新会话）'
  fi
  if [ "$MIG_DRY" -eq 0 ]; then mig_set_state MIG_DRAIN_DONE 1; fi
}

# ── 第 4 步：停旧执行面 + 回收 v1 容器 ─────────────────────────────────
reclaim_v1_containers() {
  local ids id name toolbox agent
  ids="$(docker ps -aq --filter label=doubulea.role=sandbox 2>/dev/null || true)"
  if [ -z "$ids" ]; then
    ok '没有运行中的沙箱容器需要回收'
    return 0
  fi
  for id in $ids; do
    name="$(docker inspect -f '{{.Name}}' "$id" 2>/dev/null | sed 's#^/##')"
    toolbox="$(docker inspect -f '{{index .Config.Labels "doubulea.toolbox"}}' "$id" 2>/dev/null || true)"
    agent="$(docker inspect -f '{{index .Config.Labels "doubulea.agent"}}' "$id" 2>/dev/null || true)"
    if [ -n "$toolbox" ] || [ -n "$agent" ]; then
      die "容器 ${name:-$id} 带 toolbox/agent 标签（看起来是 v2）⇒ 拒绝回收；请人工确认这是不是迁移期遗留"
    fi
    info "回收 v1 容器 ${name:-$id}"
    docker rm -f "$id" >/dev/null 2>&1 || die "删容器失败：${name:-$id}"
  done
  ok 'v1 沙箱容器已回收（WORKSPACE_ROOT / skills 未动）'
}

step_stop_v1() {
  step '第 4 步：停旧 backend 并回收 v1 沙箱容器'
  mig_require_yes '停旧执行面（会中断旧 backend；drain 已把新会话摘走）'
  mig_require_step MIG_BACKUP_DONE '先跑 backup（PG / S3 清单 / WORKSPACE_ROOT / skills）'
  mig_require_step MIG_DRAIN_DONE '先跑 drain（摘流 + 等在飞回合收尾）'
  wait_no_active_turns "$(mig_redis_count 'chat.active:*' 2>/dev/null || printf '?')"

  if exists "$C_BACKEND"; then
    if ! mig_old_backend_is_v1 "$C_BACKEND"; then
      die "$C_BACKEND 不是 v1 backend（SANDBOX_EXECUTION 已是 host 或读不到）；拒绝停它"
    fi
    if exists "${C_BACKEND}-v1"; then
      die "${C_BACKEND}-v1 已存在：旧 backend 已经保留过一份；先人工确认现场"
    fi
    if [ "$MIG_DRY" -eq 1 ]; then
      info "【dry-run】docker stop ${C_BACKEND} → rename 为 ${C_BACKEND}-v1（保留回滚容器，不删）"
    else
      info "停旧 backend ${C_BACKEND}（SIGTERM 优雅退出）"
      docker stop --timeout 30 "$C_BACKEND" >/dev/null 2>&1 || warn "旧 backend 停止超时，继续"
      # **不删**：改名保留旧容器定义（回滚时 rename 回来 + start 即可）
      docker rename "$C_BACKEND" "${C_BACKEND}-v1" || die "旧 backend 改名失败（${C_BACKEND} → ${C_BACKEND}-v1）"
      mig_set_state MIG_OLD_BACKEND_CONTAINER "${C_BACKEND}-v1"
      ok "旧 backend 已停止并保留为 ${C_BACKEND}-v1（回滚用）"
    fi
  elif exists "${C_BACKEND}-v1"; then
    ok "旧 backend 已经是 ${C_BACKEND}-v1（本步之前跑过）"
    mig_set_state MIG_OLD_BACKEND_CONTAINER "${C_BACKEND}-v1"
  else
    warn "本机没有旧 backend（可能不是执行面节点）"
  fi

  if [ "$MIG_DRY" -eq 1 ]; then
    info "【dry-run】回收 label doubulea.role=sandbox 且没有 toolbox/agent label 的 v1 容器"
  else
    reclaim_v1_containers
    mig_set_state MIG_STOP_V1_DONE 1
  fi
  ok '旧执行面已让出 docker.sock / WORKSPACE_ROOT（host 可以启动了）'
}

# ── 第 5 步：起 host ──────────────────────────────────────────────────
step_start_host() {
  step '第 5 步：在相同节点启动 sandbox-host（同一 WORKSPACE_ROOT / docker.sock）'
  require_release
  mig_require_step MIG_STOP_V1_DONE '先跑 stop-v1（旧 backend 必须已经让出 docker.sock / WORKSPACE_ROOT）'
  if [ "$SANDBOX_HOST_WORKSPACE_ROOT" != "$WORKSPACE_ROOT" ]; then
    die "SANDBOX_HOST_WORKSPACE_ROOT（${SANDBOX_HOST_WORKSPACE_ROOT}）必须等于 WORKSPACE_ROOT（${WORKSPACE_ROOT}），否则工作区字节不在同一路径"
  fi
  if [ "$MIG_DRY" -eq 1 ]; then
    info "【dry-run】up.sh --role sandbox-host（按 release digest 起 host + 侧车）"
    return 0
  fi
  if ! running "$C_SANDBOX_HOST"; then
    role_up sandbox-host
  else
    ok "sandbox-host 已在运行（${C_SANDBOX_HOST}）"
  fi
  role_wait_host_ready "$C_SANDBOX_HOST" "${ROLE_TIMEOUT:-600}"
  local actual
  actual="$(role_host_actual_id || true)"
  [ -n "$actual" ] || die '读不到 /host/health 的实际 hostId'
  mig_set_state MIG_HOST_ID "$actual"
  [ "$actual" = "$SANDBOX_HOST_ID" ] || warn "配置的 SANDBOX_HOST_ID=${SANDBOX_HOST_ID}，实际注册的是 ${actual}（后续按实际值）"
  mig_wait_redis_key "sandbox:host:${actual}" 60 || die "sandbox:host:${actual} 未注册（看 docker logs ${C_SANDBOX_HOST}）"
  ok "sandbox-host ready=true，已注册 sandbox:host:${actual}"
  mig_set_state MIG_START_HOST_DONE 1
}

# ── 第 6 步：起控制面 ─────────────────────────────────────────────────
step_start_control_plane() {
  step '第 6 步：起新控制面（backend）'
  require_release
  mig_require_step MIG_START_HOST_DONE '先跑 start-host'
  if [ "$MIG_DRY" -eq 1 ]; then
    info '【dry-run】prisma migrate deploy → up.sh --role backend'
    return 0
  fi

  info '先应用 v2 schema（P1-25a-3；幂等）'
  mig_run_backend_shell 'cd /app/backend && /app/node_modules/.bin/prisma migrate deploy' >"$MIG_STATE_DIR/prisma-deploy.log" 2>&1 \
    || { tail -25 "$MIG_STATE_DIR/prisma-deploy.log"; die 'prisma migrate deploy 失败（日志见上）'; }
  ok 'schema 已是最新'

  if ! running "$C_BACKEND"; then
    role_up backend
  else
    ok "backend 已在运行（${C_BACKEND}）"
  fi
  wait_up "$C_BACKEND" "${ROLE_TIMEOUT:-180}"

  local cp_id="${CONTROL_PLANE_ID:-$INSTANCE_ID}"
  mig_wait_redis_key "cp:instance:${cp_id}" 60 || die "cp:instance:${cp_id} 未注册（看 docker logs ${C_BACKEND}）"
  mig_wait_redis_key "sandbox:host:${MIG_HOST_ID:-$SANDBOX_HOST_ID}" 30 || die 'sandbox:host 注册键不见了（host 心跳？）'
  # P1-25e-3：新控制面只写 cp:instance（上面的等待已覆盖）；sandbox:instance 已删除，
  # 这里不再等旧键（旧网关在切流前本来也已被摘流 / 停止接新会话）。
  mig_set_state MIG_CONTROL_PLANE_ID "$cp_id"
  ok "控制面已注册 cp:instance:${cp_id}"
  mig_set_state MIG_START_CONTROL_PLANE_DONE 1
}

# ── 第 7 步：元数据迁移 ───────────────────────────────────────────────
step_metadata() {
  step '第 7 步：元数据迁移（instanceId→host / image_digest / runtime 桶 / owner 键）'
  mig_require_step MIG_START_CONTROL_PLANE_DONE '先跑 start-control-plane（新控制面必须已在线）'
  if [ "$MIG_APPLY" -eq 1 ] && [ "$MIG_DRY" -eq 0 ]; then
    mig_require_yes '写数据库与 Redis（instanceId / image_digest / runtime 桶 / owner 键）'
  fi
  local args=(
    metadata.mjs apply
    --state-dir "$MIG_CONTAINER_STATE"
  )
  [ "$MIG_APPLY" -eq 1 ] && [ "$MIG_DRY" -eq 0 ] && args+=(--apply)
  [ "$MIG_DELETE_UNKNOWN" -eq 1 ] && args+=(--delete-unknown-owner-keys)
  if ! mig_run_node_script "${args[@]}"; then
    die '元数据迁移失败（看上面输出；DB 事务已回滚；修映射后重跑）'
  fi
  if [ "$MIG_APPLY" -eq 1 ] && [ "$MIG_DRY" -eq 0 ]; then
    mig_set_state MIG_METADATA_DONE 1
    ok '元数据迁移完成（报告：.generated/migrate-v2/metadata-report.json）'
  else
    info '干跑完成：加 --apply --yes 才真写'
  fi
}

# ── 第 8 步：切流 ─────────────────────────────────────────────────────
step_cutover() {
  step '第 8 步：切流（gateway 上游 → 新控制面；撤掉摘流）'
  mig_require_step MIG_METADATA_DONE '先跑 metadata --apply（owner 键 / image_digest 尚未迁移）'
  mig_require_yes '切流（重建 gateway / 撤摘流 / 打开前端）'
  if [ "$MIG_DRY" -eq 1 ]; then
    info '【dry-run】rollout gateway → 删 sandbox:drain:* / cp:instance-drain:* → 起 frontend'
    return 0
  fi
  if exists "$C_GATEWAY"; then
    role_rollout gateway
  else
    role_up gateway
  fi
  wait_up "$C_GATEWAY" "${ROLE_TIMEOUT:-180}"

  local old
  while IFS= read -r old; do
    [ -n "$old" ] || continue
    mig_redis del "sandbox:drain:${old}" >/dev/null 2>&1 || warn "删除 sandbox:drain:${old} 失败（TTL 会兜底）"
    ok "已恢复接收（删除 sandbox:drain:${old}）"
  done < <(old_instances)
  # 当前实例 / 旧实例同 id 时可能漏掉（instances.tsv 只来自 sandboxes 行）
  mig_redis del "sandbox:drain:${INSTANCE_ID}" >/dev/null 2>&1 || true
  [ -n "${SANDBOX_INSTANCE_ID:-}" ] && mig_redis del "sandbox:drain:${SANDBOX_INSTANCE_ID}" >/dev/null 2>&1 || true
  # P1-25e-3：新网关切 cp:instance-drain；迁移期间可能由 rollout 写过，一并清掉
  for cp in "${CONTROL_PLANE_ID:-}" "${INSTANCE_ID}" "${SANDBOX_INSTANCE_ID:-}"; do
    [ -n "$cp" ] && mig_redis del "cp:instance-drain:${cp}" >/dev/null 2>&1 || true
  done
  mig_redis del "sandbox:host-drain:${MIG_HOST_ID:-$SANDBOX_HOST_ID}" >/dev/null 2>&1 || true

  if running "$C_FRONTEND"; then
    ok "frontend 已在运行（${C_FRONTEND}）"
  else
    role_up frontend
  fi
  wait_up "$C_FRONTEND" "${ROLE_TIMEOUT:-120}"
  mig_set_state MIG_CUTOVER_DONE 1
  ok '切流完成（回滚窗口仍开着：第 9 步之前都能回滚）'
}

# ── 第 9 步之前：自动验证 ─────────────────────────────────────────────
step_verify() {
  step '验证（自动项；ChatBot/TaskAgent/workspace/skill/artifact/egress/builder 属手动）'
  mig_require_step MIG_CUTOVER_DONE '先跑 cutover'
  local problems=0
  if [ "$MIG_DRY" -eq 1 ]; then
    info '【dry-run】不执行验证'
    return 0
  fi
  wait_up "$C_BACKEND" "${ROLE_TIMEOUT:-180}" || problems=1
  wait_up "$C_GATEWAY" "${ROLE_TIMEOUT:-180}" || problems=1
  role_wait_host_ready "$C_SANDBOX_HOST" "${ROLE_TIMEOUT:-600}" || problems=1
  if mig_verify_volume_targets "$MIG_STATE_DIR/volumes.tsv"; then
    ok '卷拷贝字节仍在（逐相对路径 / size / symlink）'
  else
    problems=1
  fi
  if [ -n "${MIG_BACKUP_PATH:-}" ] && [ -d "$MIG_BACKUP_PATH" ]; then
    ok "备份仍在：$MIG_BACKUP_PATH"
  else
    warn '没有第 2 步备份路径记录（第 9 步会拒绝）'
    problems=1
  fi
  if mig_run_node_script metadata.mjs verify --state-dir "$MIG_CONTAINER_STATE" >"$MIG_STATE_DIR/verify.log" 2>&1; then
    ok '元数据校验通过（旧 instanceId 清空 / image_digest 无遗漏 / owner 键无旧值）'
  else
    tail -40 "$MIG_STATE_DIR/verify.log"
    warn '元数据校验失败（完整输出 .generated/migrate-v2/verify.log）'
    problems=1
  fi
  printf '\n  ⏳ 手动验收（脚本无法代替）：\n'
  printf '    · ChatBot 发一条消息 / TaskAgent 长回合 + 取消\n'
  printf '    · workspace 读写（含从具名卷迁来的会话）\n'
  printf '    · skill 同步 / artifact / egress / builder 构建\n'
  printf '    · 回滚演练（用上一份 release.json 反向 rollout）\n\n'
  if [ "$problems" -eq 0 ]; then
    mig_set_state MIG_VERIFIED 1
    ok '自动验证通过。手动验收也通过后，才可执行 cleanup-v1.sh（第 9 步 = 不可逆点）'
  else
    die '自动验证有问题：修好后重跑 verify（不会自动关闭回滚窗口）'
  fi
}

# ── 回滚辅助：owner 键恢复（配合“恢复 PG 备份 + 旧 backend”使用）──────
step_rollback_owners() {
  step '回滚辅助：把 owner 键恢复成 apply 之前的值'
  if [ "$MIG_APPLY" -eq 1 ] && [ "$MIG_DRY" -eq 0 ]; then
    mig_require_yes '恢复 owner 键（回滚窗口内）'
  fi
  local args=(metadata.mjs rollback-owners --state-dir "$MIG_CONTAINER_STATE")
  [ "$MIG_APPLY" -eq 1 ] && [ "$MIG_DRY" -eq 0 ] && args+=(--apply)
  mig_run_node_script "${args[@]}" || die 'owner 键恢复失败（看上面输出）'
}

# ── 状态 ──────────────────────────────────────────────────────────────
step_status() {
  step '迁移状态'
  mig_load_state
  local keys='MIG_PREFLIGHT_DONE MIG_BACKUP_DONE MIG_DRAIN_DONE MIG_STOP_V1_DONE MIG_START_HOST_DONE MIG_START_CONTROL_PLANE_DONE MIG_METADATA_DONE MIG_CUTOVER_DONE MIG_VERIFIED MIG_CLEANUP_DONE'
  local key value
  for key in $keys; do
    eval "value=\"\${${key}:-0}\""
    printf '  %-28s %s\n' "$key" "$([ "$value" = '1' ] && echo '✅' || echo '—')"
  done
  printf '\n  旧 backend（保留）   %s\n' "${MIG_OLD_BACKEND_CONTAINER:-（无）}"
  printf '  hostId               %s\n' "${MIG_HOST_ID:-（未起）}"
  printf '  控制面 id            %s\n' "${MIG_CONTROL_PLANE_ID:-（未起）}"
  printf '  备份                 %s\n' "${MIG_BACKUP_PATH:-（无）}"
  printf '  gateway 已暂停       %s\n' "$([ "${MIG_GATEWAY_PAUSED:-0}" = '1' ] && echo '是（cutover 重建）' || echo '否')"
  printf '  状态目录             %s\n' "$MIG_STATE_DIR"
  if [ -f "$MIG_STATE_DIR/instances.tsv" ]; then
    printf '\n  旧实例 → hostId（instance-map.json）：\n'
    sed 's/^/    /' "$MIG_STATE_DIR/instance-map.json" 2>/dev/null || true
  fi
  local next='手动验收；通过后 cleanup-v1.sh'
  if [ "${MIG_PREFLIGHT_DONE:-0}" != '1' ]; then next='preflight'
  elif [ "${MIG_BACKUP_DONE:-0}" != '1' ]; then next='backup'
  elif [ "${MIG_DRAIN_DONE:-0}" != '1' ]; then next='drain'
  elif [ "${MIG_STOP_V1_DONE:-0}" != '1' ]; then next='stop-v1 --yes'
  elif [ "${MIG_START_HOST_DONE:-0}" != '1' ]; then next='start-host'
  elif [ "${MIG_START_CONTROL_PLANE_DONE:-0}" != '1' ]; then next='start-control-plane'
  elif [ "${MIG_METADATA_DONE:-0}" != '1' ]; then next='metadata --apply --yes'
  elif [ "${MIG_CUTOVER_DONE:-0}" != '1' ]; then next='cutover --yes'
  elif [ "${MIG_VERIFIED:-0}" != '1' ]; then next='verify'
  fi
  printf '\n  下一步：%s\n\n' "$next"
}

case "$STEP" in
  preflight) step_preflight ;;
  backup) step_backup ;;
  drain) step_drain ;;
  stop-v1) step_stop_v1 ;;
  start-host) step_start_host ;;
  start-control-plane) step_start_control_plane ;;
  metadata) step_metadata ;;
  cutover) step_cutover ;;
  verify) step_verify ;;
  rollback-owners) step_rollback_owners ;;
  status) step_status ;;
  *) die "未知步骤：$STEP" ;;
esac
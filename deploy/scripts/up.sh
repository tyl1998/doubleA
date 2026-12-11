#!/usr/bin/env bash
# =====================================================================
# up.sh —— 一键起全部服务（Linux / macOS），**纯 docker run，不用 compose**
#
#   bash scripts/up.sh                # 起全部（按 MODE）
#   bash scripts/up.sh --role sandbox-host          # 只起一个 v2 角色（可重复）
#   bash scripts/up.sh --role backend --role gateway
#   bash scripts/up.sh --no-build     # IMAGE_SOURCE=build 时跳过构建
#   bash scripts/up.sh --reset-db     # ⚠️ 删库重建（数据全丢）
#   bash scripts/up.sh --force        # 已在跑也重建容器（改了镜像 tag / digest 后用）
#
#   bash scripts/up.sh --env my.env   # 指定配置文件（等价 DEPLOY_ENV_FILE；默认 deploy.env）
#   bash scripts/up.sh --node-env .env.node [--shared .env.shared]
#                                     # 兼容已删除的 node-up.sh：**合成**"共享值打底 + 本机值覆盖"
#
# 幂等：已在跑的容器不会被重建；迁移/种子本身幂等，可重复执行。
#
# MODE=all  : ①依赖服务 ②建表+种子 ③后端 ④egress ⑤relay ⑥网关 ⑦前端
# MODE=node : ③后端 ④egress ⑤relay          （依赖/建表/网关/前端都在 all 那台）
# --role    : 只起 backend / gateway / frontend / sandbox-host / sandbox-builder
#             （不碰基础服务 / 建表 / 种子；镜像按 release.json 的 digest）
# =====================================================================

set -uo pipefail
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/_lib.sh"
# shellcheck disable=SC1091
. "$(dirname "${BASH_SOURCE[0]}")/roles.sh"

do_build=1; reset_db=0; force=0
ROLE_TARGETS=()
ENV_FILE_ARG=''; NODE_ENV_FILE=''; SHARED_ENV_FILE_ARG=''
while [ $# -gt 0 ]; do
  case "$1" in
    --role)     shift; ROLE_TARGETS+=("${1:-}") ;;
    --no-build) do_build=0 ;;
    --reset-db) reset_db=1 ;;
    --force)    force=1 ;;
    # ★ `--env` 与 rollout.sh / migrate.sh 同义：**指定配置文件本身**（不合成）。
    #   曾复用旧 node-up.sh 的"本机那份 env"语义，结果配置文件被当成共享值、合成时丢掉
    #   签名密钥等大半字段（表现为 `sandbox-host 需要 SANDBOX_HOST_SIGNING_KEY`）。
    --env)      shift; ENV_FILE_ARG="${1:-}" ;;
    # ★ 兼容旧入口（原 `infra/scripts/node-up.sh`，已删除）：两份文件改用
    #   `--node-env`（本机那份）+ `--shared`（共享那份），按"共享值打底、本机值覆盖"合成。
    --node-env) shift; NODE_ENV_FILE="${1:-}" ;;
    --shared)   shift; SHARED_ENV_FILE_ARG="${1:-}" ;;
    -h|--help)  sed -n '2,22p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) die "未知参数：$1（见 --help）" ;;
  esac
  shift
done

# `--env` ⇒ 直接作为配置文件；`--node-env/--shared` ⇒ 合成一份临时配置（设成 DEPLOY_ENV_FILE）。
if [ -n "$ENV_FILE_ARG" ] && { [ -n "$NODE_ENV_FILE" ] || [ -n "$SHARED_ENV_FILE_ARG" ]; }; then
  die '--env 与 --node-env/--shared 不能同时用：前者指定配置文件，后者合成两份'
fi
if [ -n "$ENV_FILE_ARG" ]; then
  [ -f "$ENV_FILE_ARG" ] || die "找不到 $ENV_FILE_ARG"
  export DEPLOY_ENV_FILE="$ENV_FILE_ARG"
elif [ -n "$NODE_ENV_FILE" ] || [ -n "$SHARED_ENV_FILE_ARG" ]; then
  [ -n "$NODE_ENV_FILE" ] || die '--shared 需要同时给 --node-env（本机那份）'
  [ -f "$NODE_ENV_FILE" ] || die "找不到 $NODE_ENV_FILE"
  if [ -z "${DEPLOY_ENV_FILE:-}" ]; then
    DEPLOY_ENV_FILE="$(mktemp -t doubulea-up-XXXXXX.env)"
    export DEPLOY_ENV_FILE
    synth_from_two_envs "$NODE_ENV_FILE" "${SHARED_ENV_FILE_ARG:-}" >"$DEPLOY_ENV_FILE"
    chmod 600 "$DEPLOY_ENV_FILE"
    trap 'rm -f "$DEPLOY_ENV_FILE"' EXIT
    info "已把两份 env 合成临时配置：$NODE_ENV_FILE + ${SHARED_ENV_FILE_ARG:-（无）}"
  fi
fi

# host / builder 角色需要 docker.sock 的组
_pre_roles="${ROLE_TARGETS[*]:-$(env_get DEPLOY_ROLES '')}"
case ",${_pre_roles// /,}," in
  *",sandbox-host,"*|*",sandbox-builder,"*) export NEEDS_DOCKER_SOCKET=1 ;;
esac
case ",${_pre_roles// /,}," in
  ',,'|*",backend,"*) ;;
  *) export ROLE_ONLY=1 ;;
esac

prepare
require_cmd docker '安装 Docker（macOS 可用 OrbStack / Docker Desktop）'
docker info >/dev/null 2>&1 || die 'Docker daemon 不通'

# ── 五角色模式（P1-25e-1）───────────────────────────────────────────────
# `--role`（可重复）或 deploy.env 的 DEPLOY_ROLES 非空 ⇒ **只起点名的角色**，不碰基础服务 / 迁移 / 种子。
# 每个角色的镜像按 release.json 的 `{repo}@{digest}`（无 manifest 时平台三角色退回 IMAGE_TAG）。
if [ "${#ROLE_TARGETS[@]}" -eq 0 ] && [ -n "${DEPLOY_ROLES:-}" ]; then
  IFS=',' read -r -a ROLE_TARGETS <<<"$DEPLOY_ROLES"
fi
if [ "${#ROLE_TARGETS[@]}" -gt 0 ]; then
  step "五角色模式：${ROLE_TARGETS[*]}"
  [ "$force" -eq 1 ] && export FORCE_ROLE=1
  for role in "${ROLE_TARGETS[@]}"; do
    role="${role//[[:space:]]/}"
    [ -n "$role" ] || continue
    role_up "$role"
  done
  printf '\n  角色已就绪。滚动升级：bash scripts/rollout.sh --role <role> --manifest release.json\n\n'
  exit 0
fi

# 起容器：已在跑就跳过（除非 --force）
up_if_needed() {
  local name="$1"; shift
  if running "$name" && [ "$force" -eq 0 ]; then
    ok "$name 已在运行（跳过）"
    return
  fi
  drop "$name"
  docker "$@" >/dev/null || die "$name 起不来：见上面的 docker 报错，或 docker logs $name"
  ok "$name 已启动"
}

# ── 镜像 ──────────────────────────────────────────────────────────────
# P1-25e-1：有 release.json 时**五角色统一按 digest 引用**（不再看 IMAGE_TAG）；没有则沿用 tag。
if release_available; then
  for role in backend gateway frontend; do
    ref="$(release_platform_ref "$role" 2>/dev/null)" || die "release.json 缺 ${role} 的 platform.* + build.repos.*（$(release_file_path)）"
    case "$role" in
      backend) IMG_BACKEND="$ref" ;;
      gateway) IMG_GATEWAY="$ref" ;;
      frontend) IMG_FRONTEND="$ref" ;;
    esac
  done
  info "release.json：backend=${IMG_BACKEND##*/} gateway=${IMG_GATEWAY##*/} frontend=${IMG_FRONTEND##*/}（digest 引用）"
fi
step '镜像'
if [ "$IMAGE_SOURCE" = 'build' ] && [ "$do_build" -eq 0 ]; then
  info '--no-build：跳过构建'
else
  [ "$MANAGE_INFRA" = '1' ] && ensure_image "$IMG_POSTGRES"
  ensure_image "$IMG_BACKEND"
  if [ "$MODE" = 'all' ]; then
    ensure_image "$IMG_GATEWAY"
    ensure_image "$IMG_FRONTEND"
  fi
fi
# 沙箱宿主还要两个运行时镜像（能联网时让 Docker 自己拉）
if [ "$NODE_ROLE" = 'taskAgent' ]; then
  for img in docker:27-cli node:22-bookworm-slim; do
    docker image inspect "$img" >/dev/null 2>&1 || { info "拉取 $img"; docker pull "$img" >/dev/null 2>&1 || warn "拉不到 ${img}（沙箱初始化时会再试）"; }
  done
fi

# ── ① 依赖服务 ────────────────────────────────────────────────────────
# ★ MANAGE_INFRA=0（默认）时**一行都不碰**基础服务：只探测连通性。
#   别人的 PG/Redis/MinIO 由运维或另一个 compose 管着，本包去 stop/rm 就是事故。
if [ "$MANAGE_INFRA" = '1' ]; then
  step '基础服务（本包管理）'
  if [ "$reset_db" -eq 1 ]; then
    warn '--reset-db：删除本包的数据卷（数据库 / 对象存储全丢）'
    for c in "$C_PG" "$C_REDIS" "$C_MINIO"; do drop "$c"; done
    docker volume rm -f doubulea-deploy-pgdata doubulea-deploy-redisdata doubulea-deploy-miniodata >/dev/null 2>&1 || true
  fi
  docker volume create doubulea-deploy-pgdata    >/dev/null
  docker volume create doubulea-deploy-redisdata >/dev/null
  docker volume create doubulea-deploy-miniodata >/dev/null

  up_if_needed "$C_PG" run -d --name "$C_PG" --restart unless-stopped \
    -e POSTGRES_USER="$POSTGRES_USER" -e POSTGRES_PASSWORD="$POSTGRES_PASSWORD" -e POSTGRES_DB="$POSTGRES_DB" \
    # ★ PG 容器时区固定 UTC（新装环境；会话时区另由 DATABASE_URL 的 options 钉死）
    -e TZ="${POSTGRES_TZ:-UTC}" -e POSTGRES_INITDB_ARGS='--encoding=UTF8 --locale=C.UTF-8' \
    -p "${POSTGRES_PORT}:5432" -v doubulea-deploy-pgdata:/var/lib/postgresql/data \
    --health-cmd "pg_isready -U $POSTGRES_USER -d $POSTGRES_DB -q" --health-interval 5s --health-timeout 5s \
    --health-retries 30 --health-start-period 30s \
    "$IMG_POSTGRES"

  up_if_needed "$C_REDIS" run -d --name "$C_REDIS" --restart unless-stopped \
    -p "${REDIS_PORT}:6379" -v doubulea-deploy-redisdata:/data \
    --health-cmd 'redis-cli ping' --health-interval 5s --health-timeout 3s --health-retries 30 \
    redis:7-alpine redis-server --appendonly yes --appendfsync everysec --maxmemory-policy noeviction

  up_if_needed "$C_MINIO" run -d --name "$C_MINIO" --restart unless-stopped \
    -e MINIO_ROOT_USER="$S3_KEY" -e MINIO_ROOT_PASSWORD="$S3_SECRET" -e TZ="$TZ" \
    -p "${MINIO_API_PORT}:9000" -p "${MINIO_CONSOLE_PORT}:9001" -v doubulea-deploy-miniodata:/data \
    --health-cmd 'curl -fsS http://127.0.0.1:9000/minio/health/live || exit 1' \
    --health-interval 5s --health-timeout 5s --health-retries 30 \
    minio/minio:latest server /data --console-address ':9001'

  wait_up "$C_PG" 240
  wait_up "$C_REDIS" 90
  wait_up "$C_MINIO" 120
else
  step '基础服务（复用现有，不创建不停止）'
  info "PG ${PG_HOST}:${PG_PORT}   Redis ${REDIS_HOST}:${REDIS_PORT_V}   S3 ${S3_HOST}:${S3_PORT_V}"
  wait_tcp "$PG_HOST" "$PG_PORT" 15 || die "连不上 PG ${PG_HOST}:${PG_PORT}（MANAGE_INFRA=0 不会替你起它；检查 REMOTE_PG_HOST/PORT）"
  wait_tcp "$REDIS_HOST" "$REDIS_PORT_V" 15 || die "连不上 Redis ${REDIS_HOST}:${REDIS_PORT_V}"
  wait_tcp "$S3_HOST" "$S3_PORT_V" 15 || warn "连不上 S3 ${S3_HOST}:${S3_PORT_V}（后端会报上传相关错误）"
fi

# ── ② 建表 + 种子（MODE=all / node 之外）──────────────────────────────
if [ "$MODE" = 'all' ] || [ "$MANAGE_INFRA" = '1' ]; then
  step '建表'
  info 'prisma migrate deploy'
  if run_in_backend_image 'cd /app/backend && /app/node_modules/.bin/prisma migrate deploy' >"$GEN_DIR/migrate.log" 2>&1; then
    ok '表结构已是最新'
  else
    tail -25 "$GEN_DIR/migrate.log"
    die "迁移失败（完整日志 $GEN_DIR/migrate.log）"
  fi

  step '种子账号'
  info '已存在则跳过、绝不改密码'
  if run_in_backend_image 'node /app/backend/dist/backend/prisma/seed.js' >"$GEN_DIR/seed.log" 2>&1; then
    grep -E '初始密码|已存在|已创建|已重置' "$GEN_DIR/seed.log" | sed 's/^ */     /' || true
    ok "完成（完整日志 $GEN_DIR/seed.log）"
  else
    tail -20 "$GEN_DIR/seed.log"
    die "种子失败（完整日志 $GEN_DIR/seed.log）"
  fi
fi

# ── ③ 后端 ────────────────────────────────────────────────────────────
# 参数由 roles.sh 的 role_backend_args 生成（up / rollout 共用一份，见文件头）。
step '后端'
role_docker_args backend "$IMG_BACKEND"
up_if_needed "$C_BACKEND" "${ROLE_ARGS[@]}"
wait_up "$C_BACKEND" 180
ok "后端 http://127.0.0.1:${BACKEND_PORT}/health"

# 沙箱宿主：侧车 + egress + relay
if [ "$NODE_ROLE" = 'taskAgent' ]; then
  step '沙箱依赖（侧车 / egress / relay）'
  for vol in doubulea-docker-bin doubulea-docker-buildx doubulea-node-infra doubulea-egress-policy; do
    docker volume create "$vol" >/dev/null
    # 卷默认 root:root 755 ⇒ 放权（只装脚本/二进制，不敏感）。
    # ⚠️ 必须 `--user 0`：后端镜像以 uid 10001 跑 ⇒ 非 root 改不了属主/权限。
    #    docker-cli 制品也是非 root（C16），卷不放权它连 `/opt/bin` 都写不进去。
    docker run --rm --user 0 --entrypoint sh -v "${vol}:/vol" "$IMG_BACKEND" -c 'chmod 0777 /vol' >/dev/null 2>&1 || true
  done

  # ── P1-25b-8：有 release.json ⇒ 侧车按 repo@digest 起（不再用 node + 脚本挂载）──
  EGRESS_REF=''; RELAY_REF=''; DOCKER_CLI_REF=''
  if release_available; then
    EGRESS_REF="$(release_sidecar_ref egress)" || die "release.json 缺 infra.egress / build.repos['infra.egress']"
    RELAY_REF="$(release_sidecar_ref relay)" || die "release.json 缺 infra.relay / build.repos['infra.relay']"
    DOCKER_CLI_REF="$(release_sidecar_ref dockerCli)" || die "release.json 缺 infra.dockerCli / build.repos['infra.dockerCli']"
    info "release.json：egress=${EGRESS_REF}（host 管理，模板不创建）"
    info "release.json：relay=${RELAY_REF}  docker-cli=${DOCKER_CLI_REF}"
  else
    info "没有 release.json —— 退回 v1 侧车（node + 脚本挂载；阶段 e 前可用）"
  fi

  # docker CLI 侧车：后端自检按**容器名**认得它
  if [ -n "$DOCKER_CLI_REF" ]; then
    if running "$C_DOCKER_CLI" && [ "$(container_image_ref "$C_DOCKER_CLI")" = "$DOCKER_CLI_REF" ] && [ "$force" -eq 0 ]; then
      ok 'docker-cli 侧车已在运行（digest 一致）'
    else
      drop "$C_DOCKER_CLI"
      ensure_image "$DOCKER_CLI_REF"
      docker run -d --name "$C_DOCKER_CLI" --restart unless-stopped --network none \
        -v doubulea-docker-bin:/opt/bin -v doubulea-docker-buildx:/opt/plugins \
        --entrypoint /bin/sh "$DOCKER_CLI_REF" -lc '
          mkdir -p /opt/bin /opt/plugins
          cp /usr/local/bin/docker /opt/bin/docker && chmod 0755 /opt/bin/docker
          if [ -f /usr/local/libexec/docker/cli-plugins/docker-buildx ]; then
            cp /usr/local/libexec/docker/cli-plugins/docker-buildx /opt/plugins/docker-buildx && chmod 0755 /opt/plugins/docker-buildx
          fi
          exec sleep infinity' >/dev/null || die "侧车起不来（docker logs ${C_DOCKER_CLI}）"
      wait_up "$C_DOCKER_CLI" 60
      ok 'docker-cli 侧车已启动（按 release digest）'
    fi
  elif ! running "$C_DOCKER_CLI"; then
    drop "$C_DOCKER_CLI"
    docker run -d --name "$C_DOCKER_CLI" --restart unless-stopped --network none \
      -v doubulea-docker-bin:/opt/bin -v doubulea-docker-buildx:/opt/plugins \
      --entrypoint /bin/sh docker:27-cli -lc '
        mkdir -p /opt/bin /opt/plugins /usr/local/libexec/docker/cli-plugins
        cp /usr/local/bin/docker /opt/bin/docker && chmod 0755 /opt/bin/docker
        if [ -f /usr/local/libexec/docker/cli-plugins/docker-buildx ]; then
          cp /usr/local/libexec/docker/cli-plugins/docker-buildx /opt/plugins/docker-buildx && chmod 0755 /opt/plugins/docker-buildx
        fi
        exec sleep infinity' >/dev/null || die "侧车起不来（docker logs ${C_DOCKER_CLI}）"
    ok 'docker-cli 侧车已启动'
  else
    ok 'docker-cli 侧车已在运行'
  fi

  # egress：网是**后端**建的 ⇒ 必须等它出现（见 listener.ts）
  for i in $(seq 1 60); do
    [ "$(docker network inspect -f '{{.Name}}' doubulea-sandbox 2>/dev/null)" = 'doubulea-sandbox' ] && break
    sleep 2
  done
  [ "$(docker network inspect -f '{{.Name}}' doubulea-sandbox 2>/dev/null)" = 'doubulea-sandbox' ] \
    || die '找不到 doubulea-sandbox 网（后端没建出来？docker logs doubulea-backend）'

  if [ -n "$EGRESS_REF" ]; then
    # b-8 边界：egress 由 **host** 按 digest 起停（两条腿 / 策略文件 / label 身份都在 host 侧），
    # 部署模板只保证沙箱网存在，不在这里建同名容器（否则 host 与模板会互相删）。
    ok "egress 归 host 管理（${EGRESS_REF}）"
  elif ! running "$C_EGRESS"; then
    drop "$C_EGRESS"
    docker run -d --name "$C_EGRESS" --restart unless-stopped \
      --network doubulea-sandbox \
      -v "$DOCKER_DIR/egress-proxy.mjs:/app/egress-proxy.mjs:ro" \
      -e EGRESS_PORT=3128 -e EGRESS_LISTEN_HOST=0.0.0.0 -e EGRESS_ALLOW='*' \
      --entrypoint node node:22-bookworm-slim /app/egress-proxy.mjs >/dev/null \
      || die "egress 起不来（docker logs ${C_EGRESS}）"
    # 两条腿：沙箱网 + 默认 bridge（代理自己还要出公网）
    docker network connect bridge "$C_EGRESS" >/dev/null 2>&1 || true
    ok 'egress 已启动（3128，已接沙箱网 + 出网）'
  else
    ok 'egress 已在运行'
    docker network connect doubulea-sandbox "$C_EGRESS" >/dev/null 2>&1 || true
  fi

  # relay：后端与 Docker 不同宿主时（macOS / Windows）需要；Linux 原生也拉起无害
  if [ -n "$RELAY_REF" ]; then
    if running "$C_RELAY" && [ "$(container_image_ref "$C_RELAY")" = "$RELAY_REF" ] && [ "$force" -eq 0 ]; then
      ok 'sandbox-relay 已在运行（digest 一致）'
      docker network connect doubulea-sandbox "$C_RELAY" >/dev/null 2>&1 || true
    else
      drop "$C_RELAY"
      ensure_image "$RELAY_REF"
      docker network connect bridge "$C_BACKEND" >/dev/null 2>&1 || true
      docker network connect doubulea-sandbox "$C_BACKEND" >/dev/null 2>&1 || true
      docker run -d --name "$C_RELAY" --restart unless-stopped \
        --network bridge --add-host host.docker.internal:host-gateway \
        -e RELAY_LISTEN_PORT="${SANDBOX_CALLBACK_PORT:-13001}" \
        -e RELAY_TARGET_HOST=host.docker.internal \
        -e RELAY_TARGET_PORT="${RELAY_TARGET_PORT:-${SANDBOX_HOST_PORT:-7300}}" \
        "$RELAY_REF" >/dev/null \
        || die "relay 起不来（docker logs ${C_RELAY}）"
      docker network connect doubulea-sandbox "$C_RELAY" >/dev/null 2>&1 || true
      wait_up "$C_RELAY" 60
      ok 'sandbox-relay 已启动（按 release digest）'
    fi
  elif ! running "$C_RELAY"; then
    drop "$C_RELAY"
    docker network connect bridge "$C_BACKEND" >/dev/null 2>&1 || true
    docker network connect doubulea-sandbox "$C_BACKEND" >/dev/null 2>&1 || true
    docker run -d --name "$C_RELAY" --restart unless-stopped \
      --network bridge --add-host host.docker.internal:host-gateway \
      -v "$DOCKER_DIR/sandbox-relay.mjs:/app/sandbox-relay.mjs:ro" \
      -e RELAY_LISTEN_PORT="${SANDBOX_CALLBACK_PORT:-13001}" \
      -e RELAY_TARGET_HOST=host.docker.internal \
      -e RELAY_TARGET_PORT="${RELAY_TARGET_PORT:-${SANDBOX_HOST_PORT:-7300}}" \
      --entrypoint node node:22-bookworm-slim /app/sandbox-relay.mjs >/dev/null \
      || die "relay 起不来（docker logs ${C_RELAY}）"
    docker network connect doubulea-sandbox "$C_RELAY" >/dev/null 2>&1 || true
    ok 'sandbox-relay 已启动（13001）'
  else
    ok 'sandbox-relay 已在运行'
    docker network connect doubulea-sandbox "$C_RELAY" >/dev/null 2>&1 || true
  fi
else
  step '沙箱'
  info "非沙箱宿主 — 跳过侧车/egress/relay"
fi

# ── 网关 + 前端（MODE=all）──────────────────────────────────────────────
if [ "$MODE" = 'all' ]; then
  step '网关'
  role_docker_args gateway "$IMG_GATEWAY"
  up_if_needed "$C_GATEWAY" "${ROLE_ARGS[@]}"
  wait_up "$C_GATEWAY" 120
  ok "网关 http://127.0.0.1:${GATEWAY_PORT}/router/health"

  step '前端'
  role_docker_args frontend "$IMG_FRONTEND"
  up_if_needed "$C_FRONTEND" "${ROLE_ARGS[@]}"
  wait_up "$C_FRONTEND" 90
fi

# ── 汇总 ──────────────────────────────────────────────────────────────
step '就绪'
if [ "$MODE" = 'all' ]; then
  printf '  浏览器      %shttp://%s:%s%s\n' "$C_OK" "$INSTANCE_IP" "$FRONTEND_PORT" "$C_X"
fi
printf '  后端健康    http://127.0.0.1:%s/health\n' "$BACKEND_PORT"
if [ "$MODE" = 'all' ]; then
  printf '  网关健康    http://127.0.0.1:%s/router/health\n' "$GATEWAY_PORT"
  printf '  控制台      http://%s:%s（MinIO）\n' "$INSTANCE_IP" "$MINIO_CONSOLE_PORT"
  printf '  账号        %s / %s（初始密码见 .generated/seed.log）\n' "${SEED_ADMIN_USERNAME:-admin}" "${SEED_MEMBER_USERNAME:-member}"
fi
printf '\n  下一步：新建一个 Code 会话发句话（首次会拉沙箱镜像，1-2 分钟）\n'
printf '  看日志：docker logs -f %s\n' "$C_BACKEND"
printf '  状态：  bash scripts/status.sh    停止：bash scripts/down.sh\n\n'

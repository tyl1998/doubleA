# ═══════════════════════════════════════════════════════════════════════
# doubulea-sandbox-builder —— **运行时构建面**镜像（P1-25c-1）
#
# 依据：`docs/子方案/沙箱制品与部署解耦.md` §7.1（为什么需要 builder）/ §7.2（流程）/
#      §7.3（构建 API：签名 / 幂等 / 串行 / manifest list）/ §12（高权限入口）。
#
# 【这个镜像里有什么、没有什么 —— 两条都是硬约束】
#   有：Build API（签名 + 重放）/ 有限并发队列 / docker CLI + buildx / **runtime 构建上下文**
#       （`/opt/doubulea/runtime`：Dockerfile + install-*.sh + selfcheck.sh）；
#   **没有**：backend / frontend / Prisma / PG 客户端 / sandbox-host 的容器生命周期代码。
#   节点只 pull；构建只在这里发生（设计稿 §7.1）。
#
# 【运行形态】
#   · 挂 `/var/run/docker.sock`（DooD）与 docker 凭据目录（`DOCKER_CONFIG`）；**不把凭据写进镜像**；
#   · 出网只用于 apt / pypi / npm / 语言发行站与 registry（包源白名单由网络层负责）；
#   · 资源 / 磁盘配额与镜像清理由部署方限制（§12「builder 是高权限入口」）。
#
# 【构建】唯一入口 `pnpm release:build -- --only sandboxBuilder`；不要手敲 `docker build` 后
#   声称已发布 —— 全链路只认 `release.json` 的 top digest。
# ═══════════════════════════════════════════════════════════════════════

ARG NODE_IMAGE=node:22-bookworm-slim
# buildx 是"一次 push manifest list"的唯一实现（§7.3）。固定一个版本镜像，不用 `latest`：
# buildx 的 CLI 参数（`--metadata-file` / `--platform` 多值）与 top digest 语义不能被静默换掉。
ARG BUILDX_IMAGE=docker/buildx-bin:v0.17.1

# ── ① 构建层：shared + sandbox-builder 两个包的产物 ──────────────────────
FROM ${NODE_IMAGE} AS build
ARG PNPM_VERSION=12.4.2
WORKDIR /app
# ★ P1-25e 验收：镜像构建不带仓库的 `.npmrc`（只拷清单）⇒ pnpm 会直连 npm 官方源。本机容器到
#   registry.npmjs.org 只有几十 KB/s（P0-3-1：apt 明文 HTTP 正常、只有 npmjs 被拦），装依赖要挂十几分钟。
#   ⇒ registry 做成构建参数（默认官方源；本机/内网构建传 `--build-arg NPM_REGISTRY=...`）。
#   ⚠️ **必须写成用户级 npmrc**：npm / pnpm / corepack 三者都读它（把 fetch 超时压短：源不通 1~3 分钟失败，不静默挂）。
#   ⚠️ **必须在 `corepack prepare` 之前**：`corepack prepare` 下载 pnpm 本体时读的就是这份 npmrc；
#      写在它之后的话，冷缓存构建（corepack 层没命中）仍会去 registry.npmjs.org（2026-11-27 修正）。
ARG NPM_REGISTRY=https://registry.npmjs.org
ENV NPM_CONFIG_USERCONFIG=/root/.npmrc
# 用转义换行写三行：`printf` 不会把参数里的 `\n` 解释成换行（shell 引号里是字面量）
RUN printf 'registry=%s\nfetch-timeout=90000\nfetch-retries=2\n' "$NPM_REGISTRY" >/root/.npmrc \
 && test "$(npm config get registry)" = "$NPM_REGISTRY"
RUN corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY shared/package.json shared/package.json
COPY sandbox-builder/package.json sandbox-builder/package.json
RUN pnpm install --frozen-lockfile --ignore-scripts --filter @doubulea/sandbox-builder...
COPY tsconfig.base.json ./
COPY shared ./shared
COPY sandbox-builder ./sandbox-builder
RUN pnpm --filter @doubulea/shared build
RUN pnpm --filter @doubulea/sandbox-builder build
RUN find shared/dist sandbox-builder/dist -name '*.d.ts' -o -name '*.d.ts.map' -o -name '*.js.map' | xargs -r rm -f

# ── ② buildx 插件（独立 stage：只在运行层落两个文件）────────────────────
FROM ${BUILDX_IMAGE} AS buildx

# ── ③ 运行层 ────────────────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS runtime

ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    NODE_OPTIONS=--enable-source-maps \
    SANDBOX_BUILDER_RUNTIME_CONTEXT=/opt/doubulea/runtime
WORKDIR /app

# tini：`docker stop` 的 SIGTERM 直达 node ⇒ 取消在跑的构建并退干净；
# ca-certificates：registry / 包源 TLS；docker.io：连宿主 daemon 的 CLI（不含 daemon）。
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini ca-certificates docker.io \
 && rm -rf /var/lib/apt/lists/* \
 && docker --version

# buildx 插件（多平台 manifest list 的 `--platform` / `--metadata-file` 都靠它）。
RUN install -d /usr/libexec/docker/cli-plugins
COPY --from=buildx /buildx /usr/libexec/docker/cli-plugins/docker-buildx
RUN chmod 0755 /usr/libexec/docker/cli-plugins/docker-buildx && docker buildx version

# 非 root（uid/gid 10001，与 host / 沙箱镜像同号）；docker.sock 的访问由部署方把用户加进 `docker` 组。
RUN groupadd --gid 10001 doubulea \
 && useradd --uid 10001 --gid 10001 --create-home --shell /usr/sbin/nologin doubulea

# 运行期依赖：pino 闭包 + zod（与 host 镜像同一份清单；shared 是 workspace 包，运行期解析这一份）。
COPY --from=build --chown=doubulea:doubulea /app/node_modules/@pinojs/redact ./node_modules/@pinojs/redact
COPY --from=build --chown=doubulea:doubulea /app/node_modules/atomic-sleep ./node_modules/atomic-sleep
COPY --from=build --chown=doubulea:doubulea /app/node_modules/fast-safe-stringify ./node_modules/fast-safe-stringify
COPY --from=build --chown=doubulea:doubulea /app/node_modules/on-exit-leak-free ./node_modules/on-exit-leak-free
COPY --from=build --chown=doubulea:doubulea /app/node_modules/pino ./node_modules/pino
COPY --from=build --chown=doubulea:doubulea /app/node_modules/pino-abstract-transport ./node_modules/pino-abstract-transport
COPY --from=build --chown=doubulea:doubulea /app/node_modules/pino-std-serializers ./node_modules/pino-std-serializers
COPY --from=build --chown=doubulea:doubulea /app/node_modules/process-warning ./node_modules/process-warning
COPY --from=build --chown=doubulea:doubulea /app/node_modules/quick-format-unescaped ./node_modules/quick-format-unescaped
COPY --from=build --chown=doubulea:doubulea /app/node_modules/real-require ./node_modules/real-require
COPY --from=build --chown=doubulea:doubulea /app/node_modules/safe-stable-stringify ./node_modules/safe-stable-stringify
COPY --from=build --chown=doubulea:doubulea /app/node_modules/sonic-boom ./node_modules/sonic-boom
COPY --from=build --chown=doubulea:doubulea /app/node_modules/split2 ./node_modules/split2
COPY --from=build --chown=doubulea:doubulea /app/node_modules/thread-stream ./node_modules/thread-stream
COPY --from=build --chown=doubulea:doubulea /app/node_modules/zod ./node_modules/zod

COPY --from=build --chown=doubulea:doubulea /app/shared/dist ./shared/dist
COPY --from=build --chown=doubulea:doubulea /app/sandbox-builder/dist ./sandbox-builder/dist
COPY --chown=doubulea:doubulea package.json ./
COPY --chown=doubulea:doubulea shared/package.json ./shared/package.json
COPY --chown=doubulea:doubulea sandbox-builder/package.json ./sandbox-builder/package.json
# `COPY --from` 不跟随 workspace 软链 ⇒ 显式重建（同 host / backend 镜像的实测坑）。
RUN mkdir -p node_modules/@doubulea \
 && ln -sfn ../../shared node_modules/@doubulea/shared \
 && test -f node_modules/@doubulea/shared/dist/index.js \
 && test -f node_modules/@doubulea/shared/dist/buildApi.js

# runtime 构建上下文（Dockerfile / install-*.sh / selfcheck.sh / apt-source.sh）。
# ⚠️ 这几份是**构建输入**，不是运行期工具；builder 只把它们当 `docker buildx` 的 context 用。
COPY --chown=doubulea:doubulea infra/sandbox/runtime /opt/doubulea/runtime

# 状态根（metadata 临时文件由 tmpdir 用，这里只留一个可写目录给未来日志 / 缓存）
RUN install -d -o doubulea -g doubulea -m 0755 /var/lib/doubulea-builder

# 冒烟：只 import 模块图（不起服务、不连 docker）。
RUN node -e "Promise.all([import('/app/sandbox-builder/dist/sandbox-builder/src/server.js'), import('/app/sandbox-builder/dist/sandbox-builder/src/config.js')]).then(() => console.log('import graph OK'))"

USER doubulea
EXPOSE 7400
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "/app/sandbox-builder/dist/sandbox-builder/src/main.js"]
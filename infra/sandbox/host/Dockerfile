# syntax=docker/dockerfile:1
# ═══════════════════════════════════════════════════════════════════════
# doubulea-sandbox-host —— **沙箱执行面**镜像（P1-25b-2）
#
# 依据：`docs/子方案/沙箱制品与部署解耦.md` §3.1（角色）/ §3.2（职责边界）/ §5.1（制品：`sandbox-host`
#      = node-agent，**不含** egress / relay 脚本）/ §六（代码分层）。
#
# 【这个镜像里有什么、没有什么 —— 两条都是硬约束（§3.2）】
#   有：Host API（签名 + 重放）/ 制品 pull 与 `docker cp` 物化 / 冷启动注册；
#   **没有**：Prisma / PG 客户端 / backend 的任何 import / 任何构建能力（v2 禁止 host 本地构建，
#   制品只从 registry 按 digest 拉 —— 所以本镜像里**不拷** `infra/sandbox/**` 构建上下文）。
#
# 【为什么运行层要带 docker CLI】
#   host 是**唯一**执行 `docker pull` / `docker cp` 的地方（§3.3）。b-2 用 CLI（`docker create|cp`），
#   b-3 的生命周期可以换成 socket 客户端，但 registry 凭据（`--password-stdin`）与 buildx 的
#   `imagetools` 仍以 CLI 为参考实现 ⇒ 这个包留着不会白搭。
#
# 【构建】唯一入口 `pnpm release:build -- --only sandboxHost`（`release/release-build.mjs` + `release/bake.hcl`
#   的 `sandboxHost` target）：buildx 一次 push manifest list，digest 回写 `release.json`。
#   ⚠️ 不要手敲 `docker build -t …` 后声称已发布 —— 全链路只认 `release.json` 的 top digest。
#
# 【运行形态】
#   · 挂 `/var/run/docker.sock`（宿主 daemon，DooD）与 `{WORKSPACE_ROOT}`；
#   · `network_mode: host` 不是必须（Host API 只对控制面开放），但 registry 直连需要出网；
#   · 只读挂 `release.json` 与信任根公钥；签名密钥由部署方按 host 下发（§9）。
# ═══════════════════════════════════════════════════════════════════════

ARG NODE_IMAGE=node:22-bookworm-slim

# ── ① 构建层：shared + sandbox-host 两个包的产物 ────────────────────────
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
# 先只拷清单：依赖没变时命中这一层缓存
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY shared/package.json shared/package.json
COPY sandbox-host/package.json sandbox-host/package.json

# `--ignore-scripts`：本镜像不需要任何 postinstall（esbuild / prisma / bcrypt 都不在这里）
RUN pnpm install --frozen-lockfile --ignore-scripts --filter @doubulea/sandbox-host...
COPY tsconfig.base.json ./
COPY shared ./shared
COPY sandbox-host ./sandbox-host
RUN pnpm --filter @doubulea/shared build
RUN pnpm --filter @doubulea/sandbox-host build
# tsc 的声明 / sourcemap 对运行没意义（`--enable-source-maps` 只对带内联映射的代码有意义）
RUN find shared/dist sandbox-host/dist -name '*.d.ts' -o -name '*.d.ts.map' -o -name '*.js.map' | xargs -r rm -f

# ── ② 运行层 ────────────────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS runtime

ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    NODE_OPTIONS=--enable-source-maps
WORKDIR /app

# Node 直接作 PID 1（**不套 tini**，见文件尾的说明：SIGTERM 必须直达 node 的优雅停机）；
# ca-certificates 给 registry 的 TLS 用；docker-cli 是 §3.3 的 pull / cp 通道。
# ⚠️ Debian 的 `docker.io` 包提供 `docker` CLI（不含 daemon —— 我们连宿主 socket）。
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates docker.io \
 && rm -rf /var/lib/apt/lists/* \
 && docker --version

# 非 root（uid/gid 10001，与沙箱镜像里的 `agent` 同号 ⇒ 物化目录与 workspace 的属主不必来回变）
# ⚠️ 但 docker.sock 通常是 root:docker ⇒ 部署方要把运行用户加进 `docker` 组（见 deploy 模板），
#    而不是把本镜像跑成 root。
RUN groupadd --gid 10001 doubulea \
 && useradd --uid 10001 --gid 10001 --create-home --shell /usr/sbin/nologin doubulea

# 依赖：只拷本包真正 import 的运行期闭包（同 gateway 镜像的口径：整包 node_modules 会让镜像多几百 MB）。
#   pino 的闭包（pino 10）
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
# zod（`shared` 与 host 的 schema 都靠它；`shared` 是 workspace 包，运行期同样解析这一份）
COPY --from=build --chown=doubulea:doubulea /app/node_modules/zod ./node_modules/zod
# minio（P1-25d-2 冷备）：与 backend 同一版本；显式拷闭包（同 pino 的口径，避免整包 node_modules）
COPY --from=build --chown=doubulea:doubulea /app/node_modules/minio ./node_modules/minio
COPY --from=build --chown=doubulea:doubulea /app/node_modules/@nodable ./node_modules/@nodable
COPY --from=build --chown=doubulea:doubulea /app/node_modules/anynum ./node_modules/anynum
COPY --from=build --chown=doubulea:doubulea /app/node_modules/async ./node_modules/async
COPY --from=build --chown=doubulea:doubulea /app/node_modules/block-stream2 ./node_modules/block-stream2
COPY --from=build --chown=doubulea:doubulea /app/node_modules/browser-or-node ./node_modules/browser-or-node
COPY --from=build --chown=doubulea:doubulea /app/node_modules/buffer-crc32 ./node_modules/buffer-crc32
COPY --from=build --chown=doubulea:doubulea /app/node_modules/decode-uri-component ./node_modules/decode-uri-component
COPY --from=build --chown=doubulea:doubulea /app/node_modules/eventemitter3 ./node_modules/eventemitter3
COPY --from=build --chown=doubulea:doubulea /app/node_modules/fast-xml-builder ./node_modules/fast-xml-builder
COPY --from=build --chown=doubulea:doubulea /app/node_modules/fast-xml-parser ./node_modules/fast-xml-parser
COPY --from=build --chown=doubulea:doubulea /app/node_modules/filter-obj ./node_modules/filter-obj
COPY --from=build --chown=doubulea:doubulea /app/node_modules/inherits ./node_modules/inherits
COPY --from=build --chown=doubulea:doubulea /app/node_modules/ipaddr.js ./node_modules/ipaddr.js
COPY --from=build --chown=doubulea:doubulea /app/node_modules/is-unsafe ./node_modules/is-unsafe
COPY --from=build --chown=doubulea:doubulea /app/node_modules/lodash ./node_modules/lodash
COPY --from=build --chown=doubulea:doubulea /app/node_modules/mime-db ./node_modules/mime-db
COPY --from=build --chown=doubulea:doubulea /app/node_modules/mime-types ./node_modules/mime-types
COPY --from=build --chown=doubulea:doubulea /app/node_modules/path-expression-matcher ./node_modules/path-expression-matcher
COPY --from=build --chown=doubulea:doubulea /app/node_modules/query-string ./node_modules/query-string
COPY --from=build --chown=doubulea:doubulea /app/node_modules/readable-stream ./node_modules/readable-stream
COPY --from=build --chown=doubulea:doubulea /app/node_modules/safe-buffer ./node_modules/safe-buffer
COPY --from=build --chown=doubulea:doubulea /app/node_modules/sax ./node_modules/sax
COPY --from=build --chown=doubulea:doubulea /app/node_modules/split-on-first ./node_modules/split-on-first
COPY --from=build --chown=doubulea:doubulea /app/node_modules/stream-chain ./node_modules/stream-chain
COPY --from=build --chown=doubulea:doubulea /app/node_modules/stream-json ./node_modules/stream-json
COPY --from=build --chown=doubulea:doubulea /app/node_modules/strict-uri-encode ./node_modules/strict-uri-encode
COPY --from=build --chown=doubulea:doubulea /app/node_modules/string_decoder ./node_modules/string_decoder
COPY --from=build --chown=doubulea:doubulea /app/node_modules/strnum ./node_modules/strnum
COPY --from=build --chown=doubulea:doubulea /app/node_modules/through2 ./node_modules/through2
COPY --from=build --chown=doubulea:doubulea /app/node_modules/util-deprecate ./node_modules/util-deprecate
COPY --from=build --chown=doubulea:doubulea /app/node_modules/xml-naming ./node_modules/xml-naming
COPY --from=build --chown=doubulea:doubulea /app/node_modules/xml2js ./node_modules/xml2js
COPY --from=build --chown=doubulea:doubulea /app/node_modules/xmlbuilder ./node_modules/xmlbuilder

COPY --from=build --chown=doubulea:doubulea /app/shared/dist ./shared/dist
COPY --from=build --chown=doubulea:doubulea /app/sandbox-host/dist ./sandbox-host/dist
COPY --chown=doubulea:doubulea package.json ./
COPY --chown=doubulea:doubulea shared/package.json ./shared/package.json
COPY --chown=doubulea:doubulea sandbox-host/package.json ./sandbox-host/package.json
# ★ workspace 包 `@doubulea/shared` 在 node_modules 里是软链（`@doubulea/shared -> ../../shared`）；
#   `COPY --from` **不跟随软链** ⇒ 必须显式重建（同 backend 镜像的文件头，那是一条实测过的坑：
#   不建链接的症状是运行期 `ERR_MODULE_NOT_FOUND: Cannot find package '@doubulea/shared'`）。
RUN mkdir -p node_modules/@doubulea \
 && ln -sfn ../../shared node_modules/@doubulea/shared \
 && test -f node_modules/@doubulea/shared/dist/index.js \
 && test -f node_modules/@doubulea/shared/dist/hostSigning.js
# 冒烟：只 import 模块图（**不**起服务、不连 docker）—— 起不来说明缺依赖，构建期红掉比部署后红掉便宜。
# ⚠️ 只 import `server.ts` 与 `bootstrap.ts`（`main.ts` 在 import 时就会 `main()`，不能这样探）。
RUN node -e "Promise.all([import('/app/sandbox-host/dist/sandbox-host/src/server.js'), import('/app/sandbox-host/dist/sandbox-host/src/bootstrap.js')]).then(() => console.log('import graph OK'))"

# 制品物化根（toolbox / agent 的 `{root}/{hex}`）与 workspace 字节根（`{root}/{conversationId}`，P1-25d-1）；
# 与 `SANDBOX_HOST_STATE_ROOT` 的缺省一致。多机部署时 workspace 根通常是宿主 bind mount 覆盖这里。
RUN install -d -o doubulea -g doubulea -m 0755 /var/lib/doubulea/toolbox /var/lib/doubulea/agent /var/lib/doubulea/workspaces

USER doubulea
EXPOSE 7300
# ⚠️ **不套 tini**（P1-25e 验收发现）：`tini` 只做信号转发 / 回收僵尸，而 Node 自己要负责
#   `SIGTERM` 优雅停机（flush 冷备 + 按归属删 `sandbox:host`）—— 套一层时 docker 的 stop 信号由
#   tini 吃掉，容器日志说"healthy"、`/proc/1` 却停在 `do_sigtimedwait`，排查成本极高。
#   Node 作为 PID 1 能直接收 `SIGTERM`（`main.ts` 里装了 handler），也没有需要回收的子进程。
# ⚠️ 绝对路径（compose 覆盖 command 时没有 WORKDIR 语义）
CMD ["node", "/app/sandbox-host/dist/sandbox-host/src/main.js"]

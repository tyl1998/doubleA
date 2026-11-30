# syntax=docker/dockerfile:1
# ═══════════════════════════════════════════════════════════════════════
# doubulea-router —— **业务后端 + 路由网关**共用的平台镜像（P1-14 · R1）
#
# 依据：`docs/子方案/沙箱多机部署.md` §八 1（后端容器硬约束）/ §八 2（每台机器上跑什么）/ §八 4（网关）。
#
# 【为什么一个镜像两个角色】
#   后端与网关共享 `node_modules`（几 GB）与 `dist`，拆两个镜像只会让"改一行转到另一个角色"
#   变成两条构建链路。角色是**启动命令 + 一个 env**（`DOUBULEA_SANDBOX_ROLE`，见
#   `backend/src/sandbox/roleOverride.ts`）：
#     · 后端（每台容器宿主一个）：CMD 用默认值          → `node dist/backend/src/index.js`
#     · 网关（一个或 ≥2 副本）：CMD 覆盖成              → `node dist/backend/src/router/main.js`
#
# 【构建】唯一入口 `pnpm router:build`（`infra/scripts/router-image.mjs`）——
#   版本 tag 只从 `infra/sandbox/versions.mjs` 读，避免"改一处漏两处"（同沙箱镜像的纪律）。
#   ⚠️ 构建上下文是**仓库根**（要 `pnpm-lock.yaml` / 三包源码）；`.dockerignore` 在根目录，
#      它把 `node_modules` / `dist` / `infra/.env` 全部排除 —— 镜像里**不允许有任何本机 .env**。
#
# 【运行形态（部署约束，代码层只能告警）】
#   · `network_mode: host`：listener 绑回环，容器流量由 host 中转（控制面不再直连沙箱 bridge）；
#   · **不挂 `/var/run/docker.sock`**：v2 的容器动作全部经 `sandbox-host` 签名 API；
#   · 网关容器同样不挂 docker.sock、不设 `SANDBOX_INSTANCE_ID`（否则会抢实例名）。
# ═══════════════════════════════════════════════════════════════════════

ARG NODE_IMAGE=node:22-bookworm-slim

# ── ① 依赖层：只装 workspace 的依赖（改了源码不重装依赖）─────────────
FROM ${NODE_IMAGE} AS deps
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
# pnpm 走 corepack（与仓库 `packageManager` 同版本 ⇒ lockfile 语义一致）
RUN corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate
# 先只拷清单：`--frozen-lockfile` 在依赖没变时能命中这一层缓存
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY shared/package.json shared/package.json
COPY backend/package.json backend/package.json
COPY frontend/package.json frontend/package.json
# ★ P1-25b-2 起 workspace 里还有 `sandbox-host`（执行面，独立镜像）。它的清单**必须**拷进来，
#   否则 `--frozen-lockfile` 会因为 lockfile 里出现了 workspace 里没有的包而报
#   `ERR_PNPM_OUTDATED_LOCKFILE`（清单缺一份 ≠ 依赖变了）。本镜像只装它的依赖、不构建它。
COPY sandbox-host/package.json sandbox-host/package.json
# ★ P1-25c-1：workspace 再增 `sandbox-builder`（构建面，独立镜像）。同一条纪律：清单必须拷进来，
#   否则 `--frozen-lockfile` 报 `ERR_PNPM_OUTDATED_LOCKFILE`。本镜像只装依赖、不构建它。
COPY sandbox-builder/package.json sandbox-builder/package.json

# ⚠️ `--ignore-scripts`：pnpm 10+ 默认拦 postinstall；本镜像**不需要** esbuild 的平台二进制
#    （构建产物是 tsc 出的 JS，前端是 Vite 的静态包，都已在构建期完成）。prisma / bcrypt 的运行期
#    二进制由各自包自带的预编译文件提供（bcrypt 的 `node-gyp-build` 在装包时就已解析）。
# ⚠️ 上面那组 ARG 是 'deps' 的缓存边界：换源会重建这一层（依赖不变时只命中缓存）
RUN pnpm install --frozen-lockfile --ignore-scripts

# ── ② 构建层：shared → backend → frontend（三包一次产出 dist）─────────
FROM deps AS build
WORKDIR /app
COPY tsconfig.base.json ./
COPY shared ./shared
COPY backend ./backend
COPY frontend ./frontend
# prisma generate 需要 schema（`backend/prisma` 已在上一行随 backend 拷入）；生成到 `backend/generated`
# ⚠️ **不能** `pnpm -r build`：workspace 里还有 `sandbox-host` / `sandbox-builder`（P1-25b-2 / c-1），
#    本镜像只拷了 shared/backend/frontend ⇒ 递归构建会以 `TS5058: tsconfig.json 不存在` 失败。
#    这两个包各有自己的镜像（`infra/sandbox/{host,builder}/Dockerfile`），本镜像只装依赖、不构建它们。
# ⚠️ Vite 打包 frontend 在默认 ~2GB 堆上会 OOM（2026-11-25 实测 `Reached heap limit`）；
#    backend tsc 与 frontend 并行跑还会叠加峰值 ⇒ 串行 + 4GB 堆。
RUN NODE_OPTIONS=--max-old-space-size=4096 pnpm --workspace-concurrency=1 --filter @doubulea/shared --filter @doubulea/backend --filter @doubulea/frontend run build
# 只留运行期产物（tsc 的声明/映射文件对运行没意义，删掉省几十 MB）
RUN find shared/dist backend/dist -name '*.d.ts' -o -name '*.d.ts.map' -o -name '*.js.map' | xargs -r rm -f

# ── ③ 运行层 ────────────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS runtime
ARG PNPM_VERSION=12.4.2
# ⚠️ `TZ` 与宿主一致：时区问题（Prisma `timestamptz` 偏移，见 `06` §七 8）与本机同口径，
#    不要在镜像里悄悄改成 UTC —— 那会让"本机行为"与"容器行为"分叉。
ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    NODE_OPTIONS=--enable-source-maps
WORKDIR /app
# tini 做 PID 1：`docker stop` 的 SIGTERM 能直达 node（本项目有优雅退出流程，见 `backend/src/index.ts`）
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini ca-certificates \
 && rm -rf /var/lib/apt/lists/*
# 非 root 运行；uid/gid 固定 10001（与沙箱镜像里的 `agent` 用户同号，避免卷属主来回变）
RUN groupadd --gid 10001 doubulea \
 && useradd --uid 10001 --gid 10001 --create-home --shell /usr/sbin/nologin doubulea
# ★ 运行层也要装 pnpm：这里同样在 corepack 之前写 npmrc（只用于构建期下载 pnpm 本体；
#   不设 ENV，避免把 `/root/.npmrc` 带进以 `doubulea` 用户运行的容器）。
ARG NPM_REGISTRY=https://registry.npmjs.org
RUN printf 'registry=%s\nfetch-timeout=90000\nfetch-retries=2\n' "$NPM_REGISTRY" >/root/.npmrc
RUN corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate

# 依赖与产物：整包拷贝 `node_modules`（hoisted 布局 ⇒ 依赖全在根）
COPY --from=deps --chown=doubulea:doubulea /app/node_modules ./node_modules
COPY --from=build --chown=doubulea:doubulea /app/shared/dist ./shared/dist
# ★ workspace 包 `@doubulea/shared` 在 node_modules 里是一个**软链**（`@doubulea/shared -> ../../shared`）。
#   `COPY --from` **不跟随软链**（Go 的 fs.CopyDir 语义）⇒ 软链指向的目录在镜像里不存在，
#   症状是运行期 `ERR_MODULE_NOT_FOUND: Cannot find package '@doubulea/shared'`（构建期一条错都没有）。
#   ⇒ 这里显式重建同样的链接（必须在 `shared/dist` 拷进来**之后**：链接要能立刻解析到）。
RUN mkdir -p node_modules/@doubulea \
 && ln -sfn ../../shared node_modules/@doubulea/shared \
 && test -f node_modules/@doubulea/shared/dist/index.js
COPY --from=build --chown=doubulea:doubulea /app/backend/dist ./backend/dist
COPY --from=build --chown=doubulea:doubulea /app/backend/generated ./backend/generated
# ★ Prisma 的 **schema / migrations / seed / 配置**也打进镜像（2026-10-20）：
#   在此之前运行层只有生成的 client，建表必须回到源码目录 `pnpm db:deploy` ⇒ 别人拿到镜像**起不来
#   （表都没建）。打进来之后 `doubulea-backend:2` 能自己完成「迁移 → 种子 → 分区续期」，
#   （P1-25e-4 起镜像**不再**携带 `deploy/`；控制面只负责 `prisma migrate deploy` + 启动。）
#   ⚠️ 体积只有几十 KB（迁移 SQL + 两个 ts 文件）；改迁移就要 +1 层版本（infra/sandbox/versions.mjs）。
COPY --from=build --chown=doubulea:doubulea /app/backend/prisma ./backend/prisma
COPY --from=build --chown=doubulea:doubulea /app/backend/prisma.config.ts ./backend/prisma.config.ts
# ⚠️ `prisma.config.ts` 会 `export default` 且 import `prisma/config` ⇒ 只在 `"type": "module"` 的包里
#    才能被加载；镜像根 `package.json` 就是（backend 是 ESM）。`backend/package.json` 同样带 type=module。
# `prisma.config.ts` 用 `prisma` 与 `tsx` 两个 CLI（后者跑 seed）：两者都在根 node_modules（devDeps 也装进镜像）
RUN test -x node_modules/.bin/prisma && test -x node_modules/.bin/tsx \
 && test -f backend/prisma/schema.prisma && test -d backend/prisma/migrations
COPY --from=build --chown=doubulea:doubulea /app/frontend/dist ./frontend/dist
# package.json 只为 `node` 解析 `"type": "module"`（backend 是 ESM）
COPY --chown=doubulea:doubulea package.json ./
COPY --chown=doubulea:doubulea shared/package.json ./shared/package.json
COPY --chown=doubulea:doubulea backend/package.json ./backend/package.json

# Prisma 运行期只需要生成的 client 与 query engine：两者都在根 `node_modules`
# （`node_modules/.prisma` / `@prisma/client`），已随上面的整包拷贝进来 ——— 运行层不再跑 install。
USER doubulea

# 默认角色 = 业务后端；网关容器在 compose 里覆盖 CMD
EXPOSE 3000
ENTRYPOINT ["/usr/bin/tini", "--"]
# ⚠️ 必须写**绝对路径**：compose 的 `command:` 覆盖 CMD 时没有 `WORKDIR` 语义
CMD ["node", "/app/backend/dist/backend/src/index.js"]

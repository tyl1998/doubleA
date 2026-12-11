# infra/scripts 脚本说明

`infra/scripts` 下的运维脚本，按用途分五类。所有脚本都可以**单独执行**，不需要先跑别的。

> 平台差异：`.sh` 用于 Linux / macOS，`.ps1` 用于 Windows（**只写 ASCII**，PowerShell 5.1 按 ANSI 读）。
> Windows 版与 bash 版**行为等价**，参数名用 PowerShell 风格（`-Purge` 而不是 `--purge`）。

---

## 一、镜像构建（4 个）

**v1 迁移窗口 / 单机自检用这组**；v2 生产部署用 `pnpm release:build` 产出的 `release.json` digest + `deploy/scripts/up.sh` 五角色。镜像 tag 与版本号唯一来源是 `infra/sandbox/versions.mjs`，不要手敲 `docker build`。


| 脚本                 | 作用                                                                         | 命令                                  | 产物                                                    |
| ---------------------- | ------------------------------------------------------------------------------ | --------------------------------------- | --------------------------------------------------------- |
| `router-image.mjs`   | 构建**业务后端**镜像（全量依赖 + Prisma）                                    | `pnpm backend:build-image`            | `doubulea-backend:2`（814MB）                           |
| `gateway-image.mjs`  | 构建**路由网关**镜像（只装 fastify / ioredis / zod）                         | `pnpm gateway:build`                  | `doubulea-gateway:2`（273MB）                           |
| `frontend-image.mjs` | 构建**前端**镜像（nginx + 静态产物）                                         | `pnpm frontend:build-image`           | `doubulea-frontend:2`（64MB）                           |
| `gateway-deps.mjs`   | 打印网关的**运行期依赖闭包**（给 `infra/gateway/Dockerfile` 的 COPY 清单用） | `node infra/scripts/gateway-deps.mjs` | stdout                                                  |

> ⚠️ **沙箱制品不在 `infra/scripts` 里**：v2（P1-25e-4）删掉了 `sandbox-build.mjs` 与 v1 的
> `SANDBOX_IMAGE` 路径；base / toolbox / agent / runtime / 三个侧车由 `pnpm release:build`
> （`release/release-build.mjs`）构建并按 digest 写进 `release.json`。层号 tag 已删除（P1-25e-5）。

四个构建脚本都支持同一组参数：

```bash
--no-cache              # 不用 layer cache
--save <out.tar>        # 构建后 docker save（无 registry 时多机分发）
--push                  # 构建后 push（需先 docker login）
--tag <ref>             # 覆盖镜像 tag
--dry-run               # 只打印将执行的 docker 命令
```

`release:build` 另有 `--only <product>` / `--skip-sandbox` / `--previous` / `--dry-run`，详见 `release/release-build.mjs` 文件头。

**多机注意**：必须**一台构建、分发到各台**（`docker save` + `docker load`，或推私有 registry）。
每台各自 build 会产生"同 tag 不同内容"的镜像。

---

## 二、节点部署（`deploy/scripts`，v2 五角色）

v1 的 `infra/scripts/node-up.sh` / `node-up.ps1`（以及"一键初始化 / 节点自举"）已在 P1-25e-4 退役；
新节点走部署包的五个角色（`backend` / `gateway` / `frontend` / `sandbox-host` / `sandbox-builder`）：

| 脚本 | 作用 | 命令 |
|---|---|---|
| `deploy/scripts/up.sh` | 起整套（`MODE`）或只起点名角色 | `bash scripts/up.sh --role sandbox-host` |
| `deploy/scripts/rollout.sh` | 按角色滚动替换（摘流 → pull → 重建 → 健康 → 恢复） | `bash scripts/rollout.sh --role backend --manifest release.json` |
| `deploy/scripts/migrate-v2/migrate.sh` | v1 → v2 一次性迁移（九步） | 见 `deploy/docs/迁移-v1到v2.md` |
| `deploy/scripts/status.sh` / `down.sh` | 查看 / 停止五角色与侧车 | `bash scripts/status.sh` |

角色镜像一律按 `release.json` 的 `{repo}@{digest}` 引用；`sandbox-host` / `sandbox-builder`
**没有 tag 退路**（缺 manifest 就拒绝启动）。命令与验收见 `deploy/docs/rollout.md` 与
`deploy/docs/分角色部署.md`。

---

## 三、沙箱外围（5 个 + 2 个本体）

沙箱容器要出公网、要回调后端，这两条链路各需要一个辅助容器。


| 脚本                    | 作用                                                       | 命令                                          |
| ------------------------- | ------------------------------------------------------------ | ----------------------------------------------- |
| `egress-up.sh`          | 起沙箱出网代理（两条腿：沙箱网 + 公网）                    | `bash infra/scripts/egress-up.sh --allow-all` |
| `egress-down.sh`        | 收掉代理容器                                               | `bash infra/scripts/egress-down.sh`           |
| `relay-up.sh`           | 起容器→后端中转（macOS/Windows 上 Docker 在 VM 里时必需） | `bash infra/scripts/relay-up.sh`              |
| `relay-down.sh`         | 收掉中转                                                   | `bash infra/scripts/relay-down.sh`            |
| `egress-probe.mjs`      | 从**沙箱网络里**验证代理连通（零依赖）                     | `node infra/scripts/egress-probe.mjs <url>`   |
| `egress-proxy.mjs`      | 代理**本体**（零依赖，被 `egress-up.sh` 挂进容器）         | 不直接执行                                    |
| `sandbox-relay.mjs`     | 中转**本体**（零依赖，被 `relay-up.sh` 挂进容器）          | 不直接执行                                    |
| `egress-idle-smoke.mjs` | 冒烟测试：模型端点隧道的空闲上限                           | `pnpm egress:idle-smoke`                      |

> ⚠️ 这两个容器的名字是**固定**的（`doubulea-egress` / `doubulea-sandbox-relay`），
> 后端自检按名字认它们。同一台机器跑多个实例时由**先起的实例**负责，后起的复用。

---

## 四、本地开发（9 个）

日常改代码用这组。**与生产部署无关**。


| 脚本                   | 作用                                            | 命令                                |
| ------------------------ | ------------------------------------------------- | ------------------------------------- |
| `dev-run.sh` / `.ps1`  | 一键起完整开发环境（依赖 + 迁移 + 后端 + 前端） | `pnpm dev` / `pnpm dev:stop`        |
| `dev-stop.sh` / `.ps1` | 收掉 dev-run 起的后台进程                       | `bash infra/scripts/dev-stop.sh`    |
| `dev-up.sh` / `.ps1`   | 只起依赖服务 PG / Redis / MinIO                 | `bash infra/scripts/dev-up.sh`      |
| `dev-down.sh` / `.ps1` | 停依赖服务（**永不删数据卷**）                  | `bash infra/scripts/dev-down.sh`    |
| `infra.mjs`            | 跨平台入口，按当前系统选 `.sh` 或 `.ps1`        | `pnpm infra:up` / `pnpm infra:down` |

---

## 五、自检与杂项（3 个）


| 脚本                       | 作用                                                        | 命令                 |
| ---------------------------- | ------------------------------------------------------------- | ---------------------- |
| `pg-verify.mjs`            | 12 项验收：pgvector + pg_bigm 是否可用                      | `pnpm infra:verify`  |
| `router-compose-check.mjs` | 校验三套 v1 迁移窗口 compose 配置（不需要 daemon）          | `pnpm router:config` |
| `check-batch-marker.mjs`   | 批次标识自检                                                | `pnpm check:batch`   |
| `link-workspace.mjs`       | 补齐 workspace 软链（`pnpm install` 的 postinstall 自动跑） | 不用手动执行         |

---

# 本地开发环境：完整命令

## 首次（一次性）

```bash
# 1. 依赖
git clone <仓库> doubleA && cd doubleA
nvm use 22 || nvm install 22      # 必须 Node 22（Node 20 会在 prisma generate 上崩）
corepack enable && pnpm install
pnpm -r build

# 2. 环境变量
cp infra/.env.example infra/.env
#   必填 CREDENTIAL_MASTER_KEY（生成见下）与 POSTGRES_PASSWORD / S3_SECRET
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"

# 3. 沙箱制品（只有要跑 Code 模式 / taskAgent 才需要）
export SANDBOX_NPM_REGISTRY=https://registry.npmmirror.com   # 内网必须
pnpm release:build -- --release local-1 --registry <registry>
#   产出 release.json（按 digest 引用）；起 sandbox-host 后按 digest 拉取，不再有 SANDBOX_IMAGE / tag
```

## 日常

```bash
pnpm dev
```

它做七件事：起依赖服务 → `db:deploy` + `db:seed` + `db:partitions` → 后端（tsx watch，内网 :13001）→ 路由网关（:13000，`/api` 与 `/health` 都经它）→ 前端（vite，:5174）→ **sandbox-host（:7300，默认启动）** → **sandbox-builder（:7400，默认启动）**。

> P1-25e-4 之后执行面**固定为 host**（`SANDBOX_EXECUTION` / `WORKSPACE_DATA_PLANE` 开关已删除）。`pnpm dev` 默认起 host；不起 host 就没有工作区树、沙箱派活会 502。host 冷启动要能按 digest 拉到制品，见上面第 3 步 `release:build`。


| 地址                          | 用途                                   |
| ------------------------------- | ---------------------------------------- |
| http://localhost:5174         | 前端（改代码热更新）                   |
| http://127.0.0.1:13000        | 路由网关（浏览器 `/api`、`/health` 的入口；`/health` 由网关转发后端，网关自身探活是 `/router/health`） |
| http://127.0.0.1:13001        | 后端内网端口（网关回连它，不直接对浏览器） |
| http://127.0.0.1:7300/host/health | sandbox-host（默认启动；`ready=false` 看 `.dev-logs/host.log`） |
| http://127.0.0.1:7400/builder/capabilities | sandbox-builder（默认启动；需签名调用，`--no-builder` 跳过） |
| http://127.0.0.1:19001        | MinIO 控制台                           |
| `.dev-logs/`                  | 后端 / 网关 / 前端 / host / 数据库日志 |
| `.dev-logs/seed.log`          | 种子账号初始密码（`admin` / `member`） |

常用变体：

```bash
pnpm dev -- --no-infra      # 依赖服务已在跑，跳过
pnpm dev -- --no-db         # 跳过迁移/种子
pnpm dev -- --no-host       # 不起 host（仅当 host 在别的机器上、共享同一 Redis）
pnpm dev -- --no-builder    # 不起 sandbox-builder（:7400 默认启动；只跑执行面时用）
pnpm dev -- --force         # 已在跑就重启
pnpm dev:stop               # 只停后端 + 网关 + 前端 + host + builder
```

## Windows

PowerShell 没有 bash，用对应的 `.ps1`：

```powershell
powershell -ExecutionPolicy Bypass -File infra\scripts\dev-run.ps1
powershell -ExecutionPolicy Bypass -File infra\scripts\dev-stop.ps1
```

## 单独操作

```bash
pnpm infra:up           # 只起 PG / Redis / MinIO
pnpm infra:down         # 停它们（数据卷保留）
pnpm infra:verify       # 验收 pgvector + pg_bigm
pnpm infra:ps           # 看容器状态
pnpm infra:logs         # 跟踪日志

pnpm db:deploy          # 应用迁移
pnpm db:seed            # 种子账号（幂等，不改已有密码）
pnpm db:partitions      # 分区续期
pnpm db:status          # 迁移状态

pnpm verify:chat-sse    # 各项 UI 自检（chat-sse / chat-home / workspace / admin …）
```

## 停止

```bash
pnpm dev:stop                        # 只停应用（依赖服务继续跑）
bash infra/scripts/dev-stop.sh --infra   # 连依赖服务一起停
bash infra/scripts/dev-down.sh           # 停依赖服务（数据卷保留）
```

> ⚠️ `dev-down.sh` **不会删除数据卷**。要清空数据必须手动执行，且不可恢复：
> `docker compose -f infra/docker-compose.yml --env-file infra/.env down -v`

## 常见问题


| 症状                                      | 原因                         | 处理                                                                                                       |
| ------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `ERR_REQUIRE_ESM` on `prisma generate`    | Node 20                      | `nvm use 22`                                                                                               |
| 前端串到 3000 端口的陌生服务              | 忘了 `VITE_DEV_PROXY_TARGET` | 用 `pnpm dev`（会自动传）；验证 `curl --noproxy '*' http://localhost:5174/api/auth/me` 应得本项目 401 信封 |
| 5174 被占                                 | 端口固定不顺延               | 停掉占用方，脚本**不会**自动换端口                                                                         |
| Code 模式报 `EACCES /var/run/docker.sock` | socket gid 不对              | 设 `DOCKER_SOCKET_GID`（取容器视角的 gid）                                                                 |
| 沙箱构建卡在 `npm install` 十几分钟       | 直连 npmjs 被拦              | 设 `SANDBOX_NPM_REGISTRY`                                                                                  |
| `pnpm dev` 起不来                         | 依赖服务端口被占             | 改 `infra/.env` 的端口，别停别人的容器                                                                     |

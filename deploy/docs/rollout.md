# 角色滚动发布（rollout）：backend / gateway / frontend / sandbox-host / sandbox-builder

本页是 **P1-25e-1** 的运维手册。它回答两件事：

1. **五角色怎么按 `release.json` 起**（首次上线 / 换机器）；
2. **怎么逐角色滚动替换**（摘流 → pull → 重建 → 健康 → 恢复），以及失败时怎么回滚。

> ⚠️ `rollout.sh` **只替换已经存在的角色**。它不负责"把 v1 的旧 backend 换成 sandbox-host"——
> 那属于 §10.2 的一次性迁移（停旧执行面 → 起 host）。在迁移未完成的节点上跑
> `--role sandbox-host` 会被**明确拒绝**（旧 backend 仍持有 `docker.sock` / `WORKSPACE_ROOT`）。
> 旧节点先执行 `docs/迁移-v1到v2.md` 的第 3~4 步（`migrate-v2/migrate.sh drain` / `stop-v1`），
> 再 `start-host`。

---

## 一、角色与镜像来源

| 角色 | 容器名（`INSTANCE_ID` = local/a 时） | 镜像来源 | 依赖 |
|---|---|---|---|
| `backend` | `doubulea-backend` | `platform.backend` + `build.repos.backend` | PG / Redis / MinIO |
| `gateway` | `doubulea-gateway` | `platform.gateway` + `build.repos.gateway` | Redis |
| `frontend` | `doubulea-frontend` | `platform.frontend` + `build.repos.frontend` | 网关 |
| `sandbox-host` | `doubulea-sandbox-host` | `platform.sandboxHost` + `build.repos.sandboxHost` | docker.sock / Redis / S3 / registry |
| `sandbox-builder` | `doubulea-sandbox-builder` | `platform.sandboxBuilder` + `build.repos.sandboxBuilder` | docker.sock / buildx / registry 写 |

镜像**一律**是 `{repo}@{digest}`（top digest）。没有 `release.json` 时 backend / gateway / frontend
可退回 `IMAGE_TAG`（迁移窗口），**sandbox-host / sandbox-builder 没有 tag 退路**——没有 manifest 就拒绝启动。

三侧车：

| 侧车 | 谁起 | 来源 |
|---|---|---|
| `egress` | **sandbox-host**（按 digest 起停、两条腿、策略热重载） | `infra.egress` |
| `relay` | 部署模板（`up.sh` / `rollout.sh`） | `infra.relay` |
| `docker-cli` | 部署模板（写入 `doubulea-docker-bin` 卷） | `infra.dockerCli` |

部署模板**不创建 `doubulea-egress`**：那会和 host 互相删。模板只保证沙箱网存在 + relay / docker-cli 按 digest 在跑。

---

## 二、首次起一个角色（迁移之后的"接管点"）

```bash
cd deploy
cp env/deploy.env.example deploy.env
# 按 env/roles/<role>.env.example 把该角色的片段合并进 deploy.env
bash scripts/up.sh --role sandbox-host
bash scripts/up.sh --role sandbox-builder
bash scripts/up.sh --role backend
bash scripts/up.sh --role gateway
bash scripts/up.sh --role frontend
```

`--role` 可重复；`DEPLOY_ROLES=backend,gateway` 等价。**角色模式不碰**基础服务 / 建表 / 种子
（这些由 `MODE=all` 的主节点或运维负责）。`--force` = 已在跑也按当前 manifest 重建。

---

## 三、滚动替换（日常发布）

```bash
# 单角色
bash scripts/rollout.sh --role backend       --manifest release.json
bash scripts/rollout.sh --role gateway       --manifest release.json
bash scripts/rollout.sh --role frontend      --manifest release.json
bash scripts/rollout.sh --role sandbox-host  --manifest release.json
bash scripts/rollout.sh --role sandbox-builder --manifest release.json

# 一次跑完（默认顺序：host/builder → 控制面 → 网关 → 前端）
bash scripts/rollout.sh --all --manifest release.json
```

常用选项：

| 选项 | 作用 |
|---|---|
| `--manifest <file>` | 发布清单（缺省 `SANDBOX_RELEASE_FILE` 或 `deploy/release.json`） |
| `--env <file>` | 配置文件（也可用 `DEPLOY_ENV_FILE`） |
| `--dry-run` | 只打印"旧镜像 → 新镜像"，不 pull / 不重建 / 不写 Redis |
| `--timeout <秒>` | 单角色健康等待（默认 180；host 内部把没传时的默认值提到 600） |
| `--stop-timeout <秒>` | `docker stop` 宽限（默认 30；host 建议 ≥ 120，先 flush 冷备） |
| `--force` | builder 有在跑构建也强制滚动（**不推荐**） |
| `--skip-check` | 跳过 `release:check` 验签（只允许本地排障） |

前置检查（每次 rollout 都跑）：

1. `release.json` 必须同时有 **五角色 + 三侧车** 的 `platform.*` / `infra.*` 与显式 `build.repos`；
2. 仓库在旁路时跑 `release:check` 验签（部署包单发时跳过，host 启动仍校验 manifest 头）；
3. 目标角色**必须已经存在**；
4. `sandbox-host` 额外检查旧 backend 是否仍是 `taskAgent` + `SANDBOX_EXECUTION≠host`（双写守卫）。

每个角色的动作：

1. `docker pull {repo}@{digest}`（先拉后摘流，拉取失败不留"已摘流"状态）；
2. **摘流**：backend 写 `cp:instance-drain:{CONTROL_PLANE_ID}`（网关读），host 写 `sandbox:host-drain:{hostId}`（控制面调度读）；
3. `docker stop` 旧容器 → 用**同一套角色模板**按新 digest 重建（up / rollout 共用 `roles.sh` 的参数）；
4. 健康（host 角色的三侧车镜像会在**启动前**先拉齐：host 的 bootstrap 只在启动时判侧车，
   起完再补拉不会让它自动恢复 `ready`）：
   - backend / gateway / frontend / host：容器 health；
   - builder：TCP 端口可连；
   - **host 额外**：`GET /host/health` 必须 `ready=true`，且容器内签名调用 `GET /host/sidecars`
     三项（`egress` / `relay` / `dockerCli`）都 `running`。
5. 恢复：删除摘流键。

⚠️ **改了 egress 侧车的挂载规格（bind 形状）时，光换 digest 不一定生效**：`sandbox-host`
只在 **`infra.egress` digest 变化**（或容器不存在 / label 丢失）时重建 `doubulea-egress`；
digest 不变、只改了 `-v` / 策略目录挂载方式的话，旧容器会被判 `reused` 继续用旧 bind。
例如 P1-25 的目录级挂载修复（`{policyDir}:/egress-allow:ro`，取代文件级挂载）在**同 digest**
下不会自动重建。要么随该次发布一起改 digest（正常 release:build 会自然产生新 digest），
要么手工强制重建一次：

```bash
docker rm -f doubulea-egress        # 让 host 下一拍心跳 ensureEgress 重建（新 bind 生效）
# 重建后容器内应能读到策略：docker exec doubulea-egress cat /egress-allow/policy.json
```

若不重建，容器里的 `policy.json` 会表现为 `-?????????` / `cat: ENOENT`（Docker Desktop /
OrbStack 的文件级 bind 指旧 inode），egress 日志每 5s 刷「策略文件解析失败，保留上一份」。

失败处理：

- 新容器起不来 / 健康超时 ⇒ 自动用**旧镜像**按同一套模板重建（回滚）；
- 回滚后**保留摘流标记**（人工介入时不会又把新会话派到半坏的角色）；
- builder 有在跑构建 ⇒ 默认直接拒绝（等完成或 `--force`）。

回滚一次发布：用**上一份** `release.json` 再跑同样的 rollout（manifest 只消费、不构建）。

---

## 四、验收（预发手动）

```bash
bash scripts/rollout.sh --role sandbox-host --manifest release.json

# host 健康（ready=true）
curl --noproxy '*' -fsS http://<host>:7300/host/health

# 三项侧车 present（在 host 容器内签名调用；也可看后台管理页）
docker exec -i \
  -e PROBE_KIND=host \
  -e PROBE_BASE=http://127.0.0.1:7300 \
  -e PROBE_PATH=/host/sidecars \
  -e PROBE_ID=<hostId> \
  doubulea-sandbox-host node --input-type=module - \
  < docker/signed-probe.mjs
```

`/host/sidecars` 的 `data.sidecars` 必须同时出现：

- `egress`：`managed=true`、`status=running`；
- `relay`：`managed=false`、`status=running`（镜像就绪；容器由模板起）；
- `dockerCli`：`managed=false`、`status=running`。

之后逐角色 `--role backend / gateway / frontend / sandbox-builder` 各跑一遍，确认健康与实例注册恢复。

---

## 五、Windows

**不支持 `rollout.sh`**：`sandbox-host` / `sandbox-builder` 需要宿主 `docker.sock` 与 host 网络，
Docker Desktop 的 Linux VM 不提供同等语义。Windows 上：

```powershell
# 换镜像后按当前 deploy.env 重建（不摘流、不验签）
powershell -ExecutionPolicy Bypass -File scripts\up.ps1 -Force
```

`up.ps1` 已支持从 `release.json` 读 backend / gateway / frontend 的 `repo@digest`；
`--role`、host / builder 与滚动发布请在 Linux / macOS 节点执行。
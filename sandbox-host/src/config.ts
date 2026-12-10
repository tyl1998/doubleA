/**
 * `sandbox-host` 自己的 env schema（P1-25b-2；设计稿 §六「`sandbox-host/src/config.ts`：host / builder
 * 自己的 env schema：docker / capacity / toolboxRoot / agentRoot / 签名密钥 / registry」）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么 host 单独一份 config，而不是复用 `backend/src/config.ts`
 * ─────────────────────────────────────────────────────────────────────
 * 设计稿 §3.2：host **不连 PG、不跑 Prisma、不读 workspace 字节**，而 `backend/src/config.ts` 的第一件事
 * 就是拼 `DATABASE_URL` 并让 Prisma 生成客户端。让 host 去 import 它 ⇒ 执行面悄悄长出一套"我也能连库"
 * 的能力，而这正是 v2 要拆掉的东西。
 *
 * ⇒ 本文件**只**读执行面真正需要的 env（下面每一条都有"缺了会怎样"的注释），
 *   不做业务配置校验（LLM Key / 限流 / 配额策略都在控制面）。
 *
 * ★ 解析与校验**分离**（{@link parseHostConfig} / {@link loadHostConfig}）：
 *   前者纯函数（回归脚本直接喂 env 对象，不碰 process.env / 磁盘），后者的副作用只有"读 process.env"
 *   与"读 PEM 文件"。这样 `host-bootstrap:regression` 能在本机跑出**真实**的配置判定。
 */

import { readFileSync } from 'node:fs'
import { hostname as osHostname } from 'node:os'
import { dirname, join } from 'node:path'

import { z } from 'zod'

import { parseControlPlaneCallbackMap } from './callback/targets.js'

// ───────────────────────────── 形状 ─────────────────────────────

/** `HOST_ALLOWED_REGISTRIES` 的一项：`registry.example.com` 或 `registry.example.com:5000` */
const registryHostSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(/^(?!.*[/@\s])[A-Za-z0-9.\-_](?:[A-Za-z0-9.\-_]*[A-Za-z0-9.\-_])?(?::[0-9]{1,5})?$/u, {
    message: 'registry host must be "host" or "host:port" (no scheme / path)',
  })

/**
 * `host` 的 env（**全部来自环境变量**；`infra/.env.example` 里有一份模板）。
 *
 * ⚠️ 刻意**不**给签名密钥任何默认值：没有密钥的 host 不能验签，也就不该起服务
 *   （设计稿 §十二「host API 信任」：hostId 签名 + timestamp/nonce/requestId）。
 */
export const hostEnvSchema = z.object({
  /** `sandbox:host:{hostId}` 的键后缀；缺省 = `hostname():p<pid>`（与 `CONTROL_PLANE_ID` 同规则） */
  SANDBOX_HOST_ID: z.string().trim().min(1).max(120).optional(),
  /** 本机 host API 的监听端口（控制面按这个端口 + `SANDBOX_HOST_ADVERTISE_HOST` 拼 `hostApiUrl`） */
  SANDBOX_HOST_PORT: z.coerce.number().int().positive().max(65_535).default(7300),
  /** 监听地址（默认只听本机回环 —— 多机部署时改成 `0.0.0.0` 由运维显式决定） */
  SANDBOX_HOST_BIND: z.string().trim().min(1).max(255).default('127.0.0.1'),
  /** 控制面拼 `hostApiUrl` 用的可达主机名 / IP（缺省 = 本机 hostname） */
  SANDBOX_HOST_ADVERTISE_HOST: z.string().trim().min(1).max(255).optional(),
  /**
   * 签名密钥的**值**（HMAC 共享密钥；由部署方按 host 下发，§9「host 只持有本机签名密钥」）。
   * ⚠️ 与 SIGNING_KEY_FILE 二选一：两者都给时**文件优先**（便于挂 Secret 而不用把密钥写进 env 文件）。
   */
  SANDBOX_HOST_SIGNING_KEY: z.string().trim().min(1).max(4096).optional(),
  /** 签名密钥的**文件**（与上面二选一；两者都给 ⇒ 直接读它，便于挂 Secret） */
  SANDBOX_HOST_SIGNING_KEY_FILE: z.string().trim().min(1).max(1024).optional(),
  /** 本机平台（`linux/arm64`）；缺省由 `process.platform`/`process.arch` 推 */
  SANDBOX_HOST_PLATFORM: z.string().trim().min(1).max(64).optional(),

  /** registry 白名单（逗号分隔的 `host[:port]`）—— host **只**从这些域名拉镜像（设计稿 §3.3） */
  HOST_ALLOWED_REGISTRIES: z.string().trim().max(4096).default(''),
  /** 白名单内镜像的**仓库前缀**（`{prefix}/{repo}`）；缺省 `doubulea/` */
  HOST_ARTIFACT_REPO_PREFIX: z.string().trim().max(255).default('doubulea/'),
  /** 只读 registry 凭据（`user:password`）；空 = 匿名（公有 / 本机 registry） */
  HOST_REGISTRY_USERNAME: z.string().trim().max(255).optional(),
  HOST_REGISTRY_PASSWORD: z.string().max(4096).optional(),
  /**
   * 控制面的 registry 流式代理（`GET /api/host/registry/*`）：白名单**外**的仓库只能走它
   * （设计稿 §3.3 通路表的第二行）。⚠️ 它是"我直连不到时的通路"，不是"白名单的替代品"——
   * 白名单仍决定 `docker pull` 会不会被拒（§3.3「host 不在白名单外发起 TLS」）。
   */
  HOST_REGISTRY_PROXY_URL: z.string().trim().url().max(1024).optional(),
  HOST_REGISTRY_PROXY_TOKEN: z.string().max(4096).optional(),

  /** 制品物化根（toolbox / agent 的 `{root}/{hex}`）；缺省 `/var/lib/doubulea` */
  SANDBOX_HOST_STATE_ROOT: z.string().trim().min(1).max(1024).default('/var/lib/doubulea'),
  /** toolbox 物化根（缺省 `{STATE_ROOT}/toolbox`） */
  SANDBOX_TOOLBOX_ROOT: z.string().trim().min(1).max(1024).optional(),
  /** agent 物化根（缺省 `{STATE_ROOT}/agent`） */
  SANDBOX_AGENT_ROOT: z.string().trim().min(1).max(1024).optional(),

  /**
   * workspace 字节根（缺省 `{STATE_ROOT}/workspaces`；与 v1 的 `WORKSPACE_ROOT` 同语义）。
   * ⚠️ 这是**宿主 bind 目录**（`{root}/{conversationId}`），不是 Docker 具名卷；host 与容器必须看到同一路径。
   */
  SANDBOX_HOST_WORKSPACE_ROOT: z.string().trim().min(1).max(1024).optional(),
  /** workspace 写请求体上限（字节；文本文件可以比别的 host API 大得多） */
  SANDBOX_HOST_WORKSPACE_BODY_MAX_BYTES: z.coerce.number().int().positive().max(268_435_456).default(16_777_216),
  /** preview / read 单次返回的最大字节（超过 ⇒ 413；大文件走 zip 或控制面直读的同路径） */
  SANDBOX_HOST_WORKSPACE_RAW_MAX_BYTES: z.coerce.number().int().positive().max(1_073_741_824).default(67_108_864),
  /** zip 最多打包文件数（超过 ⇒ 413，不拼一个半天的包把 host 拖住） */
  SANDBOX_HOST_WORKSPACE_ZIP_MAX_FILES: z.coerce.number().int().positive().max(1_000_000).default(2_000),
  /** zip 整包字节上限（超过 ⇒ 413） */
  SANDBOX_HOST_WORKSPACE_ZIP_MAX_BYTES: z.coerce.number().int().positive().max(4_294_967_295).default(268_435_456),
  /** list / 全量枚举的单次返回条数上限（超过 ⇒ `truncated=true`） */
  SANDBOX_HOST_WORKSPACE_LIST_MAX_ENTRIES: z.coerce.number().int().positive().max(100_000).default(20_000),
  /** watcher 扫描周期（毫秒；`0` = 关闭 —— 单机排障时用，生产必须开） */
  SANDBOX_HOST_WORKSPACE_WATCH_MS: z.coerce.number().int().nonnegative().max(3_600_000).default(2_000),
  /** 冷备上行去抖窗口（毫秒；与 v1 `WORKSPACE_BACKUP_DEBOUNCE_MS` 同口径，默认 2s） */
  SANDBOX_HOST_WORKSPACE_BACKUP_DEBOUNCE_MS: z.coerce.number().int().nonnegative().max(600_000).default(2_000),
  /** Skill 宿主副本根（缺省 `{workspaceRoot}/../skills`，与后端同一推导） */
  SANDBOX_HOST_SKILL_RUNTIME_ROOT: z.string().trim().min(1).max(1024).optional(),

  /**
   * 对象存储（与 backend 的 `S3_*` 同名同义）：host **直接**上传 / 恢复冷备（§8.1）。
   * 四项要么都给、要么都不给；缺省 ⇒ 冷备端点 503（本地 `.blobs` 仍完整，只是没有远端副本）。
   */
  S3_ENDPOINT: z.string().trim().url().max(1024).optional(),
  S3_KEY: z.string().trim().min(1).max(512).optional(),
  S3_SECRET: z.string().trim().min(1).max(512).optional(),
  S3_BUCKET: z.string().trim().min(1).max(255).optional(),

  /** 容量名额（b-3：`CapacityLedger` 的上限；已占用的会话按容器 label 对账） */
  SANDBOX_HOST_SLOTS: z.coerce.number().int().nonnegative().max(10_000).default(8),
  /**
   * 排队项 TTL（毫秒）＝**等待预算**：排这么久还没名额，等待者早该放弃（v1 `SANDBOX_QUEUE_TTL_SEC` 同义）。
   * `0` = 不清理（只允许本地排障）。
   */
  SANDBOX_HOST_QUEUE_TTL_MS: z.coerce.number().int().nonnegative().max(86_400_000).default(600_000),
  /** 容器空闲 TTL（秒）：超过这么久没被 create/attach/exec 触达的容器由对账回收（§3.3「空闲回收」） */
  SANDBOX_HOST_IDLE_TTL_SEC: z.coerce.number().int().nonnegative().max(2_592_000).default(7_200),
  /** `docker stop` 的宽限秒数（超时后 docker 守护进程发 SIGKILL） */
  SANDBOX_HOST_STOP_TIMEOUT_SEC: z.coerce.number().int().nonnegative().max(600).default(10),
  /** 容器生命周期对账的周期（秒）；`0` = 只在启动时对一次 */
  SANDBOX_HOST_RECONCILE_SEC: z.coerce.number().int().nonnegative().max(3600).default(60),
  /**
   * 容器所在的 docker 网络（专用 internal bridge）。**host 保证它存在且 internal**（`docker/network.ts`）；
   * 存在但不是 internal ⇒ 拒建容器（能出公网就违反了"两条白名单出口"）。
   */
  SANDBOX_HOST_NETWORK: z.string().trim().min(1).max(120).default('doubulea-sandbox'),
  /**
   * 是否由 host 抢注 `sandbox:owner:{conversationId}`：
   *   · `off`（**默认**）= 幂等只看容器 label（b-3 阶段控制面还没接 host，见 `docker/owner.ts` 头注）；
   *   · `host` = §3.3「先抢注再 create」的完整形态（b-6 接入时打开）。
   */
  SANDBOX_HOST_OWNER_CLAIM: z.enum(['off', 'host']).default('off'),
  /** 抢注期（毫秒）：覆盖整段 create 时间（§3.3「抢注时设短 TTL」），与 `SANDBOX_HOST_OWNER_CLAIM=host` 配套 */
  SANDBOX_HOST_OWNER_CLAIM_TTL_MS: z.coerce.number().int().positive().max(3_600_000).default(120_000),
  /**
   * 回调中转的目标（**gateway 的内部回调入口**；设计稿 §9「host 不直连控制面」）。
   * 形如 `http://gateway:13000`；缺省 ⇒ 回调端点回 503（`callback-not-configured`，容器侧看到的是
   * "后端不可达"，与 v1 的同一族语义），**不是**静默丢弃。
   */
  SANDBOX_HOST_CALLBACK_URL: z.string().trim().url().max(1024).optional(),
  /**
   * 控制面 id → 回调基址（`cpA=http://gw-a:13000,cpB=http://gw-b:13000`）。
   *
   * **确认类回调**（`/api/sandbox/mcp/call`、`/api/sandbox/builtin/call`）要落到**持有该会话流的那台
   * 控制面**（`chat.active.controlPlaneId`）⇒ host 查一次目录、按本映射选地址（见
   * `callback/targets.ts`）。没配映射 ⇒ 一律走 `SANDBOX_HOST_CALLBACK_URL`（单机形态）。
   */
  SANDBOX_HOST_CONTROL_PLANES: z.string().trim().max(4096).default(''),
  /** 读 `chat.active` 用的 Redis（缺省同 `SANDBOX_HOST_REDIS_URL` / `REDIS_URL`） */
  SANDBOX_HOST_CALLBACK_REDIS_URL: z.string().trim().min(1).max(1024).optional(),
  /** 回调转发的超时（毫秒）：确认类回调可能要等人在界面上点（恒 > 控制面 `chat.confirm` 超时） */
  SANDBOX_HOST_CALLBACK_TIMEOUT_MS: z.coerce.number().int().positive().max(3_600_000).default(900_000),
  /** 单条回调请求体的上限（字节；工具参数可能带长文本，与 v1 listener 的 256KB 同量级略放宽） */
  SANDBOX_HOST_CALLBACK_BODY_MAX_BYTES: z.coerce.number().int().positive().max(16_777_216).default(1_048_576),
  /**
   * egress 策略文件目录（**host 写入 / egress 侧车只读挂载**；同 v1 `EGRESS_POLICY_DIR`）。
   * 缺省 `{STATE_ROOT}/egress` —— 单机排障时可直接 `ls` 看文件；容器化部署挂一个共享卷。
   */
  SANDBOX_HOST_EGRESS_POLICY_DIR: z.string().trim().min(1).max(1024).optional(),
  /** egress 侧车容器名（策略文件所在容器；sidecar 管理器按它停旧容器 —— 与 v1 `doubulea-egress` 同名） */
  SANDBOX_HOST_EGRESS_CONTAINER: z.string().trim().min(1).max(120).default('doubulea-egress'),
  /** 侧车容器内策略**目录**挂载点（目录级挂载：原子 rename 落盘后容器仍能看到新文件，见 sidecarManager） */
  SANDBOX_HOST_EGRESS_CONTAINER_POLICY_DIR: z.string().trim().min(1).max(1024).default('/egress-allow'),
  /** 容器内策略**文件**路径（`EGRESS_POLICY_FILE`；缺省 = `{DIR}/policy.json`，与容器内目录挂载点对应） */
  SANDBOX_HOST_EGRESS_CONTAINER_POLICY_PATH: z.string().trim().min(1).max(1024).optional(),
  /** egress 侧车容器内代理端口（v1 默认 3128；写进 `SANDBOX_EGRESS_PROXY_URL` 的端口段） */
  SANDBOX_HOST_EGRESS_PORT: z.coerce.number().int().positive().max(65_535).default(3128),
  /** 模型端点隧道的空闲上限（毫秒；0 = 关；透传给侧车，v1 `SANDBOX_EGRESS_MODEL_IDLE_TIMEOUT_MS`） */
  SANDBOX_HOST_EGRESS_MODEL_IDLE_TIMEOUT_MS: z.coerce.number().int().nonnegative().max(86_400_000).default(180_000),
  /**
   * relay 侧车的基址（v1 `SANDBOX_RELAY_URL`；空 = 不起 relay 侧车）。
   * ⚠️ relay 的启动仍由部署模板（`infra/scripts/relay-up.sh`）负责：它需要**接入沙箱网 + 固定的
   * 对外端口**，与 egress 的"host 给每个沙箱网拉起一个"不同。host 只**如实上报**它是否在（`sidecarsRunning`）。
   */
  SANDBOX_HOST_RELAY_URL: z.string().trim().url().max(1024).optional(),
  /**
   * relay 侧车**容器名**（部署模板 `deploy/scripts/_lib.sh#C_RELAY` 的固定名）。
   * host 用 `docker inspect {{.State.Running}}` 如实判断它是否**真的在跑** ——
   * 「镜像在磁盘上」≠「容器在跑」（2026-12-09 实测：三项侧车都 Exited 7 天，页面仍全绿）。
   */
  SANDBOX_HOST_RELAY_CONTAINER: z.string().trim().min(1).max(120).default('doubulea-sandbox-relay'),
  /** docker-cli 侧车**容器名**（`deploy/scripts/_lib.sh#C_DOCKER_CLI` 的固定名）；判据同上 */
  SANDBOX_HOST_DOCKER_CLI_CONTAINER: z.string().trim().min(1).max(120).default('doubulea-docker-cli'),
  /** 心跳间隔（秒）；注册 TTL = 3 × 它（`shared#registrationTtlSec`） */
  SANDBOX_HOST_HEARTBEAT_SEC: z.coerce.number().int().positive().max(3600).default(15),
  /** cold start 的制品重试退避上限（毫秒；`0` = 不重试，只试一次 —— 回归脚本用它） */
  SANDBOX_HOST_BOOTSTRAP_RETRY_MAX_MS: z.coerce.number().int().nonnegative().max(86_400_000).default(30_000),
  /**
   * attach 上行单帧的最大**原始字节**（base64 长度 ×3/4）：超了由 host 拆帧（`docker/attach.ts`）。
   * 256KB 的 4/3 ≈ 350KB 的 JSONL 行 —— 控制面的行上限留足余量，也不至于让一条连接占住内存。
   */
  SANDBOX_HOST_ATTACH_CHUNK_BYTES: z.coerce.number().int().positive().max(4_194_304).default(262_144),
  /**
   * attach 连接被取消后，等 docker CLI 退出的宽限（毫秒），到点 SIGKILL。
   * 太短会把"引擎还在写 stderr"截掉，太长会让取消看起来"没反应"。
   */
  SANDBOX_HOST_ATTACH_CANCEL_GRACE_MS: z.coerce.number().int().nonnegative().max(60_000).default(3_000),
  /**
   * attach 请求体的上限（字节）：上行帧是 NDJSON，单帧 256KB ⇒ 留一条连接的**突发**余量即可。
   * （`server.ts` 的全局 `readBody` 上限是 1MiB，attach 复用同一条读入口。）
   */
  SANDBOX_HOST_ATTACH_BODY_MAX_BYTES: z.coerce.number().int().positive().max(16_777_216).default(1_048_576),
  /** 单次 registry 请求的超时（毫秒） */
  HOST_REGISTRY_TIMEOUT_MS: z.coerce.number().int().positive().max(600_000).default(30_000),
  /** 本批的 docker CLI 位置（`docker pull` / `docker image inspect`；b-3 起 lifecycle 换成 socket 客户端） */
  HOST_DOCKER_BIN: z.string().trim().min(1).max(1024).default('docker'),
  /** 日志级别 */
  SANDBOX_HOST_LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** 运行模式：`serve` = 起服务；`check` = 打印配置后退出（同 `--check-config`） */
  SANDBOX_HOST_MODE: z.enum(['serve', 'check']).default('serve'),
  /** `release.json` 的路径（缺省 `{STATE_ROOT}/release.json`；部署包放进 stateRoot 即可） */
  SANDBOX_HOST_RELEASE_FILE: z.string().trim().min(1).max(1024).optional(),
  /** 信任根公钥 PEM 文件（给了就要求 manifest 的 `signing.publicKeyPem` 逐字相等；§12） */
  SANDBOX_HOST_TRUSTED_KEY_FILE: z.string().trim().min(1).max(1024).optional(),
  /** 写 `sandbox:host` 用的 Redis（缺省读 `REDIS_URL`；两者都空 ⇒ 不注册，只适合本地排障） */
  SANDBOX_HOST_REDIS_URL: z.string().trim().min(1).max(1024).optional(),
})
export type HostEnv = z.infer<typeof hostEnvSchema>

/** 解析后的 host 配置（**纯数据**；签名密钥已从文件读成 PEM 的话也在这里） */
export interface HostConfig {
  hostId: string
  port: number
  bind: string
  advertiseHost: string
  /** `sandbox:host` 注册值里的 `hostApiUrl` */
  hostApiUrl: string
  hostPlatform: string
  signingKeyPem: string | undefined
  signingKeySource: 'env' | 'file' | undefined
  registries: { allowed: string[]; repoPrefix: string; username: string | undefined; password: string | undefined }
  registryProxy: { url: string; token: string | undefined } | undefined
  roots: { state: string; toolbox: string; agent: string }
  /** workspace 字节根与各条字节闸门（P1-25d-1；Skill 副本根 d-3） */
  workspace: {
    root: string
    /** Skill 宿主副本根（缺省 `{root}/../skills`；与后端 `SKILL_RUNTIME_ROOT` 同口径） */
    skillRoot: string
    bodyMaxBytes: number
    rawMaxBytes: number
    zipMaxFiles: number
    zipMaxBytes: number
    listMaxEntries: number
    /** watcher 扫描周期（毫秒，`0` = 关闭） */
    watchMs: number
    /** 冷备上行去抖窗口（毫秒） */
    backupDebounceMs: number
  }
  /** 对象存储（`S3_*`；缺省 = 冷备端点 503，本地 `.blobs` 不受影响） */
  s3: { endpoint: string; key: string; secret: string; bucket: string } | undefined
  slots: number
  /** 排队项 TTL（毫秒；`0` = 不清）—— `CapacityLedger` 的 `queueTtlMs` */
  queueTtlMs: number
  /** 容器空闲 TTL（秒；`0` = 不做空闲回收） */
  idleTtlSec: number
  /** `docker stop` 宽限（秒） */
  stopTimeoutSec: number
  /** 对账周期（秒；`0` = 只启动时对一次） */
  reconcileSec: number
  /** 沙箱容器所在的 docker 网络（internal bridge 名） */
  network: string
  /** `sandbox:owner` 抢注模式（见 `docker/owner.ts`） */
  ownerClaim: 'off' | 'host'
  ownerClaimTtlMs: number
  heartbeatSec: number
  bootstrapRetryMaxMs: number
  /** 回调中转的目标（gateway 内部回调入口）；缺省 ⇒ 回调端点 503 */
  callback: {
    url: string | undefined
    timeoutMs: number
    bodyMaxBytes: number
    /** 控制面 id → 回调基址（确认类回调按 `chat.active.controlPlaneId` 选） */
    controlPlanes: Record<string, string>
    /** 读 `chat.active` 的 Redis（缺省 = 注册用的那台） */
    redisUrl: string | undefined
  }
  /** egress 策略文件与侧车（`egressPolicy.ts` / `sidecars.ts` 的配置面） */
  egress: {
    policyDir: string
    containerName: string
    containerPolicyDir: string
    containerPolicyPath: string
    port: number
    modelIdleTimeoutMs: number
  }
  /** relay 侧车基址（空 = 不起；host 只上报"在不在"） */
  relayUrl: string | undefined
  /** 部署模板起的两个侧车容器名（host 用 `docker inspect .State.Running` 如实判断在不在） */
  sidecars: {
    relayContainer: string
    dockerCliContainer: string
  }
  /** attach 单帧原始字节上限（超过拆帧） */
  attachChunkBytes: number
  /** attach 取消后等 CLI 退出的宽限（毫秒） */
  attachCancelGraceMs: number
  /** attach 请求体上限（字节） */
  attachBodyMaxBytes: number
  registryTimeoutMs: number
  dockerBin: string
  /** `release.json` 与信任根（`main.ts` 读文件；这里只保留路径） */
  release: { file: string | undefined; trustedKeyFile: string | undefined }
  /** 注册用的 Redis（`main.ts` 在它为空时降级成"不注册"） */
  redisUrl: string | undefined
  logLevel: HostEnv['SANDBOX_HOST_LOG_LEVEL']
  mode: HostEnv['SANDBOX_HOST_MODE']
}

/** 默认 id：`hostname():p<pid>`（与 `shared#defaultIdentityId` 同一规则，避免同宿主多副本撞名） */
export function defaultHostId(hostname: string, pid: number): string {
  return `${hostname}:p${pid}`
}

/** `platform/arch` → `linux/arm64` 这种 release platform 形态（本机 host 的平台自报） */
export function detectHostPlatform(platform: string, arch: string): string {
  return `${platform}/${arch}`
}

/**
 * `"cpA=http://a:1,cpB=http://b:2"` → 映射（**纯函数**；非法项丢弃）。
 *
 * 复用 `callback/targets.ts#parseControlPlaneCallbackMap`（同一判据只有一处），这里只做空串短路。
 */
function parseControlPlaneMap(raw: string): Record<string, string> {
  if (raw.trim() === '') return {}
  return parseControlPlaneCallbackMap(raw).map
}

/** `"a.example.com:5000, b.example.com"` → `['a.example.com:5000','b.example.com']`（去空去重、保序） */
export function parseRegistryList(raw: string): { allowed: string[]; invalid: string[] } {
  const allowed: string[] = []
  const invalid: string[] = []
  for (const item of raw.split(',')) {
    const trimmed = item.trim()
    if (trimmed === '') continue
    if (!registryHostSchema.safeParse(trimmed).success) {
      invalid.push(trimmed)
      continue
    }
    if (!allowed.includes(trimmed)) allowed.push(trimmed)
  }
  return { allowed, invalid }
}

/** 配置错误的形状（`--check-config` 与启动路径共用一份文案） */
export interface HostConfigIssue {
  field: string
  message: string
}

export type HostConfigResult = { ok: true; config: HostConfig; warnings: HostConfigIssue[] } | { ok: false; issues: HostConfigIssue[] }

/**
 * `env` → {@link HostConfig}（**纯函数**：不读 process.env、不读文件）。
 *
 * @param env     一份 env（回归脚本传字面量；生产传 `process.env`）
 * @param identity 本机身份（`hostname` / `pid` / `platform` / `arch`）；显式传入是为了可测
 * @param readFile 读签名密钥文件（缺省 `fs.readFileSync`；回归脚本传内存实现）
 */
export function parseHostConfig(
  env: Record<string, string | undefined>,
  identity: { hostname: string; pid: number; platform: string; arch: string },
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): HostConfigResult {
  const parsed = hostEnvSchema.safeParse(env)
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => ({ field: issue.path.join('.') || '<root>', message: issue.message })),
    }
  }
  const value = parsed.data
  const issues: HostConfigIssue[] = []
  const warnings: HostConfigIssue[] = []

  const registries = parseRegistryList(value.HOST_ALLOWED_REGISTRIES)
  for (const bad of registries.invalid) {
    issues.push({ field: 'HOST_ALLOWED_REGISTRIES', message: `不是合法的 registry 主机（应为 host 或 host:port）：${bad}` })
  }

  let signingKeyPem: string | undefined
  let signingKeySource: HostConfig['signingKeySource']
  if (value.SANDBOX_HOST_SIGNING_KEY_FILE !== undefined) {
    try {
      signingKeyPem = readFile(value.SANDBOX_HOST_SIGNING_KEY_FILE)
    } catch (error) {
      issues.push({
        field: 'SANDBOX_HOST_SIGNING_KEY_FILE',
        message: `读不到签名密钥文件（${error instanceof Error ? error.message : String(error)}）`,
      })
    }
    signingKeySource = 'file'
  } else if (value.SANDBOX_HOST_SIGNING_KEY !== undefined) {
    signingKeyPem = value.SANDBOX_HOST_SIGNING_KEY
    signingKeySource = 'env'
  }
  // ⚠️ 没密钥**不是**解析期错误：`bootstrap-once` / `--check-config` 要能在"还没下发密钥"的节点上跑。
  //    起服务（`mode=serve`）时由 `main.ts` 把它升级成致命错误 —— 没有密钥的 host 不能验签。
  if (signingKeyPem === undefined) {
    warnings.push({ field: 'SANDBOX_HOST_SIGNING_KEY', message: '未配置签名密钥：可以 bootstrap / check，但不能起 API 服务（拒绝验签）' })
  }
  if (value.HOST_REGISTRY_USERNAME !== undefined && value.HOST_REGISTRY_PASSWORD === undefined) {
    issues.push({ field: 'HOST_REGISTRY_PASSWORD', message: '给了 HOST_REGISTRY_USERNAME 却没有 PASSWORD' })
  }
  if (value.HOST_REGISTRY_PROXY_URL !== undefined && value.HOST_REGISTRY_PROXY_TOKEN === undefined) {
    warnings.push({ field: 'HOST_REGISTRY_PROXY_TOKEN', message: 'registry 代理没有 token —— 控制面会按未授权拒（401）' })
  }
  const s3Parts = [value.S3_ENDPOINT, value.S3_KEY, value.S3_SECRET, value.S3_BUCKET]
  const s3Present = s3Parts.filter((part) => part !== undefined).length
  if (s3Present !== 0 && s3Present !== s3Parts.length) {
    issues.push({
      field: 'S3_*',
      message: 'S3_ENDPOINT / S3_KEY / S3_SECRET / S3_BUCKET 必须同时配置，或同时留空（留空 = 不做 S3 冷备）',
    })
  }
  if (value.SANDBOX_HOST_WORKSPACE_WATCH_MS > 0 && value.SANDBOX_HOST_WORKSPACE_BACKUP_DEBOUNCE_MS === 0) {
    warnings.push({
      field: 'SANDBOX_HOST_WORKSPACE_BACKUP_DEBOUNCE_MS',
      message: '去抖为 0：每次写入都立即上行（会显著增加 S3 请求数）',
    })
  }

  const hostId = value.SANDBOX_HOST_ID ?? defaultHostId(identity.hostname, identity.pid)
  const advertiseHost = value.SANDBOX_HOST_ADVERTISE_HOST ?? identity.hostname
  const state = trimTrailingSlash(value.SANDBOX_HOST_STATE_ROOT)

  if (issues.length > 0) return { ok: false, issues }

  return {
    ok: true,
    warnings,
    config: {
      hostId,
      port: value.SANDBOX_HOST_PORT,
      bind: value.SANDBOX_HOST_BIND,
      advertiseHost,
      hostApiUrl: `http://${advertiseHost}:${String(value.SANDBOX_HOST_PORT)}`,
      hostPlatform: value.SANDBOX_HOST_PLATFORM ?? detectHostPlatform(identity.platform, identity.arch),
      signingKeyPem,
      signingKeySource,
      registries: {
        allowed: registries.allowed,
        repoPrefix: trimSlashes(value.HOST_ARTIFACT_REPO_PREFIX),
        username: value.HOST_REGISTRY_USERNAME,
        password: value.HOST_REGISTRY_PASSWORD,
      },
      registryProxy:
        value.HOST_REGISTRY_PROXY_URL === undefined
          ? undefined
          : { url: trimTrailingSlash(value.HOST_REGISTRY_PROXY_URL), token: value.HOST_REGISTRY_PROXY_TOKEN },
      roots: {
        state,
        toolbox: value.SANDBOX_TOOLBOX_ROOT === undefined ? `${state}/toolbox` : trimTrailingSlash(value.SANDBOX_TOOLBOX_ROOT),
        agent: value.SANDBOX_AGENT_ROOT === undefined ? `${state}/agent` : trimTrailingSlash(value.SANDBOX_AGENT_ROOT),
      },
      workspace: (() => {
        const root =
          value.SANDBOX_HOST_WORKSPACE_ROOT === undefined
            ? `${state}/workspaces`
            : trimTrailingSlash(value.SANDBOX_HOST_WORKSPACE_ROOT)
        return {
        root,
        skillRoot:
          value.SANDBOX_HOST_SKILL_RUNTIME_ROOT === undefined
            ? join(dirname(root), 'skills')
            : trimTrailingSlash(value.SANDBOX_HOST_SKILL_RUNTIME_ROOT),
        bodyMaxBytes: value.SANDBOX_HOST_WORKSPACE_BODY_MAX_BYTES,
        rawMaxBytes: value.SANDBOX_HOST_WORKSPACE_RAW_MAX_BYTES,
        zipMaxFiles: value.SANDBOX_HOST_WORKSPACE_ZIP_MAX_FILES,
        zipMaxBytes: value.SANDBOX_HOST_WORKSPACE_ZIP_MAX_BYTES,
        listMaxEntries: value.SANDBOX_HOST_WORKSPACE_LIST_MAX_ENTRIES,
        watchMs: value.SANDBOX_HOST_WORKSPACE_WATCH_MS,
        backupDebounceMs: value.SANDBOX_HOST_WORKSPACE_BACKUP_DEBOUNCE_MS,
        }
      })(),
      s3:
        s3Present === s3Parts.length
          ? {
              endpoint: trimTrailingSlash(value.S3_ENDPOINT ?? ''),
              key: value.S3_KEY ?? '',
              secret: value.S3_SECRET ?? '',
              bucket: value.S3_BUCKET ?? '',
            }
          : undefined,
      slots: value.SANDBOX_HOST_SLOTS,
      queueTtlMs: value.SANDBOX_HOST_QUEUE_TTL_MS,
      idleTtlSec: value.SANDBOX_HOST_IDLE_TTL_SEC,
      stopTimeoutSec: value.SANDBOX_HOST_STOP_TIMEOUT_SEC,
      reconcileSec: value.SANDBOX_HOST_RECONCILE_SEC,
      network: value.SANDBOX_HOST_NETWORK,
      ownerClaim: value.SANDBOX_HOST_OWNER_CLAIM,
      ownerClaimTtlMs: value.SANDBOX_HOST_OWNER_CLAIM_TTL_MS,
      heartbeatSec: value.SANDBOX_HOST_HEARTBEAT_SEC,
      bootstrapRetryMaxMs: value.SANDBOX_HOST_BOOTSTRAP_RETRY_MAX_MS,
      callback: {
        url: value.SANDBOX_HOST_CALLBACK_URL === undefined ? undefined : trimTrailingSlash(value.SANDBOX_HOST_CALLBACK_URL),
        timeoutMs: value.SANDBOX_HOST_CALLBACK_TIMEOUT_MS,
        bodyMaxBytes: value.SANDBOX_HOST_CALLBACK_BODY_MAX_BYTES,
        controlPlanes: parseControlPlaneMap(value.SANDBOX_HOST_CONTROL_PLANES),
        redisUrl: value.SANDBOX_HOST_CALLBACK_REDIS_URL,
      },
      egress: {
        policyDir: value.SANDBOX_HOST_EGRESS_POLICY_DIR === undefined ? `${state}/egress` : trimTrailingSlash(value.SANDBOX_HOST_EGRESS_POLICY_DIR),
        containerName: value.SANDBOX_HOST_EGRESS_CONTAINER,
        containerPolicyDir: trimTrailingSlash(value.SANDBOX_HOST_EGRESS_CONTAINER_POLICY_DIR),
        containerPolicyPath:
          value.SANDBOX_HOST_EGRESS_CONTAINER_POLICY_PATH ??
          `${trimTrailingSlash(value.SANDBOX_HOST_EGRESS_CONTAINER_POLICY_DIR)}/policy.json`,
        port: value.SANDBOX_HOST_EGRESS_PORT,
        modelIdleTimeoutMs: value.SANDBOX_HOST_EGRESS_MODEL_IDLE_TIMEOUT_MS,
      },
      relayUrl: value.SANDBOX_HOST_RELAY_URL === undefined ? undefined : trimTrailingSlash(value.SANDBOX_HOST_RELAY_URL),
      sidecars: {
        relayContainer: value.SANDBOX_HOST_RELAY_CONTAINER,
        dockerCliContainer: value.SANDBOX_HOST_DOCKER_CLI_CONTAINER,
      },
      attachChunkBytes: value.SANDBOX_HOST_ATTACH_CHUNK_BYTES,
      attachCancelGraceMs: value.SANDBOX_HOST_ATTACH_CANCEL_GRACE_MS,
      attachBodyMaxBytes: value.SANDBOX_HOST_ATTACH_BODY_MAX_BYTES,
      registryTimeoutMs: value.HOST_REGISTRY_TIMEOUT_MS,
      dockerBin: value.HOST_DOCKER_BIN,
      release: {
        file: value.SANDBOX_HOST_RELEASE_FILE,
        trustedKeyFile: value.SANDBOX_HOST_TRUSTED_KEY_FILE,
      },
      // ⚠️ `REDIS_URL` 与 `SANDBOX_HOST_REDIS_URL` 都可（单机开发共用一份 .env 时前者最常见）
      redisUrl: value.SANDBOX_HOST_REDIS_URL ?? nonEmpty(env.REDIS_URL),
      logLevel: value.SANDBOX_HOST_LOG_LEVEL,
      mode: value.SANDBOX_HOST_MODE,
    },
  }
}

/**
 * 生产入口：读 `process.env` 与 `~/.cache/doubulea/host/` 一类的签名密钥文件。
 *
 * 密钥文件路径的约定（`SANDBOX_HOST_SIGNING_KEY_FILE` 优先，其次 `SANDBOX_HOST_SIGNING_KEY` 直接给 PEM）：
 * 两者都缺 ⇒ 仍返回 `ok:true` + 一条 warning（见 {@link parseHostConfig}）。
 */
export function loadHostConfig(env: Record<string, string | undefined> = process.env): HostConfigResult {
  return parseHostConfig(env, {
    hostname: osHostname(),
    pid: process.pid,
    platform: process.platform,
    arch: process.arch,
  })
}

/**
 * 不打印任何秘密（`describeConfig` 的 host 版；`--check-config` 与启动横幅共用）。
 *
 * ⚠️ 注册表密码 / 签名密钥 / 代理 token 只报"已设置"，**绝不**回显值 —— 同 `backend/src/config.ts`
 *    `describeConfig` 对 `SANDBOX_HOST_SIGNING_KEY` 的处理。
 */
export function describeHostConfig(config: HostConfig): Record<string, string> {
  return {
    hostId: config.hostId,
    hostApiUrl: config.hostApiUrl,
    bind: `${config.bind}:${String(config.port)}`,
    hostPlatform: config.hostPlatform,
    signingKey: config.signingKeyPem === undefined ? '未设置（不能起服务）' : `已设置（${config.signingKeySource ?? 'env'}）`,
    registries: config.registries.allowed.length === 0 ? '空（只能走控制面代理）' : config.registries.allowed.join(', '),
    repoPrefix: config.registries.repoPrefix,
    registryUser: config.registries.username === undefined ? '匿名' : `已设置（${config.registries.username}）`,
    registryPassword: config.registries.password === undefined ? '未设置' : '已设置',
    registryProxy: config.registryProxy === undefined ? '未设置' : config.registryProxy.url,
    roots: `${config.roots.toolbox} | ${config.roots.agent}`,
    workspaceRoot: config.workspace.root,
    skillRoot: config.workspace.skillRoot,
    workspaceRawMaxMb: String(Math.round(config.workspace.rawMaxBytes / 1024 / 1024)),
    workspaceWatchMs: String(config.workspace.watchMs),
    workspaceBackupDebounceMs: String(config.workspace.backupDebounceMs),
    s3: config.s3 === undefined ? '未配置（冷备端点 503）' : `${config.s3.endpoint} / ${config.s3.bucket}`,
    slots: String(config.slots),
    queueTtlSec: String(Math.round(config.queueTtlMs / 1000)),
    idleTtlSec: String(config.idleTtlSec),
    reconcileSec: String(config.reconcileSec),
    network: config.network,
    ownerClaim: config.ownerClaim,
    heartbeatSec: String(config.heartbeatSec),
    callbackUrl: config.callback.url ?? '未设置（回调端点回 503）',
    callbackControlPlanes: Object.keys(config.callback.controlPlanes).length === 0 ? '未配置（确认类回调走默认地址）' : Object.keys(config.callback.controlPlanes).join(', '),
    callbackTimeoutSec: String(Math.round(config.callback.timeoutMs / 1000)),
    egressPolicyFile: `${config.egress.policyDir}/policy.json`,
    egressContainer: `${config.egress.containerName}:${String(config.egress.port)}`,
    relay: config.relayUrl ?? '未配置（不起 relay 侧车）',
    sidecarContainers: `relay=${config.sidecars.relayContainer} docker-cli=${config.sidecars.dockerCliContainer}`,
    attachChunkBytes: String(config.attachChunkBytes),
    attachCancelGraceMs: String(config.attachCancelGraceMs),
    dockerBin: config.dockerBin,
    release: config.release.file ?? '（缺省 stateRoot/release.json）',
    trustRoot: config.release.trustedKeyFile === undefined ? '未设置（不校验信任根）' : config.release.trustedKeyFile,
    redis: config.redisUrl === undefined ? '未配置（不写 sandbox:host）' : '已设置',
    mode: config.mode,
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === '' ? undefined : value.trim()
}

function trimTrailingSlash(value: string): string {
  return value.length > 1 ? value.replace(/\/+$/u, '') : value
}

function trimSlashes(value: string): string {
  return value.replace(/^\/+/u, '').replace(/\/+$/u, '')
}

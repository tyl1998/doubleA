/**
 * Host API 契约（`sandbox-host` 的签名 HTTP API；P1-25a-1）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §3.3（Host API 硬契约）/ §3.3 冷启动与拉取通路 /
 *      §8.2（workspace 协议）/ §9（回调、签名与重放）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 这一份管什么、不管什么
 * ─────────────────────────────────────────────────────────────────────
 * 管：**请求 / 响应 / 流式帧的形状**，以及"哪条路径叫什么名字"（`HOST_API_ROUTES`）。
 * 不管：鉴权本身（签名算法在阶段 b 的 `sandbox-host/src/server.ts` 与 `backend/src/sandbox/hostClient.ts`，
 *      两者共用的**信封**在本文件 {@link hostSignedEnvelopeFields} 里定型）、docker 翻译、容量算法。
 *
 * ⚠️ 本文件**零 IO**，是控制面与 host **唯一**的共同真相：两边各写一份 zod 时，字段一改 host
 * 只是"少返回一个字段"，控制面照着 `undefined` 往下跑（例如 `capacity.slotsUsed` 丢了 ⇒ 调度
 * 以为每次都是 0 占用）。⇒ 形状只此一处。
 *
 * ─────────────────────────────────────────────────────────────────────
 * ★ 四条写进契约就改不动的规则（原文在 §3.3，这里落成形状）
 * ─────────────────────────────────────────────────────────────────────
 *   ① **create 原子 acquire 名额**：满 ⇒ 不建容器，回 `queued` + 位次（{@link hostCreateResultSchema}）；
 *   ② **幂等判据顺序唯一**：先按 `conversationId` 查 `sandbox:owner` + 容器 label ⇒ 命中且四维匹配
 *      即**复用并回同一 `containerId`**；`requestId` 只做"同一次请求的重试"去重（{@link hostCreateRequestSchema}）；
 *   ③ **attach 是双工**：`stdin` / `stdout` / `stderr` 三路 + 半关闭 + 取消 + 重连续接（{@link HOST_ATTACH_FRAME_KINDS}）；
 *   ④ **host 不碰 PG / 不读 `chat.active`**：所有归属与路由判断都在控制面，host 只执行。
 */

import { z } from 'zod'

import { SANDBOX_CONTRACTS } from './sandboxSpec.js'
import { containerDigestSchema } from './sandboxSpec.js'
import { releasePlatformSchema, sandboxRuntimeBucketSchema } from './artifactCatalog.js'
import { ARTIFACT_GC_AGENT_SEGMENTS, ARTIFACT_GC_KINDS } from './artifactGc.js'
import { sandboxSpecSchema } from './sandboxSpec.js'
import { normalizeWorkspacePath, workspaceColdKey } from './workspace.js'

/**
 * Host API 的契约版本（进 `release.json.contracts.hostApi`）。
 *
 * 版本 2（P1-25b-3）：`create` 的请求体加 `requestId`（"同一次请求的重试"去重，**不参与归属**），
 * 并新增 {@link hostContainerListRequestSchema}（`list` 从"无参 GET"收紧为"列出**本机**容器 + 可选
 * 与会话核对"）。两处都是**加字段**，但按 `sandboxSpec.ts` 的同一纪律 —— 加字段就升版本，
 * 好让还没升级的 host **明确拒绝**而不是静默忽略。
 *
 * 版本 3（P1-25b-4）：attach 真正落地 ⇒ 补齐"拒绝原因"枚举（`rejected.reason` 从 4 种扩到
 * {@link HOST_ATTACH_REJECT_REASONS}）与 fencing 判据的**唯一实现**（{@link hostAttachFencingVerdict}）。
 * 这是状态机语义的补齐（旧 host 的 attach 恒 501，控制面从它那里永远拿不到这些原因）。
 *
 * 版本 4（P1-25b-5）：`POST /host/egress/policy` 真正落地（策略由控制面下发、host 回报 `revision`），
 * 新增 `GET /host/sidecars`；`/host/health` 增加**可选** `egressRevision`。
 * 升版本的理由同 b-3：旧 host 的 egress 端点恒 501，控制面据此判断"这台还不能收策略"，
 * 新控制面只往外送 `hostApi=4` 的 host 时不必猜。
 *
 * 版本 5（P1-25d-1）：workspace 数据面在 host 落地 —— 新增 `edit / zip / archive / preview` 四条，
 * `read / list / stat / quota` 由占位形状收紧为真实契约（`version` 是**内容哈希**、CAS 冲突允许
 * `currentVersion=null`）。旧 host 对这些路径恒 501，控制面据此判"这台还不能接管 workspace 字节"。
 *
 * 版本 6（P1-25d-2）：workspace 冷备 / 恢复 / 清理 —— `flush / backup / restore / gc` 从占位变成
 * 真实契约；watcher 变化经 host 签名回调（`/internal/workspace/events`）交给控制面落库与广播。
 * 旧 host 的 flush 恒 501，控制面据此判"这台还不能保证冷备 RPO"。
 *
 * 版本 7（P1-25d-3）：控制面数据面切换所需的**字节对等**补齐 —— `root`（宿主根 / bind 源）、
 * `write-bytes`（上传 / 二进制回滚）、`delete`、`move`，以及 Skill 副本的 `skills/probe` /
 * `skills/apply`。旧 host 缺这些路径 ⇒ 控制面明确回 501 / 走 local 分支，而不是静默少写一个文件。
 *
 * 版本 8（P1-25f-1）：制品 GC 落地 —— 新增 `POST /host/artifacts/gc`（控制面下发动态 runtime
 * 存活集；host 再合并 manifest 与容器 label 后回收 runtime / toolbox / agent 的镜像与物化目录）。
 * 旧 host 对该路径恒 501 ⇒ 控制面只保留清理计划、不误删本地字节。
 */
export const HOST_API_CONTRACT_VERSION = SANDBOX_CONTRACTS.hostApi

/**
 * 路径表（**唯一一份**：host 路由注册、控制面客户端、回调白名单都从它取）。
 *
 * ⚠️ 这些是 **host 自己的** API 路径。容器发给 host listener 的 `/api/sandbox/*`（§8.2 / §9）
 * 是**另一套**路径（回调中转），不在本表里 —— 它由 `sandbox-host/src/callback/**` 在阶段 b 定义。
 */
export const HOST_API_ROUTES = Object.freeze({
  health: '/host/health',
  createContainer: '/host/containers/create',
  startContainer: '/host/containers/start',
  stopContainer: '/host/containers/stop',
  removeContainer: '/host/containers/remove',
  listContainers: '/host/containers/list',
  attach: '/host/containers/attach',
  exec: '/host/containers/exec',
  workspaceRoot: '/host/workspace/root',
  workspaceRead: '/host/workspace/read',
  workspaceWrite: '/host/workspace/write',
  workspaceWriteBytes: '/host/workspace/write-bytes',
  workspaceDelete: '/host/workspace/delete',
  workspaceMove: '/host/workspace/move',
  workspaceEdit: '/host/workspace/edit',
  workspaceList: '/host/workspace/list',
  workspaceStat: '/host/workspace/stat',
  workspaceZip: '/host/workspace/zip',
  workspaceArchive: '/host/workspace/archive',
  workspacePreview: '/host/workspace/preview',
  workspaceQuota: '/host/workspace/quota',
  workspaceFlush: '/host/workspace/flush',
  workspaceBackup: '/host/workspace/backup',
  workspaceRestore: '/host/workspace/restore',
  workspaceGc: '/host/workspace/gc',
  skillsProbe: '/host/skills/probe',
  skillsApply: '/host/skills/apply',
  artifactPull: '/host/artifacts/pull',
  artifactList: '/host/artifacts/list',
  artifactGc: '/host/artifacts/gc',
  capacity: '/host/capacity',
  capacityRelease: '/host/capacity/release',
  egressPolicy: '/host/egress/policy',
  sidecars: '/host/sidecars',
  catalog: '/host/catalog',
})
export type HostApiRoute = (typeof HOST_API_ROUTES)[keyof typeof HOST_API_ROUTES]

// ═════════════════════════════ 签名信封 ═════════════════════════════

/**
 * 签名信封的**公共字段**（§9：`hostId + timestamp + nonce + requestId`）。
 *
 * · 控制面 → host：`hostId` 是目标 host；host 按自己持有的密钥验签并**拒绝重放**（nonce 缓存窗口）。
 * · host → 控制面（回调 / 心跳）：按 `hostId` 找公钥验签。
 *
 * ⚠️ 只放**元数据**，签名串本身（`X-Host-Signature` 头）不进 JSON 体 —— 否则签了又要改体，
 *    形成常见的"验签通过但体被换过"。
 */
export const hostSignedEnvelopeFields = Object.freeze({
  /** 目标 / 来源 host 的 id（= `sandbox:host:{hostId}` 的键后缀） */
  hostIdHeader: 'x-host-id',
  /** epoch 毫秒；与本地时钟差超过窗口即拒（窗口由 host 配置） */
  timestampHeader: 'x-host-timestamp',
  /** 一次性随机串（host 侧按窗口做 LRU 去重） */
  nonceHeader: 'x-host-nonce',
  /** 同一请求的重试标识（**只做同一次请求去重**，不参与归属判定） */
  requestIdHeader: 'x-host-request-id',
  /** 十六进制 HMAC（算法在阶段 b 定死，本契约只要求"确定性 + 覆盖 body"） */
  signatureHeader: 'x-host-signature',
})

// ═════════════════════════════ 容器生命周期 ═════════════════════════════

/**
 * `POST /host/containers/create` 的请求体：规格（`SandboxSpec` 自身也带一份 `requestId`）+ 本次请求的重试标识。
 *
 * ⚠️ 只有一个 `requestId`，**两份必须逐字相等**（{@link hostCreateRequestIdsMatch}）：`spec` 里那份
 *    跟着规格走（`SandboxSpec` 契约固定），外面这份是"这次 HTTP 请求"的。两份不一致 ⇒ 拒绝 400
 *    —— 那说明调用方把"上次的规格"和"这次的请求 id"拼在了一起，此时**去重会命中错的那一条**。
 */
export const hostCreateRequestSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  requestId: z.string().trim().min(1).max(120),
  spec: sandboxSpecSchema,
})
export type HostCreateRequest = z.infer<typeof hostCreateRequestSchema>

/** `spec.requestId` 与信封里的 `requestId` 是否一致（不一致 ⇒ 400，见上面的 ⚠️） */
export function hostCreateRequestIdsMatch(request: HostCreateRequest): boolean {
  return request.requestId === request.spec.requestId
}

/**
 * `POST /host/containers/create` 的 `data`。
 *
 * 三种形态**互斥**（判别字段 `outcome`）：
 *   · `created` —— 新建了容器；
 *   · `reused` —— 命中归属 + 四维 label 全匹配，直接复用（**同时是 §3.3 的幂等规则 ① 的唯一出口**）；
 *   · `queued` —— 名额满、排队（`position` 从 1 开始 = 下一个）。
 *     排队后要么 host 主动回调控制面，要么控制面轮询 —— 这是阶段 b 的编排细节，契约只给形状。
 */
export const hostCreateResultSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('created'),
    containerId: z.string().trim().min(1),
    /** 本次 create 占用了一个名额（`false` = 复用/替换时不新增） */
    capacityAcquired: z.boolean(),
  }),
  z.object({
    outcome: z.literal('reused'),
    containerId: z.string().trim().min(1),
    /** 复用时**不**新增占用 */
    capacityAcquired: z.literal(false),
  }),
  z.object({
    outcome: z.literal('queued'),
    /** 位次（1 = 下一个） */
    position: z.number().int().positive(),
    /** 排队凭据（host 侧队列项 id；取消 / 查询用） */
    ticket: z.string().trim().min(1),
  }),
])
export type HostCreateResult = z.infer<typeof hostCreateResultSchema>

/** `POST /host/containers/start|stop|remove` 的请求体（都按 `containerId` 幂等） */
export const hostContainerRefSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  containerId: z.string().trim().min(1),
  /** 同一请求重试去重（不参与归属判定） */
  requestId: z.string().trim().min(1).max(120),
  /** `remove` 专用：强制删除（容器卡死时） */
  force: z.boolean().optional(),
})
export type HostContainerRef = z.infer<typeof hostContainerRefSchema>

/** 容器状态（host 自己维护，不是 docker 状态机的复刻 —— 只记控制面关心的那几个） */
export const HOST_CONTAINER_STATES = ['created', 'running', 'stopped', 'exited', 'removing', 'unknown'] as const
export type HostContainerStates = (typeof HOST_CONTAINER_STATES)[number]

/**
 * `GET /host/containers/list` 的一项。
 *
 * ★ 设计稿 §8.3「host 重启不删容器」：host 启动**只对齐本地账本并向控制面上报带 label 的容器清单**，
 * 由控制面按清单对账 `sandbox:owner` 与 DB 行。所以这一项必须带**完整的 label 表**，
 * 而不是只带 containerId。
 */
export const hostContainerSummarySchema = z.object({
  containerId: z.string().trim().min(1),
  /** 会话 id（从 label 读出；读不出来 ⇒ `null`，清单仍然要列出它 —— 它可能是个待回收的孤儿） */
  conversationId: z.string().trim().min(1).nullable(),
  state: z.enum(HOST_CONTAINER_STATES),
  labels: z.record(z.string(), z.string()),
  /** 镜像 top digest（从 docker 的 `RepoDigests` 读回；读不到 ⇒ `null`） */
  imageDigest: containerDigestSchema.nullable(),
  createdAt: z.number().int().positive().nullable(),
})
export type HostContainerSummary = z.infer<typeof hostContainerSummarySchema>

export const hostContainerListResultSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  containers: z.array(hostContainerSummarySchema),
})
export type HostContainerListResult = z.infer<typeof hostContainerListResultSchema>

/**
 * `GET /host/containers/list` 的查询参数（全部可选）。
 *
 * ★ 两种用法（都在 §8.3「向控制面上报带 label 的容器清单」里）：
 *   · **全量上报**：不带参数 ⇒ 列**本机**所有带 `doubulea.role=sandbox` label 的容器（含已退出、
 *     含 label 不全的孤儿 —— 控制面要靠它们对账 `sandbox:owner` 与 DB 行）；
 *   · **单会话核对**：带 `conversationId` ⇒ 只列该会话的容器。控制面用"`sandbox:owner` 指向我、但
 *     我本地没有它的容器"判出**账本空洞**（host 换机 / 容器被人手工删掉），而不是盲目再建一套。
 *
 * ⚠️ 命名与 `hostAttachOpenQuerySchema` 同款（`contractVersion` 用 `coerce`：HTTP 查询串里是字符串）。
 */
export const hostContainerListRequestSchema = z.object({
  contractVersion: z.coerce.number().int().positive().optional(),
  conversationId: z.string().trim().min(1).max(120).optional(),
})
export type HostContainerListRequest = z.infer<typeof hostContainerListRequestSchema>


// ═════════════════════════════ attach（双工） ═════════════════════════════

/**
 * attach 的名字：**进入容器主进程的 stdin/stdout/stderr**（pi 是容器主进程，§3.3）。
 *
 * 为什么要"双工"而不是"exec 一个 pi"：控制面若另起 `pi --mode rpc`，容器里会出现两个引擎，
 * 违反"会话即容器"（设计稿 §3.3 的注）。
 */
export const HOST_ATTACH_STREAMS = ['stdin', 'stdout', 'stderr'] as const
export type HostAttachStream = (typeof HOST_ATTACH_STREAMS)[number]

/**
 * 流式帧的种类（SSE / 分帧 JSONL 都按这个判别字段解）。
 *
 * · `ready` / `data` / `exit` 是 host 发的；
 * · `input` / `close-stdin` / `cancel` 是控制面**上行**的；
 * · `rejected` 只在 lease 被夺（fencing token 过期）时出现 —— 控制面必须据此 abort 本轮，
 *   **不能**"重连继续写"（否则两轮流会写进同一份历史）。
 */
export const HOST_ATTACH_FRAME_KINDS = [
  'ready',
  'data',
  'exit',
  'input',
  'close-stdin',
  'cancel',
  'rejected',
] as const
export type HostAttachFrameKind = (typeof HOST_ATTACH_FRAME_KINDS)[number]

/** attach 建立时的请求头 / 查询参数里必须带的东西（不含 body —— 它是流） */
export const hostAttachOpenQuerySchema = z.object({
  contractVersion: z.coerce.number().int().positive(),
  containerId: z.string().trim().min(1),
  /** 本次 attach 的 lease（控制面持有；host 按它做 fencing） */
  leaseId: z.string().trim().min(1).max(120),
  /**
   * fencing token（**只增**）：重新 attach 时必须 > 上一次已接受的 token。
   * 设计稿 §4：「锁到期/接管后旧 owner 的 attach 必须被拒绝」—— 判据就是这个单调计数。
   */
  fencingToken: z.coerce.number().int().nonnegative(),
})
export type HostAttachOpenQuery = z.infer<typeof hostAttachOpenQuerySchema>

/**
 * `rejected` 的原因（**只此一份**；host 发、控制面按它决定 abort 还是重连）。
 *
 * · `lease-lost` / `fencing-stale` —— 本连接不再是这个容器的主人（§4「锁到期/接管后旧 owner 的 attach
 *   必须被拒绝」）。控制面**必须 abort 本轮**，不能"重连继续写"；
 * · `stopped` —— 容器停着（先 `containers/start`，再 attach）；
 * · `unknown-container` —— 本机没有这个容器（控制面改派 host 或重建）；
 * · `contract` —— 契约版本不合（升级其中一侧）；
 * · `superseded` —— 同一 lease 已有**更新的 fencing token** 接了进来（重连续接的正常结局：
 *   旧连接被告知退位，新连接继续读）。
 */
export const HOST_ATTACH_REJECT_REASONS = ['lease-lost', 'fencing-stale', 'stopped', 'unknown-container', 'contract', 'superseded'] as const
export type HostAttachRejectReason = (typeof HOST_ATTACH_REJECT_REASONS)[number]

/**
 * 下行帧（host → 控制面）；`data` 是 **base64**（原始字节，避免 JSONL 转义地狱与编码漂移）。
 *
 * ★ `rejected` 之后 host **不会再发任何帧**，并关闭这条连接（半关闭 = 上行也不再用）。
 */
export const hostAttachFrameSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ready'), containerId: z.string().min(1) }),
  z.object({
    kind: z.literal('data'),
    stream: z.enum(HOST_ATTACH_STREAMS),
    data: z.string(),
  }),
  z.object({
    kind: z.literal('exit'),
    exitCode: z.number().int().nullable(),
    signal: z.string().nullable(),
  }),
  z.object({ kind: z.literal('rejected'), reason: z.enum(HOST_ATTACH_REJECT_REASONS) }),
])
export type HostAttachFrame = z.infer<typeof hostAttachFrameSchema>

/**
 * 上行帧（控制面 → host）。
 *
 * ★ 两端都是流 ⇒ 帧必须能表达"**半关闭**"：`close-stdin` 之后控制面**仍要读** stdout/stderr
 *   （容器主进程可能还要把剩下的输出写完、再退出）。反过来 host 在进程退出时只关下行。
 */
export const hostAttachInputFrameSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('input'), data: z.string() }),
  z.object({ kind: z.literal('close-stdin') }),
  z.object({
    kind: z.literal('cancel'),
    reason: z.enum(['user', 'client', 'lock-lost', 'timeout']),
  }),
])
export type HostAttachInputFrame = z.infer<typeof hostAttachInputFrameSchema>

/**
 * fencing 判据（**唯一一处**：host 的 attach 表与回归脚本共用）。
 *
 * 设计稿 §4：「锁到期/接管后旧 owner 的 attach 必须被拒绝」，同时 §3.3 又要求「owner 断开后可重连续接」
 * ⇒ 判据必须是 **(leaseId, fencingToken)** 这一对：
 *   · 同一个 lease 的新 token **必须严格更大**（`>`）—— 相等是重放（同一条连接被复制），更小是旧 owner 复活；
 *   · 换了 lease（新的持有者）⇒ token 只要求**非负**，不跟别人的计数比 —— 别人的 fencing 不是本 lease 的进度；
 *   · 被接受的 (lease, token) 是**累积**的：更大的 token 进来会把同一 lease 上更小的那一代标成 `superseded`。
 */
export function hostAttachFencingVerdict(input: {
  /** 该容器上已接受过的最高 fencing（按 lease 分组；没有 ⇒ 空表） */
  accepted: ReadonlyMap<string, number>
  leaseId: string
  fencingToken: number
}): 'accept' | 'fencing-stale' {
  const highest = input.accepted.get(input.leaseId)
  if (highest === undefined) return 'accept'
  return input.fencingToken > highest ? 'accept' : 'fencing-stale'
}

// ═════════════════════════════ exec ═════════════════════════════

/**
 * `POST /host/containers/exec`：stdout/stderr 流式、exitCode、timeout、可取消（§3.3）。
 *
 * ⚠️ 用法仅限"容器里的非主进程命令"（探活、附件落盘、git scan —— 设计稿 §六 的
 * `execInSandbox` 调用点）。**不要用它跑 pi**（见 attach 段注释）。
 */
export const hostExecRequestSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  containerId: z.string().trim().min(1),
  requestId: z.string().trim().min(1).max(120),
  /** 命令（argv 形态；**不经 shell 拼接**） */
  argv: z.array(z.string()).min(1).max(128),
  cwd: z.string().trim().startsWith('/').optional(),
  env: z.record(z.string(), z.string()).optional(),
  /** 墙钟上限（毫秒）；到点 ⇒ host 发 SIGKILL 并回 `timeout:true` */
  timeoutMs: z.number().int().positive().max(600_000).optional(),
  /** 容器内 uid（默认 = 沙箱 agent uid；skill 文件写入要对齐属主） */
  user: z.string().trim().min(1).optional(),
})
export type HostExecRequest = z.infer<typeof hostExecRequestSchema>

/** exec 的流式帧 */
export const HOST_EXEC_FRAME_KINDS = ['stdout', 'stderr', 'exit'] as const
export type HostExecFrameKind = (typeof HOST_EXEC_FRAME_KINDS)[number]

export const hostExecFrameSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('stdout'), data: z.string() }),
  z.object({ kind: z.literal('stderr'), data: z.string() }),
  z.object({
    kind: z.literal('exit'),
    exitCode: z.number().int().nullable(),
    signal: z.string().nullable(),
    timedOut: z.boolean(),
  }),
])
export type HostExecFrame = z.infer<typeof hostExecFrameSchema>

// ═════════════════════════════ capacity ═════════════════════════════

/**
 * 排队凭据（`hostCreateResultSchema` 的 `queued.ticket`，即 `create` 时 **host 分配的** host 侧队列项 id）。
 *
 * ★ 为什么**不是** `conversationId`：同一个会话可能先排队、再取消、再排一次；重试的 `create` 与"取消
 *   上一次排队"如果都按会话区分，就会互相顶掉（取消掉别人刚建的那一项）。`ticket` 是一次排队唯一
 *   对应的凭据 —— 取消/查询只认它。
 */
export const HOST_QUEUE_TICKET_PATTERN = /^q[0-9a-f]{16}$/u

/** `POST /host/capacity/release` 的 `data`（`released:false` = 什么都没释放，幂等成功） */
export const hostCapacityReleaseResultSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  released: z.boolean(),
  /** 释放后是否仍然占着名额（`cancel` 时排队项可能在释放的同一拍被提升成容器 ⇒ 仍占用） */
  freed: z.boolean(),
})
export type HostCapacityReleaseResult = z.infer<typeof hostCapacityReleaseResultSchema>

/** `GET /host/capacity`：名额与队列**同源**（§3.3：`acquire/release/queue position/cancel/heartbeat`） */
export const hostCapacitySchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  slotsUsed: z.number().int().nonnegative(),
  slotsTotal: z.number().int().nonnegative(),
  queueDepth: z.number().int().nonnegative(),
  sampledAt: z.number().int().positive(),
})
export type HostCapacity = z.infer<typeof hostCapacitySchema>

/** `POST /host/capacity/release`：控制面主动释放（容器已被别处回收 / 创建失败的回滚） */
export const hostCapacityReleaseSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  conversationId: z.string().trim().min(1),
  /** 排队的取消凭据（没有排队项时忽略） */
  ticket: z.string().trim().min(1).optional(),
})
export type HostCapacityRelease = z.infer<typeof hostCapacityReleaseSchema>

// ═════════════════════════════ artifacts（pull / 物化） ═════════════════════════════

/** 制品种类（`runtime` / `toolbox` / `agent` / 侧车）—— 决定物化到哪个根、要不要 `docker cp` */
export const HOST_ARTIFACT_KINDS = ['runtime', 'toolbox', 'agent', 'egress', 'relay', 'dockerCli', 'host'] as const
export type HostArtifactKind = (typeof HOST_ARTIFACT_KINDS)[number]

/**
 * `POST /host/artifacts/pull`：**唯一**的拉取入口（§3.3：不允许绕过接口手工 `docker pull` 后声称已安装）。
 */
export const hostArtifactPullRequestSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  requestId: z.string().trim().min(1).max(120),
  artifact: z.object({
    kind: z.enum(HOST_ARTIFACT_KINDS),
    /** 变体 id（`kind=runtime` 时必填；其余忽略） */
    variant: z.string().trim().min(1).max(200).optional(),
    digest: containerDigestSchema,
    /** 拉取用的仓库（`{repo}@{digest}` 拼接；缺省 ⇒ host 按自己的白名单前缀推断） */
    repo: z.string().trim().min(1).max(255).optional(),
    /**
     * **动态构建**的 runtime 属于哪个 base 桶（P1-25c：`sandbox_runtimes` 的 `baseDigest`）。
     *
     * 可选：manifest 基线不需要（host 自己就知道 base）；动态变体不带它时 host 按本机 manifest 的
     * base 登记。带上了就要求与 manifest 的 base **逐字相等**，否则拒绝 —— 旧 base 的运行时不能装到
     * 新 base 的 host 上。
     */
    baseDigest: containerDigestSchema.optional(),
    /** 动态 runtime 的 builder profile（只进 host catalog 的桶视图；缺省 `dynamic`） */
    builderProfileDigest: z.string().trim().min(1).max(200).optional(),
  }),
})
export type HostArtifactPullRequest = z.infer<typeof hostArtifactPullRequestSchema>

export const HOST_ARTIFACT_PULL_STATES = ['pulling', 'ready', 'failed'] as const
export type HostArtifactPullState = (typeof HOST_ARTIFACT_PULL_STATES)[number]

/** `POST /host/artifacts/pull` 的 `data`（进度可轮询同端点带 `requestId` 取回） */
export const hostArtifactPullResultSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  state: z.enum(HOST_ARTIFACT_PULL_STATES),
  kind: z.enum(HOST_ARTIFACT_KINDS),
  digest: containerDigestSchema,
  /** `state=ready` 时：物化目录（`{toolboxRoot}/{hex}` / `{agentRoot}/…`）；runtime 为 `null` */
  materializedPath: z.string().trim().min(1).nullable(),
  /** 进度 0..1（粗粒度） */
  progress: z.number().min(0).max(1),
  /** 失败原因（`state=failed` 时非空；给人看） */
  error: z.string().nullable(),
})
export type HostArtifactPullResult = z.infer<typeof hostArtifactPullResultSchema>

/** `GET /host/artifacts/list`：host 已安装的制品（**catalog 由 host 实例扫描上报**，不采信口头结论） */
export const hostArtifactListResultSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  runtimes: z.array(
    z.object({
      variant: z.string().trim().min(1),
      digest: containerDigestSchema,
      baseDigest: containerDigestSchema,
    }),
  ),
  toolbox: z.array(z.object({ digest: containerDigestSchema })),
  agent: z.array(z.object({ version: z.number().int().positive(), digest: containerDigestSchema })),
})
export type HostArtifactListResult = z.infer<typeof hostArtifactListResultSchema>

/**
 * `POST /host/artifacts/gc`（**P1-25f-1**）：制品 GC。
 *
 * 存活集由两段合成：**控制面额外给的**（动态构建的 runtime 桶；manifest 之外的"有人在用"）
 * ＋ host 自己看到的 `release.json` 与运行中容器 label。控制面**不**把"要删什么"直接下发给 host ——
 * 删除决策必须用 host 视角的引用计数（否则控制面不知道某台 host 上跑着旧 digest 的容器）。
 */
export const hostArtifactGcRequestSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  /** `true` = 只算计划、不删任何东西（管理页预演 / 排障） */
  dryRun: z.boolean().optional(),
  /** 额外存活集（manifest 之外的动态 runtime 桶等；三类分开，避免跨类误保留） */
  keep: z
    .object({
      runtimes: z.array(containerDigestSchema).max(10_000).optional(),
      toolbox: z.array(containerDigestSchema).max(1_000).optional(),
      agent: z.array(containerDigestSchema).max(2_000).optional(),
    })
    .optional(),
})
export type HostArtifactGcRequest = z.infer<typeof hostArtifactGcRequestSchema>

/** `POST /host/artifacts/gc` 的逐项回执（一条 = 一个 digest 在某一类制品下的证据） */
export const hostArtifactGcItemSchema = z.object({
  kind: z.enum(ARTIFACT_GC_KINDS),
  digest: containerDigestSchema,
  /** runtime 变体（manifest 能对上时给；老镜像只有 digest） */
  variant: z.string().trim().min(1).nullable(),
  /** agent 的两段（`kind=agent`；同 digest 可能同时有 seed / tools） */
  segments: z.array(z.enum(ARTIFACT_GC_AGENT_SEGMENTS)),
  imageRef: z.string().trim().min(1).nullable(),
  materializedPath: z.string().trim().min(1).nullable(),
  imageRemoved: z.boolean(),
  materializedRemoved: z.boolean(),
  failed: z.boolean(),
  message: z.string().max(400).nullable(),
})
export type HostArtifactGcItem = z.infer<typeof hostArtifactGcItemSchema>

export const hostArtifactGcResultSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  dryRun: z.boolean(),
  /** host 最终采用的存活集（manifest + 容器 label + 控制面额外项；排障用） */
  keep: z.object({
    runtimes: z.array(containerDigestSchema),
    toolbox: z.array(containerDigestSchema),
    agent: z.array(containerDigestSchema),
  }),
  items: z.array(hostArtifactGcItemSchema),
  /** 计划里要删的项数（`dryRun=true` 时也会如实给） */
  planned: z.number().int().nonnegative(),
  /** 真正删掉的项数（镜像或目录任一被删即计 1；`dryRun=true` 恒 0） */
  removed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
})
export type HostArtifactGcResult = z.infer<typeof hostArtifactGcResultSchema>

// ═════════════════════════════ 侧车 ═════════════════════════════

/**
 * `GET /host/sidecars`（**P1-25b-5**）：egress / relay / docker-cli 的状态。
 *
 * 用于管理页与排障：`egress` 由 host 按 digest 起停（`managed: true`），`relay` / `dockerCli` 由
 * 部署模板提供、host 只**如实上报**（`managed: false`）—— 设计稿 §5.1「侧车是独立制品，
 * 由 host 按 digest 拉起」里的 relay 因为要固定对外端口与沙箱网接入，仍归部署模板。
 */
export const hostSidecarStatuses = ['running', 'stopped', 'missing', 'stale', 'unknown'] as const
export type HostSidecarStatus = (typeof hostSidecarStatuses)[number]

export const hostSidecarSchema = z.object({
  artifact: z.enum(HOST_ARTIFACT_KINDS),
  /** `true` = 由 host 起停（egress）；`false` = 部署模板提供、host 只探测 */
  managed: z.boolean(),
  status: z.enum(hostSidecarStatuses),
  /** 期望的 digest（manifest `infra.*`） */
  digest: z.string().trim().min(1),
  detail: z.string().max(200).optional(),
})
export type HostSidecar = z.infer<typeof hostSidecarSchema>

/** `GET /host/sidecars` 的 `data` */
export const hostSidecarListResultSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  sidecars: z.array(hostSidecarSchema),
  /** 注册值里的 `sidecarsRunning`（与 `sidecars.ts#sidecarReadiness` 同一判据） */
  sidecarsRunning: z.boolean(),
})
export type HostSidecarListResult = z.infer<typeof hostSidecarListResultSchema>

// ═════════════════════════════ egress 策略下发 ═════════════════════════════

/**
 * `POST /host/egress/policy`（§9）：策略由**控制面下发**，host 不读库。
 *
 * ⚠️ 下发对象是**所有已注册 host（含 `ready=false`）**：cold start 时 egress 侧车还没起来，
 * 但策略必须先到（否则 egress 默认全拒，容器起来也出不了网）。
 * `revision` 由控制面单调递增，host 回报已应用的 revision ⇒ 管理页显示"已下发 / 滞后"。
 */
export const hostEgressPolicySchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  revision: z.number().int().nonnegative(),
  allow: z.array(z.string().trim().min(1)).max(2000),
  deny: z.array(z.string().trim().min(1)).max(2000),
  /** 模型池主机（egress 侧车要直连的 LLM 端点） */
  modelHosts: z.array(z.string().trim().min(1)).max(2000),
})
export type HostEgressPolicy = z.infer<typeof hostEgressPolicySchema>

/** `POST /host/egress/policy` 的 `data` */
export const hostEgressPolicyResultSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  /** host 实际应用到的 revision（可能小于请求里的 —— 侧车尚未热重载完成） */
  appliedRevision: z.number().int().nonnegative(),
})
export type HostEgressPolicyResult = z.infer<typeof hostEgressPolicyResultSchema>

// ═════════════════════════════ catalog / health ═════════════════════════════

/** `GET /host/catalog`：host 视角的 catalog 摘要（调度用；与注册值同源，但带桶信息） */
export const hostCatalogResultSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  hostPlatform: z.string().trim().min(1).max(64),
  supportedPlatforms: z.array(releasePlatformSchema).min(1),
  builderProfiles: z.array(z.string().trim().min(1)),
  buckets: z.array(
    sandboxRuntimeBucketSchema.extend({
      digest: containerDigestSchema,
    }),
  ),
})
export type HostCatalogResult = z.infer<typeof hostCatalogResultSchema>

/** `GET /host/health`：host 版本、磁盘水位、就绪度（`ready=false` 带 `detail`） */
export const hostHealthSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  hostId: z.string().trim().min(1),
  version: z.string().trim().min(1),
  ready: z.boolean(),
  detail: z.string().max(200).optional(),
  hostPlatform: z.string().trim().min(1).max(64),
  diskUsedBytes: z.number().int().nonnegative().nullable(),
  diskFreeBytes: z.number().int().nonnegative().nullable(),
  containerCount: z.number().int().nonnegative(),
  /**
   * host 已应用的 egress 策略 revision（**P1-25b-5 附加字段**；`null` = 还没下发过）。
   * 控制面据此在管理页显示"策略已下发 / 滞后"（§9）。老 host 不返回它 ⇒ 控制面按"未知"显示。
   * ⚠️ 附加字段**不升契约版本**：老控制面忽略未知字段、老 host 不返回它都不影响既有判据。
   */
  egressRevision: z.number().int().nonnegative().nullable().optional(),
})
export type HostHealth = z.infer<typeof hostHealthSchema>

// ═════════════════════════════ workspace（P1-25d-1 落地） ═════════════════════════════

/**
 * workspace 的读 / 写 / 编辑 / 枚举 / 预览（§8.2）。
 *
 * ★ **host 是字节与当前 version 的权威**（§8.3）：`version` 用不透明字符串，本批实现是
 *   `sha256:<hex>`（内容哈希）。控制面只负责鉴权 / 配额 / 元数据 / 审计，**不碰 FS**。
 * ★ `baseVersion` 是 **CAS 判据**：`null` = 要求文件不存在（新建）；字符串 = 必须等于当前版本。
 *   不匹配 ⇒ 结果里的 `outcome='conflict'`（控制面据此回 409，不覆盖）。
 * ★ 所有路径都是**工作区内归一化相对路径**（`/` 分隔、非空、无 `..`、无前导 `/`）；host 还会做
 *   `realpath` 包含性判定（符号链接逃逸 ⇒ 403）。
 * ★ `workspaceId` 会成为宿主目录名 ⇒ 契约层先挡掉 `/` / `\` / `..` / **点开头**（后者会落进 host 的 `.blobs` 等内部目录）。
 */

export const hostWorkspaceIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u, { message: 'invalid workspace id' })

/** Skill 宿主副本仍按**会话**键（设计稿 §4.1 推荐；与工作区共享正交） */
export const hostWorkspaceConversationIdSchema = hostWorkspaceIdSchema

/** 工作区内相对路径（**非空**；用于 read / write / stat / archive） */
export const hostWorkspaceRelativePathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => normalizeWorkspacePath(value) !== null, { message: 'invalid workspace path' })

/** 工作区内相对路径或根（`''` / 省略 = 工作区根；用于 list / zip） */
export const hostWorkspaceDirPathSchema = z
  .string()
  .max(1024)
  .refine((value) => value === '' || normalizeWorkspacePath(value) !== null, { message: 'invalid workspace path' })
  .optional()

export const hostWorkspacePathSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  workspaceId: hostWorkspaceIdSchema,
  path: hostWorkspaceRelativePathSchema,
})
export type HostWorkspacePath = z.infer<typeof hostWorkspacePathSchema>

export const hostWorkspaceReadResultSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  path: z.string().min(1),
  content: z.string(),
  /** 当前版本（不透明；写回时作为 `baseVersion`） */
  version: z.string().trim().min(1),
  size: z.number().int().nonnegative(),
  mime: z.string().trim().min(1),
  binary: z.literal(false),
})
export type HostWorkspaceReadResult = z.infer<typeof hostWorkspaceReadResultSchema>

export const hostWorkspaceWriteRequestSchema = hostWorkspacePathSchema.extend({
  content: z.string(),
  /** CAS 基线；`null` = 要求文件不存在（新建） */
  baseVersion: z.string().trim().min(1).nullable(),
})
export type HostWorkspaceWriteRequest = z.infer<typeof hostWorkspaceWriteRequestSchema>

/**
 * 写 / 编辑的结果（§8.2）：`conflict` 表示 `baseVersion` 不是当前版本（控制面据此回 409，不覆盖）。
 * `currentVersion=null` = 目标文件当前不存在（新建却给了非 null 基线，或覆盖却给了 null）。
 *
 * `archivedHash` / `archivedVersion`：被本次写**覆盖前**的旧内容（已存入 `.blobs` 的 sha256）；
 * 新建或旧内容与上一份归档一致时为 `null`。控制面可据此记录历史版本字节的引用。
 */
export const hostWorkspaceWriteResultSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('ok'),
    path: z.string().min(1),
    version: z.string().trim().min(1),
    size: z.number().int().nonnegative(),
    mime: z.string().trim().min(1),
    archivedHash: z.string().regex(/^[0-9a-f]{64}$/u).nullable(),
    archivedVersion: z.string().trim().min(1).nullable(),
  }),
  z.object({ outcome: z.literal('conflict'), currentVersion: z.string().trim().min(1).nullable() }),
])
export type HostWorkspaceWriteResult = z.infer<typeof hostWorkspaceWriteResultSchema>

/** 原子多改（与 pin `0.87.1` 内置 `edit` 的 `edits[]` 同形）；每条 `oldText` 必须在原文件里唯一出现 */
export const hostWorkspaceEditRequestSchema = hostWorkspacePathSchema.extend({
  baseVersion: z.string().trim().min(1),
  edits: z
    .array(z.object({ oldText: z.string().min(1), newText: z.string() }))
    .min(1)
    .max(100),
})
export type HostWorkspaceEditRequest = z.infer<typeof hostWorkspaceEditRequestSchema>

/** 编辑结果：`invalid` = 替换判据不成立（找不到 / 多处 / 重叠 / 空 edits），不是 CAS 冲突 */
export const hostWorkspaceEditResultSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('ok'),
    path: z.string().min(1),
    version: z.string().trim().min(1),
    size: z.number().int().nonnegative(),
    mime: z.string().trim().min(1),
    archivedHash: z.string().regex(/^[0-9a-f]{64}$/u).nullable(),
    archivedVersion: z.string().trim().min(1).nullable(),
  }),
  z.object({ outcome: z.literal('conflict'), currentVersion: z.string().trim().min(1).nullable() }),
  z.object({ outcome: z.literal('invalid'), reason: z.string().trim().min(1).max(500) }),
])
export type HostWorkspaceEditResult = z.infer<typeof hostWorkspaceEditResultSchema>

export const HOST_WORKSPACE_KINDS = ['file', 'dir', 'symlink'] as const
export type HostWorkspaceKind = (typeof HOST_WORKSPACE_KINDS)[number]

export const hostWorkspaceListRequestSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  workspaceId: hostWorkspaceIdSchema,
  path: hostWorkspaceDirPathSchema,
  /** `true` = 全量递归枚举（artifact 扫描 / 冷备计划用） */
  recursive: z.boolean().optional(),
  /** 是否给每条文件算 `version`（默认不读字节 ⇒ 大目录不做 N 次 sha256） */
  includeVersions: z.boolean().optional(),
  /** 本次最多返回多少条（1..100000；默认由 host 配置决定） */
  maxEntries: z.number().int().positive().max(100_000).optional(),
})
export type HostWorkspaceListRequest = z.infer<typeof hostWorkspaceListRequestSchema>

export const hostWorkspaceListEntrySchema = z.object({
  path: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(HOST_WORKSPACE_KINDS),
  /** 目录 / 符号链接没有可靠大小时为 `null` */
  size: z.number().int().nonnegative().nullable(),
  mtimeMs: z.number().nonnegative().nullable(),
  /** 只在 `includeVersions=true` 且是普通文件时给出 */
  version: z.string().trim().min(1).nullable(),
  hidden: z.boolean(),
})
export type HostWorkspaceListEntry = z.infer<typeof hostWorkspaceListEntrySchema>

export const hostWorkspaceListResultSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  path: z.string(),
  entries: z.array(hostWorkspaceListEntrySchema),
  /** 命中 `maxEntries` ⇒ 本次是截断结果（调用方要分批或提高上限） */
  truncated: z.boolean(),
})
export type HostWorkspaceListResult = z.infer<typeof hostWorkspaceListResultSchema>

export const hostWorkspaceStatResultSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  path: z.string().min(1),
  kind: z.enum(HOST_WORKSPACE_KINDS),
  size: z.number().int().nonnegative().nullable(),
  mtimeMs: z.number().nonnegative().nullable(),
  version: z.string().trim().min(1).nullable(),
  mime: z.string().trim().min(1).nullable(),
  binary: z.boolean().nullable(),
  hidden: z.boolean(),
})
export type HostWorkspaceStatResult = z.infer<typeof hostWorkspaceStatResultSchema>

/**
 * 工作区 / Skill 副本的宿主根（P1-25d-3 控制面切换）。
 *
 * ★ 控制面**不假设**宿主路径：bind mount 的 `Source` 必须由 host 报回来，否则多机 / 自定义
 *   `SANDBOX_HOST_WORKSPACE_ROOT` 下容器会挂到一个不存在的目录。`empty` 是"需要从冷备恢复"的判据
 *   （与 v1 `workspaceDirIsEmpty` 同口径）；查询本身会建目录。
 */
export const HOST_WORKSPACE_ROOTS = ['workspace', 'skill'] as const
export type HostWorkspaceRoot = (typeof HOST_WORKSPACE_ROOTS)[number]

export const hostWorkspaceRootRequestSchema = z
  .object({
    contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
    kind: z.enum(HOST_WORKSPACE_ROOTS).default('workspace'),
    /** `kind=workspace` 的归属键 */
    workspaceId: hostWorkspaceIdSchema.optional(),
    /** `kind=skill` 的归属键（Skill 宿主副本仍按会话，见设计稿 §4.1） */
    conversationId: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u, { message: 'invalid skill conversationId' })
      .optional(),
  })
  .refine((value) => (value.kind === 'skill' ? value.conversationId !== undefined : value.workspaceId !== undefined), {
    message: 'root requires workspaceId (workspace) / conversationId (skill)',
  })
export type HostWorkspaceRootRequest = z.infer<typeof hostWorkspaceRootRequestSchema>

export const hostWorkspaceRootResultSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  kind: z.enum(HOST_WORKSPACE_ROOTS),
  workspaceId: hostWorkspaceIdSchema.optional(),
  conversationId: hostWorkspaceIdSchema.optional(),
  /** 该 kind 的根（`{WORKSPACE_ROOT}` / `{SKILL_RUNTIME_ROOT}`） */
  rootPath: z.string().trim().min(1).startsWith('/'),
  /** 本 id 的绝对目录（可直接作为 bind mount 的 `Source`） */
  targetRoot: z.string().trim().min(1).startsWith('/'),
  /** `true` = 目录缺失或只有临时文件（需要从冷备恢复） */
  empty: z.boolean(),
})
export type HostWorkspaceRootResult = z.infer<typeof hostWorkspaceRootResultSchema>

/**
 * 二进制写（上传 / 回滚写回）：`content` 是 base64。CAS 语义与文本 `write` 逐字相同。
 * `overwrite=true` 时忽略 `baseVersion`（用户显式"把这个字节放到这个路径"）。
 */
export const hostWorkspaceWriteBytesRequestSchema = hostWorkspacePathSchema.extend({
  contentBase64: z.string(),
  baseVersion: z.string().trim().min(1).nullable(),
  overwrite: z.boolean().optional(),
})
export type HostWorkspaceWriteBytesRequest = z.infer<typeof hostWorkspaceWriteBytesRequestSchema>

/** 删除文件 / 目录（P1-25d-3）：删前会把**文件**的当前字节归档进 `.blobs` */
export const hostWorkspaceDeleteRequestSchema = hostWorkspacePathSchema.extend({
  recursive: z.boolean().optional(),
})
export type HostWorkspaceDeleteRequest = z.infer<typeof hostWorkspaceDeleteRequestSchema>

export const hostWorkspaceDeleteResultSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  path: z.string().min(1),
  kind: z.enum(['file', 'dir', 'missing']),
  deleted: z.boolean(),
})
export type HostWorkspaceDeleteResult = z.infer<typeof hostWorkspaceDeleteResultSchema>

/** 改名 / 移动（目标已存在 ⇒ 409 `target-exists`；不做隐式覆盖） */
export const hostWorkspaceMoveRequestSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  workspaceId: hostWorkspaceIdSchema,
  from: hostWorkspaceRelativePathSchema,
  to: hostWorkspaceRelativePathSchema,
})
export type HostWorkspaceMoveRequest = z.infer<typeof hostWorkspaceMoveRequestSchema>

export const hostWorkspaceMoveResultSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  from: z.string().min(1),
  to: z.string().min(1),
  size: z.number().int().nonnegative(),
  version: z.string().trim().min(1),
})
export type HostWorkspaceMoveResult = z.infer<typeof hostWorkspaceMoveResultSchema>

/** 目录打包为 zip（stored，不压缩）；响应体是 `application/zip`，错误仍是 JSON 信封 */
export const hostWorkspaceZipRequestSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  workspaceId: hostWorkspaceIdSchema,
  path: hostWorkspaceDirPathSchema,
})
export type HostWorkspaceZipRequest = z.infer<typeof hostWorkspaceZipRequestSchema>

/** 显式把当前文件字节归档进内容寻址历史（`.blobs/{workspaceId}/{sha256}`）；不修改文件 */
export const hostWorkspaceArchiveRequestSchema = hostWorkspacePathSchema
export type HostWorkspaceArchiveRequest = z.infer<typeof hostWorkspaceArchiveRequestSchema>

export const hostWorkspaceArchiveResultSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  path: z.string().min(1),
  version: z.string().trim().min(1),
  hash: z.string().regex(/^[0-9a-f]{64}$/u),
  bytes: z.number().int().nonnegative(),
  /** `false` = 相同内容已在历史存储里（内容寻址去重） */
  created: z.boolean(),
})
export type HostWorkspaceArchiveResult = z.infer<typeof hostWorkspaceArchiveResultSchema>

/**
 * 预览 / 下载字节：`path` = 当前文件，`hash` = 历史字节（归档里的 sha256）；**恰好给一个**。
 * 响应体是原始字节（`content-type` 由文件 MIME 决定），错误仍是 JSON 信封。
 */
export const hostWorkspacePreviewRequestSchema = z
  .object({
    contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
    workspaceId: hostWorkspaceIdSchema,
    path: hostWorkspaceRelativePathSchema.optional(),
    hash: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  })
  .refine((value) => (value.path === undefined) !== (value.hash === undefined), {
    message: 'exactly one of path / hash is required',
  })
export type HostWorkspacePreviewRequest = z.infer<typeof hostWorkspacePreviewRequestSchema>

/** 原始字节响应的头（zip 用 `fileNameHeader`；预览 / 下载用其余三项） */
export const HOST_WORKSPACE_RAW_HEADERS = Object.freeze({
  /** 当前 / 历史版本（`sha256:<hex>`） */
  version: 'x-workspace-version',
  /** `true` = 内容含 NUL（二进制） */
  binary: 'x-workspace-binary',
  /** 字节数（便于控制面在上限内提前拒绝） */
  size: 'x-workspace-size',
  /** zip / 下载的落盘文件名（UTF-8 百分号编码） */
  fileName: 'x-workspace-file-name',
  /** zip 实际打进包里的条目数 */
  entries: 'x-workspace-entries',
})

/** 配额快照（§8.2）：`files/bytes` 只算**源码口径**（依赖目录排除）；`rows` 含归档历史对象 */
export const hostWorkspaceQuotaSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  /** 活文件数（递归、排除依赖目录 / 临时文件 / 符号链接） */
  files: z.number().int().nonnegative(),
  /** 近似行数 = 活文件 + 内容寻址归档对象数（host 无 DB，用它兜住"建了删、删了建"的墓碑增长） */
  rows: z.number().int().nonnegative(),
  /** 源码字节（不含依赖目录；不含归档对象） */
  bytes: z.number().int().nonnegative(),
  /** `.blobs` 里的历史对象数 */
  archivedFiles: z.number().int().nonnegative(),
  /** 本次扫描覆盖的工作区数（单工作区查询时为 1） */
  workspaces: z.number().int().nonnegative(),
})
export type HostWorkspaceQuota = z.infer<typeof hostWorkspaceQuotaSchema>

/** 配额查询：省略 `workspaceId` ⇒ 跨工作区全量扫描（只在 host 做，控制面不碰 FS） */
export const hostWorkspaceQuotaRequestSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  workspaceId: hostWorkspaceIdSchema.optional(),
})
export type HostWorkspaceQuotaRequest = z.infer<typeof hostWorkspaceQuotaRequestSchema>

// ═════════════════════════════ Skill 宿主副本（P1-25d-3 控制面切换） ═════════════════════════════

/** 一次探测里的路径（相对 Skill 副本根；`''` = 根本身） */
export const hostSkillPathSchema = z
  .string()
  .max(1024)
  .refine((value) => value === '' || normalizeWorkspacePath(value) !== null, { message: 'invalid skill path' })

export const hostSkillProbeRequestSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  conversationId: hostWorkspaceConversationIdSchema,
  /** 要 `lstat` 的相对路径（目录 / 链接）；不递归 */
  paths: z.array(hostSkillPathSchema).max(10_000).default([]),
  /** 是否读 `manifest.json` 原文（控制面用它判指纹） */
  includeManifest: z.boolean().optional(),
  /** 额外列出这些目录（相对副本根）的直接子项名（`current/` 清理旧链接用） */
  listPaths: z.array(hostSkillPathSchema).max(64).optional(),
})
export type HostSkillProbeRequest = z.infer<typeof hostSkillProbeRequestSchema>

export const hostSkillProbeEntrySchema = z.object({
  path: z.string(),
  kind: z.enum(['file', 'dir', 'symlink', 'missing']),
  size: z.number().int().nonnegative().nullable(),
  mtimeMs: z.number().nonnegative().nullable(),
  /** `kind=symlink` 时的链接原文（相对目标）；否则 `null` */
  linkTarget: z.string().nullable(),
})
export type HostSkillProbeEntry = z.infer<typeof hostSkillProbeEntrySchema>

export const hostSkillProbeResultSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  conversationId: hostWorkspaceConversationIdSchema,
  rootPath: z.string().trim().min(1).startsWith('/'),
  conversationRoot: z.string().trim().min(1).startsWith('/'),
  entries: z.array(hostSkillProbeEntrySchema),
  /** `manifest.json` 的**原文**（缺失 / 不可读 ⇒ `null`；解析 / 形状校验在控制面） */
  manifest: z.string().nullable(),
  /** 根目录下的直接子项名（reaper / 旧链接清理用；缺失 ⇒ 空数组） */
  rootEntries: z.array(z.string()),
  /** `listPaths` 里各目录的直接子项名（键 = 请求里的路径；读不到 ⇒ 空数组） */
  dirEntries: z.record(z.string(), z.array(z.string())),
})
export type HostSkillProbeResult = z.infer<typeof hostSkillProbeResultSchema>

/**
 * Skill 副本的**有序**批量写（控制面只发"要变成什么"，路径判据与属主对齐在 host）。
 *
 * 操作按数组顺序执行（`mkdir → write… → rename` 的顺序就是正确性）；任一步失败 ⇒ 整批停在失败处并
 * 返回 `failedAt`，控制面据此重试 / 清理临时目录（与本地 `skillSync.ts` 的 staging 同名同语义）。
 */
export const HOST_SKILL_OPERATIONS = ['mkdir', 'write', 'remove', 'rename', 'symlink', 'purge'] as const
export type HostSkillOperation = (typeof HOST_SKILL_OPERATIONS)[number]

export const hostSkillOperationSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('mkdir'), path: hostWorkspaceRelativePathSchema, mode: z.number().int().positive().optional() }),
  z.object({
    op: z.literal('write'),
    path: hostWorkspaceRelativePathSchema,
    contentBase64: z.string(),
    mode: z.number().int().positive().optional(),
  }),
  z.object({ op: z.literal('remove'), path: hostSkillPathSchema, recursive: z.boolean().optional() }),
  z.object({ op: z.literal('rename'), from: hostWorkspaceRelativePathSchema, to: hostWorkspaceRelativePathSchema }),
  z.object({ op: z.literal('symlink'), path: hostWorkspaceRelativePathSchema, target: z.string().min(1).max(2048) }),
  z.object({ op: z.literal('purge') }),
])
export type HostSkillOperationInput = z.infer<typeof hostSkillOperationSchema>

export const hostSkillApplyRequestSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  conversationId: hostWorkspaceConversationIdSchema,
  operations: z.array(hostSkillOperationSchema).min(1).max(10_000),
})
export type HostSkillApplyRequest = z.infer<typeof hostSkillApplyRequestSchema>

export const hostSkillApplyResultSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  conversationId: hostWorkspaceConversationIdSchema,
  applied: z.number().int().nonnegative(),
  /** 失败发生在第几条（0 起）以及可读原因；全部成功 ⇒ `null` */
  failedAt: z.number().int().nonnegative().nullable(),
  error: z.string().max(500).nullable(),
  rootPath: z.string().trim().min(1).startsWith('/'),
  conversationRoot: z.string().trim().min(1).startsWith('/'),
})
export type HostSkillApplyResult = z.infer<typeof hostSkillApplyResultSchema>

// ═════════════════════════════ workspace 冷备 / watcher 回调（P1-25d-2） ═════════════════════════════

/**
 * host watcher → 控制面的**回调路径**（§8.2：「watcher 经 host 签名回调把事件发给控制面」）。
 *
 * ⚠️ 不在 `HOST_API_ROUTES` 里：那是**控制面 → host** 的签名 API；本路径是 **host → 控制面**
 *   的内部入口（`/internal/workspace/*`，由控制面验 host 签名，不挂用户会话）。
 */
export const HOST_WORKSPACE_CALLBACK_ROUTES = Object.freeze({
  events: '/internal/workspace/events',
})

/** watcher 观察到的一条变化（`hash/size` 对删除为 `null`） */
export const hostWorkspaceWatcherEventSchema = z.object({
  type: z.enum(['created', 'updated', 'deleted']),
  path: hostWorkspaceRelativePathSchema,
  /** 内容 sha256（hex）；删除事件为 `null` */
  hash: z.string().regex(/^[0-9a-f]{64}$/u).nullable(),
  size: z.number().int().nonnegative().nullable(),
  mtimeMs: z.number().nonnegative().nullable(),
})
export type HostWorkspaceWatcherEvent = z.infer<typeof hostWorkspaceWatcherEventSchema>

/**
 * 一批 watcher 事件（一个会话一批）。
 *
 * `rootPath` 是 host 上的会话根（控制面第一次见到这个工作区时用它填 `workspaces.root_path`，
 * 后续以控制面行为准）—— host 不连 PG，不猜控制面的元数据。
 */
export const hostWorkspaceWatcherBatchSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  hostId: z.string().trim().min(1).max(200),
  workspaceId: hostWorkspaceIdSchema,
  rootPath: z.string().trim().min(1).max(2048).startsWith('/'),
  batchId: z.string().trim().min(1).max(120),
  events: z.array(hostWorkspaceWatcherEventSchema).min(1).max(1000),
})
export type HostWorkspaceWatcherBatch = z.infer<typeof hostWorkspaceWatcherBatchSchema>

export const hostWorkspaceWatcherResultSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  /** 控制面实际落库的事件数（幂等重试时为 0） */
  applied: z.number().int().nonnegative(),
  /** `workspaceId` 在控制面不存在（孤儿目录）⇒ 整批跳过 */
  unknownWorkspace: z.boolean(),
})
export type HostWorkspaceWatcherResult = z.infer<typeof hostWorkspaceWatcherResultSchema>

/** 冷备上传计划里的一条：`key` 必须与本会话的内容寻址键逐字相等（host 再核一次，防越权写别的前缀） */
export const hostWorkspaceBackupItemSchema = z.object({
  hash: z.string().regex(/^[0-9a-f]{64}$/u),
  key: z.string().trim().min(1).max(512),
})
export type HostWorkspaceBackupItem = z.infer<typeof hostWorkspaceBackupItemSchema>

export const hostWorkspaceBackupRequestSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  workspaceId: hostWorkspaceIdSchema,
  items: z.array(hostWorkspaceBackupItemSchema).min(1).max(10_000),
})
export type HostWorkspaceBackupRequest = z.infer<typeof hostWorkspaceBackupRequestSchema>

/** 计划里的 `key` 是不是该会话该 hash 的唯一内容寻址键（**纯函数**；host 侧拒绝改前缀） */
export function hostWorkspaceBackupKeyMatches(workspaceId: string, item: { hash: string; key: string }): boolean {
  return item.key === workspaceColdKey(workspaceId, item.hash)
}

export const HOST_WORKSPACE_BACKUP_ITEM_STATUSES = ['uploaded', 'existing', 'missing', 'failed'] as const
export type HostWorkspaceBackupItemStatus = (typeof HOST_WORKSPACE_BACKUP_ITEM_STATUSES)[number]

export const hostWorkspaceBackupResultSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  workspaceId: hostWorkspaceIdSchema,
  attempted: z.number().int().nonnegative(),
  uploaded: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  items: z
    .array(
      z.object({
        hash: z.string().regex(/^[0-9a-f]{64}$/u),
        status: z.enum(HOST_WORKSPACE_BACKUP_ITEM_STATUSES),
        message: z.string().max(500).optional(),
      }),
    )
    .max(10_000),
})
export type HostWorkspaceBackupResult = z.infer<typeof hostWorkspaceBackupResultSchema>

/** flush：把去抖窗口里的冷备上行**立即做完**（turn 结束 / 停容器 / drain / 优雅停机） */
export const hostWorkspaceFlushRequestSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  /** 省略 = 全部会话（停容器 / 进程退出用） */
  workspaceId: hostWorkspaceIdSchema.optional(),
})
export type HostWorkspaceFlushRequest = z.infer<typeof hostWorkspaceFlushRequestSchema>

export const hostWorkspaceFlushResultSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  attempted: z.number().int().nonnegative(),
  uploaded: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  /** flush 后仍在队列里的条数（失败项会保留给下一轮重试） */
  pending: z.number().int().nonnegative(),
})
export type HostWorkspaceFlushResult = z.infer<typeof hostWorkspaceFlushResultSchema>

/** 恢复计划里的一条：按 hash 从 S3 取字节写回 `path` */
export const hostWorkspaceRestoreItemSchema = z.object({
  path: hostWorkspaceRelativePathSchema,
  hash: z.string().regex(/^[0-9a-f]{64}$/u),
})
export type HostWorkspaceRestoreItem = z.infer<typeof hostWorkspaceRestoreItemSchema>

export const hostWorkspaceRestoreRequestSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  workspaceId: hostWorkspaceIdSchema,
  items: z.array(hostWorkspaceRestoreItemSchema).min(1).max(100_000),
})
export type HostWorkspaceRestoreRequest = z.infer<typeof hostWorkspaceRestoreRequestSchema>

export const hostWorkspaceRestoreResultSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  workspaceId: hostWorkspaceIdSchema,
  restored: z.number().int().nonnegative(),
  missing: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
})
export type HostWorkspaceRestoreResult = z.infer<typeof hostWorkspaceRestoreResultSchema>

/** 清理计划：控制面先标记，host 删字节与 S3，回执后控制面再删 DB 行（§8.2） */
export const hostWorkspaceGcPlanSchema = z.object({
  workspaceId: hostWorkspaceIdSchema,
  /** 删 `{root}/{workspaceId}`（默认 true） */
  deleteLocal: z.boolean().default(true),
  /** 删 `{root}/.blobs/{workspaceId}`（默认 true） */
  deleteBlobs: z.boolean().default(true),
  /** 删 S3 前缀 `workspaces/{workspaceId}/blobs/`（默认 true） */
  deleteCold: z.boolean().default(true),
})
export type HostWorkspaceGcPlan = z.infer<typeof hostWorkspaceGcPlanSchema>

export const hostWorkspaceGcRequestSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  workspaces: z.array(hostWorkspaceGcPlanSchema).min(1).max(1000),
})
export type HostWorkspaceGcRequest = z.infer<typeof hostWorkspaceGcRequestSchema>

export const hostWorkspaceGcReceiptSchema = z.object({
  workspaceId: hostWorkspaceIdSchema,
  localRemoved: z.boolean(),
  blobsRemoved: z.boolean(),
  coldRemoved: z.number().int().nonnegative(),
  /** 本地 / S3 删除失败 ⇒ 控制面保留 DB 行，下一轮重试 */
  failed: z.boolean(),
  message: z.string().max(500).optional(),
})
export type HostWorkspaceGcReceipt = z.infer<typeof hostWorkspaceGcReceiptSchema>

export const hostWorkspaceGcResultSchema = z.object({
  contractVersion: z.literal(HOST_API_CONTRACT_VERSION),
  items: z.array(hostWorkspaceGcReceiptSchema).max(1000),
  failed: z.number().int().nonnegative(),
})
export type HostWorkspaceGcResult = z.infer<typeof hostWorkspaceGcResultSchema>

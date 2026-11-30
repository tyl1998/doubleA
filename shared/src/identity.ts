/**
 * 身份与注册键契约（P1-25a-1 / 阶段 a-4 的共享层部分）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §四（身份、注册与路由）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么单独一份（而不是继续只写死在 `backend/src/sandbox/owner.ts`）
 * ─────────────────────────────────────────────────────────────────────
 * v2 把"在线实例"拆成**两种角色**（控制面 `cp:instance` / 沙箱 host `sandbox:host`），于是同一批
 * 键有**三个方向的读者**：控制面写、网关读上游（`cp:instance`）、控制面读 host 能力（`sandbox:host`）、
 * 管理页读两边。各写一份键名/取值解析的下场与 `routerInstance.ts` 文件头写的一样 —— 静默。
 * ⇒ **键名与取值判据只此一处**。
 *
 * ⚠️ 本文件**零 IO**（不碰 Redis/PG/FS），只放常量、纯函数与 zod 形状 ⇒ 网关进程、host、回归脚本
 *    都能直接引用（同 `router.ts` / `routerInstance.ts`）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * ★ P1-25e-3 的切换结果
 * ─────────────────────────────────────────────────────────────────────
 * `cp:instance:*` 是网关**唯一**上游来源；`sandbox:instance:*` / `sandbox:drain:*` 已删除。
 * 网关的粘性来源是 `chat.active.controlPlaneId`（键名在 `router.ts`），`sandbox:owner` 只给
 * 控制面→host 用。`sandbox:host:*` 归真正的 host 进程，`cp:instance-drain:*` 给控制面摘流。
 */

import { z } from 'zod'

import { isAdvertiseAddr, isSandboxInstanceId } from './router.js'

// ───────────────────────────── id 形状 ─────────────────────────────

/** 注册在线的 id 是否合法（复用 v1 判据：非空、无空白、≤120） */
export { isSandboxInstanceId as isRegisteredId }

/** 控制面 / host / builder 三种身份 id（**同一判据**：它们都进 Redis 键后缀与日志字段） */
export function isControlPlaneId(value: unknown): value is string {
  return isSandboxInstanceId(value)
}
export function isSandboxHostId(value: unknown): value is string {
  return isSandboxInstanceId(value)
}
export function isBuilderId(value: unknown): value is string {
  return isSandboxInstanceId(value)
}

/** 默认 id 后缀里随机段的长度（8 位 hex ⇒ 同宿主多副本撞名的概率可忽略） */
const DEFAULT_ID_RANDOM_BYTES = 4
/** 拼接后总长上限（`isSandboxInstanceId` 同一口径） */
const DEFAULT_ID_MAX_LENGTH = 120

/** 取一段随机 hex（`crypto.getRandomValues` ⇒ 浏览器与 node 都能跑，不需要 `node:crypto`） */
function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength)
  globalThis.crypto.getRandomValues(bytes)
  let out = ''
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0')
  return out
}

/**
 * 生成**默认身份 id**：`{hostname}:{suffix}`（设计稿 §四"默认值不能再是裸 `hostname()`"）。
 *
 * 为什么不能再是裸 `hostname()`：同宿主起多副本时（容器里 hostname 常常相同）会**静默双 owner**
 * —— 两个进程都以为自己叫 `a`，对账互相误杀、网关把两边的上游合成一个。
 * 后缀有三种形态（前缀都不同，`parse` 能无歧义反解，也便于人眼区分来源）：
 *   · `'pid'` ⇒ `hostname:p<pid>`：**同一进程**内反复调用结果相同（可注入、便于断言）；
 *   · `'random'` ⇒ `hostname:r<8hex>`：每次调用新值（进程启动时算一次即可）。
 *
 * ⚠️ 只做**形状**保证，不做唯一性保证：唯一性由启动时的 `SET NX` 抢注兜底（见
 * `owner.ts#claimControlPlaneIdentity`；v1 的 `claimInstanceIdentity` 已在 P1-25e-3 删除）。
 * ⚠️ hostname 可能含 `.` / `_` / `-`，全在 `isSandboxInstanceId` 的允许范围内；长度超限时**截断
 * hostname** 而不是截断后缀（后缀是唯一性来源）。
 */
export function defaultIdentityId(input: {
  hostname: string
  suffix: 'pid' | 'random'
  pid?: number
}): string {
  const tail = input.suffix === 'pid' ? `p${input.pid ?? 0}` : `r${randomHex(DEFAULT_ID_RANDOM_BYTES)}`
  const base = input.hostname.trim()
  if (base === '') return tail
  const keep = Math.max(1, DEFAULT_ID_MAX_LENGTH - tail.length - 1)
  return `${base.slice(0, keep)}:${tail}`
}

// ───────────────────────────── 键名 ─────────────────────────────

/** 控制面上游注册表（网关读它；P1-25e-3 起**唯一**上游来源） */
export const CP_INSTANCE_KEY_PREFIX = 'cp:instance'
/**
 * 控制面摘流标记（P1-25e-3）：`cp:instance-drain:{controlPlaneId}` 存在 ⇒ 网关不再把它当**新**
 * 粘性 owner 的候选；已钉在它上面的流（`chat.active.controlPlaneId` 命中）仍照常转发。
 *
 * 与 `sandbox:host-drain:*` 分键：两者分别给网关（控制面）与控制面调度（host）读，混用会让
 * 滚动时把两类节点互相误判。键在不在就是判据（值不参与）。
 */
export const CONTROL_PLANE_DRAIN_KEY_PREFIX = 'cp:instance-drain'
/** 沙箱 host 注册表（控制面调度 / 管理页读它） */
export const SANDBOX_HOST_KEY_PREFIX = 'sandbox:host'
/**
 * host 摘流标记（P1-25b-7）：`sandbox:host-drain:{hostId}` 存在 ⇒ 控制面**不再把新会话**
 * 调度给这台；已钉住的会话（`sandbox:owner` 指向它）继续。语义与 v1 `sandbox:drain:*` 同款，
 * 但**刻意分键**：v1 的标记由网关读、只认 `sandbox:instance:*` 的实例 id，混用会让两代互相误判。
 */
export const SANDBOX_HOST_DRAIN_KEY_PREFIX = 'sandbox:host-drain'
/** 工作区归属（`workspace:owner:{conversationId}` = hostId） */
export const WORKSPACE_OWNER_KEY_PREFIX = 'workspace:owner'
/** 构建任务缓存视图（DB `build_jobs` 是权威） */
export const BUILD_JOB_KEY_PREFIX = 'build:job'
/** 构建幂等锁（跨副本去重） */
export const BUILD_LOCK_KEY_PREFIX = 'build:lock'
/** runtime catalog 缓存视图（DB `sandbox_runtimes` 是权威，按桶） */
export const RUNTIME_CATALOG_KEY_PREFIX = 'runtime:catalog'

/** `cp:instance:{controlPlaneId}` */
export function cpInstanceKey(controlPlaneId: string): string {
  return `${CP_INSTANCE_KEY_PREFIX}:${controlPlaneId}`
}

/** `cp:instance-drain:{controlPlaneId}`（网关读；P1-25e-3 起 backend rollout 写） */
export function controlPlaneDrainKey(controlPlaneId: string): string {
  return `${CONTROL_PLANE_DRAIN_KEY_PREFIX}:${controlPlaneId}`
}

/** `sandbox:host:{hostId}` */
export function sandboxHostKey(hostId: string): string {
  return `${SANDBOX_HOST_KEY_PREFIX}:${hostId}`
}

/** `sandbox:host-drain:{hostId}`（P1-25b-7 摘流标记；值不参与判定，键在 = 已摘流） */
export function sandboxHostDrainKey(hostId: string): string {
  return `${SANDBOX_HOST_DRAIN_KEY_PREFIX}:${hostId}`
}

/** `workspace:owner:{conversationId}` */
export function workspaceOwnerKey(conversationId: string): string {
  return `${WORKSPACE_OWNER_KEY_PREFIX}:${conversationId}`
}

/** `build:job:{buildId}` */
export function buildJobKey(buildId: string): string {
  return `${BUILD_JOB_KEY_PREFIX}:${buildId}`
}

/**
 * `build:lock:{idempotencyKey}`
 *
 * ⚠️ 幂等键里**必须含 `builderProfileDigest`**（设计稿 §7.3）：源配置不同的 builder 产出的 digest
 * 不同，共用一个 job 会把错 digest 写进 catalog。拼接规则见 `buildApi.ts#buildIdempotencyKey`。
 */
export function buildLockKey(idempotencyKey: string): string {
  return `${BUILD_LOCK_KEY_PREFIX}:${idempotencyKey}`
}

/**
 * `runtime:catalog:{variant}:{baseDigest}:{profileDigest}` —— **桶键**。
 *
 * bucket = `(variant, baseDigest, builderProfileDigest)`：每个桶最多一个 `current`；
 * 不同 profile 各占一个桶、互不覆盖（设计稿 §5.2）。基线 runtime 的 profile 记作
 * `release`（见 `artifactCatalog.ts#RELEASE_BUILDER_PROFILE`）。
 *
 * ⚠️ `baseDigest` / `profileDigest` 里不允许出现 `:`（digest 是 `sha256:<hex>` ⇒ 自带一个 `:`，
 * 所以这里**按 digest 的 hex 段拼**，由调用方传 `digestHex()` 的结果 —— 见
 * `artifactCatalog.ts#digestHex`）。格式不对时拼出来的键仍然是确定的（不存在歧义反解），
 * 只是人眼难读，因此这里不抛错。
 */
export function runtimeCatalogKey(bucket: { variant: string; baseDigest: string; builderProfileDigest: string }): string {
  return `${RUNTIME_CATALOG_KEY_PREFIX}:${bucket.variant}:${digestKeySegment(bucket.baseDigest)}:${digestKeySegment(bucket.builderProfileDigest)}`
}

/**
 * 把 digest / profile 摘要变成**键安全**的段：`sha256:<hex>` ⇒ `<hex>`；其它（如 `release`）原样保留
 * （只替换 `:`，避免把键的分隔符弄乱）。
 */
export function digestKeySegment(value: string): string {
  const trimmed = value.trim()
  return trimmed.startsWith('sha256:') ? trimmed.slice('sha256:'.length) : trimmed.replaceAll(':', '-')
}

// ───────────────────────────── 心跳 TTL ─────────────────────────────

/** 注册 TTL = 3× 心跳（设计稿 §四表：`cp:instance` / `sandbox:host` 都是 3× 心跳） */
export const REGISTRATION_TTL_HEARTBEATS = 3

/**
 * 注册键的存活秒数（`3 × 心跳`）。
 *
 * `0` = 关闭注册（心跳关掉的部署形态）⇒ 给一个**短** TTL（只够做启动同名自检），与 v1
 * `owner.ts#identityRegistrationTtlSec` 同口径：不能返回 0（`SET EX 0` 是语法错误）。
 */
export function registrationTtlSec(heartbeatSec: number): number {
  if (!Number.isFinite(heartbeatSec) || heartbeatSec <= 0) return 60
  return Math.max(1, Math.round(heartbeatSec)) * REGISTRATION_TTL_HEARTBEATS
}

/**
 * 注册键的**毫秒**形态（= {@link registrationTtlSec} × 1000）—— 心跳定时器的周期与"多久没续期算离线"
 * 都用它，**只此一处**换算，免得一侧按秒、一侧按毫秒。
 *
 * `heartbeatSec > 0` ⇒ 一个心跳周期；`≤ 0`（关闭心跳）⇒ 短兜底（同 `registrationTtlSec` 的 60s）。
 * 为什么"周期 = 一个心跳"而不是"周期 = TTL"：注册键要在**过期前**就被续上，周期必须短于 TTL；
 * 而"多久算离线"另由 {@link isSandboxHostRegistrationCurrent} 按 `3 × 心跳` 判。
 */
export function registrationHeartbeatMs(heartbeatSec: number): number {
  if (!Number.isFinite(heartbeatSec) || heartbeatSec <= 0) return 60_000
  return Math.max(1, Math.round(heartbeatSec)) * 1000
}

// ───────────────────────────── 注册值 ─────────────────────────────

/**
 * `cp:instance:{controlPlaneId}` 的值（设计稿 §四表第一行）。
 *
 * 网关**只**按 `advertiseAddr` 转发；其余字段给管理页与负载均衡用。
 * ⚠️ `ready=false` 的控制面**仍在上游表里**（可见），只是网关不给它派新会话 —— 与 v1 的实例
 * `ready` 语义一致（`discovery.ts#DiscoverySnapshot.unready`）。
 */
export const controlPlaneRegistrationSchema = z.object({
  controlPlaneId: z.string().trim().min(1).max(120),
  /** 网关回连的 `host:port` */
  advertiseAddr: z.string().trim().min(1).max(255),
  pid: z.number().int().positive(),
  host: z.string().trim().min(1).max(255),
  /** 负载快照（可缺：心跳关掉 / 采样失败 ⇒ `undefined`，按"没有负载"处理） */
  load: z
    .object({
      slotsUsed: z.number().int().nonnegative(),
      slotsTotal: z.number().int().nonnegative(),
      queueDepth: z.number().int().nonnegative(),
      /** 在飞的交互式流数（v1 的 `chatbotInFlight` 在 v2 改名） */
      chatInFlight: z.number().int().nonnegative(),
      sampledAt: z.number().int().positive(),
    })
    .optional(),
  ready: z.boolean(),
  /** 注册时刻（epoch ms，每次心跳续期都会刷新） */
  startedAt: z.number().int().positive(),
})
export type ControlPlaneRegistration = z.infer<typeof controlPlaneRegistrationSchema>

/** host 上报的 toolbox / agent 制品身份（注册值的一格） */
export const sandboxHostArtifactSchema = z.object({
  toolbox: z.object({ digest: z.string().trim().min(1) }),
  agent: z.object({ version: z.number().int().positive(), digest: z.string().trim().min(1) }),
})
export type SandboxHostArtifact = z.infer<typeof sandboxHostArtifactSchema>

/**
 * `sandbox:host:{hostId}` 的值（设计稿 §四表第二行）。
 *
 * ⚠️ `ready=false` 的 host **不接活**，但**仍要收到出网策略下发**（设计稿 §3.3 冷启动第 2 步），
 * 所以它照样注册（可见）、只是不被调度。
 */
export const sandboxHostRegistrationSchema = z.object({
  hostId: z.string().trim().min(1).max(120),
  /** host 签名 API 的基址（`http://…` / `https://…`） */
  hostApiUrl: z.string().trim().url(),
  capacity: z.object({
    slotsUsed: z.number().int().nonnegative(),
    slotsTotal: z.number().int().nonnegative(),
    queueDepth: z.number().int().nonnegative(),
  }),
  /** 本机**已安装**的 runtime：变体 id → digest（只报已安装的；未安装的不出现） */
  runtimes: z.record(z.string().min(1), z.string().min(1)),
  toolbox: z.object({ digest: z.string().trim().min(1) }),
  agent: z.object({ version: z.number().int().positive(), digest: z.string().trim().min(1) }),
  ready: z.boolean(),
  /** 未就绪的明细（`ready=false` 时给管理页看；如 `egress-image-missing`） */
  detail: z.string().max(200).optional(),
  hostPlatform: z.string().trim().min(1).max(64),
  /** 本机可达的 builder profile 摘要集合（调度只在这些桶里找 `current`，见设计稿 §5.2） */
  builderProfiles: z.array(z.string().trim().min(1).max(200)).optional(),
  /** 最近一次心跳时刻（epoch ms） */
  heartbeatAt: z.number().int().positive(),
})
export type SandboxHostRegistration = z.infer<typeof sandboxHostRegistrationSchema>

/**
 * 解析注册值（**永不抛错**）：形状不对 ⇒ `undefined`（调用方按"不在线"处理）。
 *
 * ⚠️ 值坏只丢**这一条**，不作废整张表（网关/管理页共用同一条纪律）。
 */
export function parseControlPlaneRegistration(
  raw: string | null | undefined,
  keyControlPlaneId?: string,
): ControlPlaneRegistration | undefined {
  const registration = parseRegistration(controlPlaneRegistrationSchema, raw, 'controlPlaneId', keyControlPlaneId)
  // 网关直接拿 `advertiseAddr` 转发 ⇒ **必须是 host:port**。少了端口会静默转发到 80（表现为
  // "实例不可达"），因此严格解析直接判无效；兼容补全见下面的 `...WithPort`。
  if (registration !== undefined && !isAdvertiseAddr(registration.advertiseAddr)) return undefined
  return registration
}

/**
 * 带**兼容补全**的控制面注册值解析：`advertiseAddr` 没写端口时用 `fallbackPort` 补上。
 *
 * 与旧 v1 注册值同款取舍：注册值由控制面心跳写（默认带端口），但手工配成 `b` 时不能因为
 * "端口没写"就把一台**在线**控制面当成离线。补全后的地址仍要能通过 `isAdvertiseAddr`。
 */
export function parseControlPlaneRegistrationWithPort(
  raw: string | null | undefined,
  fallbackPort: number,
  keyControlPlaneId?: string,
): ControlPlaneRegistration | undefined {
  if (typeof raw !== 'string') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const candidate = { ...(parsed as Record<string, unknown>) }
  const addr = candidate.advertiseAddr
  if (typeof addr === 'string' && /^[a-z0-9._-]+$/iu.test(addr.trim())) {
    candidate.advertiseAddr = `${addr.trim()}:${fallbackPort}`
  }
  return parseControlPlaneRegistration(JSON.stringify(candidate), keyControlPlaneId)
}

export function parseSandboxHostRegistration(
  raw: string | null | undefined,
  keyHostId?: string,
): SandboxHostRegistration | undefined {
  return parseRegistration(sandboxHostRegistrationSchema, raw, 'hostId', keyHostId)
}

/** 共享的"JSON 字符串 → schema 校验 → 校验 id 与键后缀一致"流程（两份注册值同款） */
function parseRegistration<T extends { controlPlaneId: string } | { hostId: string }>(
  schema: z.ZodType<T>,
  raw: string | null | undefined,
  idField: 'controlPlaneId' | 'hostId',
  keyId?: string,
): T | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  let decoded: unknown
  try {
    decoded = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) return undefined
  const parsed = schema.safeParse(decoded)
  if (!parsed.success) return undefined
  const id = (parsed.data as Record<string, unknown>)[idField]
  if (!isSandboxInstanceId(id)) return undefined
  if (keyId !== undefined && id !== keyId) return undefined
  return parsed.data
}

/**
 * 注册值里的 id **必须与键的后缀一致**：不一致说明键被人写坏了（或两代代码混跑）⇒ 当成不在线。
 * 单独一个函数是为了让回归脚本能逐条核对"这一条纪律"。
 */
export function registrationMatchesKey(
  key: string,
  id: string,
  prefix: string,
): boolean {
  return key === `${prefix}:${id}`
}

/**
 * 抢注结论（`SET NX` 的三种结果）—— `owner.ts#claimControlPlaneIdentity` 的语义在这里定型，
 * 好让 v2 的 `cp:instance` / `sandbox:host` 抢注与 v1 的实例抢注走**同一个判据**。
 *
 * · `'claimed'` —— 抢到了（键原本不存在）；
 * · `'takeover'` —— 键存在，但**同宿主**（旧进程已不在 / 容器里 pid 会复用）⇒ 接管；
 * · `'conflict'` —— 键存在且是**另一台机器**上的活实例 ⇒ 拒绝启动。
 */
export type IdentityClaimVerdict = 'claimed' | 'takeover' | 'conflict'

/** 抢注判据（纯函数）：同宿主 ⇒ 接管；不同宿主且键在线 ⇒ 冲突 */
export function identityClaimVerdict(input: {
  claimed: boolean
  /** 键里已存在的注册值（`undefined` = 值坏 / 读不到） */
  existingHost: string | undefined
  selfHost: string
}): IdentityClaimVerdict {
  if (input.claimed) return 'claimed'
  if (input.existingHost !== undefined && input.existingHost === input.selfHost) return 'takeover'
  return 'conflict'
}

// ───────────────────────────── 注册值构造（写侧单一实现） ─────────────────────────────

/**
 * 造一份 `cp:instance:{controlPlaneId}` 注册值（心跳与启动抢注**共用**这一处，免得两处字段漂移）。
 *
 * @param input.controlPlaneId 本副本 id（`CONTROL_PLANE_ID`）
 * @param input.advertiseAddr  网关回连地址
 * @param input.load           负载快照（可缺：采样失败 / 心跳关闭）
 * @param input.ready          `false` = 启动中（仍在表里可见，但网关不派新会话）
 * @param input.startedAt      注册时刻（epoch ms；每次心跳刷新）
 */
export function newControlPlaneRegistration(input: {
  controlPlaneId: string
  advertiseAddr: string
  pid: number
  host: string
  load?: ControlPlaneRegistration['load']
  ready: boolean
  startedAt: number
}): ControlPlaneRegistration {
  return {
    controlPlaneId: input.controlPlaneId,
    advertiseAddr: input.advertiseAddr,
    pid: input.pid,
    host: input.host,
    ...(input.load === undefined ? {} : { load: input.load }),
    ready: input.ready,
    startedAt: input.startedAt,
  }
}

/**
 * 造一份 `sandbox:host:{hostId}` 注册值（写侧单一实现，同 {@link newControlPlaneRegistration}）。
 *
 * 阶段 a 的 host 心跳**没有真实能力来源**（host 进程属阶段 b）⇒ 调用方给空能力 + `ready=false`，
 * 让"新键存在但不参与调度"这件事在管理页上如实可见。
 */
export function newSandboxHostRegistration(input: {
  hostId: string
  hostApiUrl: string
  capacity: SandboxHostRegistration['capacity']
  runtimes?: SandboxHostRegistration['runtimes']
  toolbox: SandboxHostRegistration['toolbox']
  agent: SandboxHostRegistration['agent']
  ready: boolean
  detail?: string
  hostPlatform: string
  builderProfiles?: SandboxHostRegistration['builderProfiles']
  heartbeatAt: number
}): SandboxHostRegistration {
  return {
    hostId: input.hostId,
    hostApiUrl: input.hostApiUrl,
    capacity: input.capacity,
    runtimes: input.runtimes ?? {},
    toolbox: input.toolbox,
    agent: input.agent,
    ready: input.ready,
    ...(input.detail === undefined ? {} : { detail: input.detail }),
    hostPlatform: input.hostPlatform,
    ...(input.builderProfiles === undefined ? {} : { builderProfiles: input.builderProfiles }),
    heartbeatAt: input.heartbeatAt,
  }
}

/**
 * 注册值是否**还在线**（按设计稿 §四：`3 × 心跳`，即 TTL 的宽度）。
 *
 * 为什么读侧要自己算一遍而不是只靠 Redis TTL：多机共用 Redis 时，`SCAN` 出来的键可能是
 * **别的部署**写的僵值（TTL 没到、但它的进程早死了 —— `heartbeatAt` 停在很久以前）。
 * 判据 = `now - heartbeatAt < ttlMs`；`heartbeatAt` 缺失/坏 ⇒ 按**离线**（不猜）。
 */
export function registrationFresh(input: {
  heartbeatAt: number | undefined
  now: number
  ttlMs: number
}): boolean {
  if (input.heartbeatAt === undefined || !Number.isFinite(input.heartbeatAt)) return false
  if (!Number.isFinite(input.now) || !Number.isFinite(input.ttlMs) || input.ttlMs <= 0) return false
  const age = input.now - input.heartbeatAt
  // 允许一点时钟回拨（`age < 0` 说明写侧时钟快一点）：仍算新鲜，但不因为"未来时刻"永远在线
  return age < input.ttlMs && age > -input.ttlMs
}

/** `sandbox:host` 注册值是否在线（= 心跳没超过 `3 × 心跳`） */
export function isSandboxHostRegistrationCurrent(
  registration: Pick<SandboxHostRegistration, 'heartbeatAt'> | undefined,
  now: number,
  heartbeatSec: number,
): boolean {
  if (registration === undefined) return false
  return registrationFresh({ heartbeatAt: registration.heartbeatAt, now, ttlMs: registrationTtlSec(heartbeatSec) * 1000 })
}

/** `cp:instance` 注册值是否在线（= `startedAt` 心跳没超过 `3 × 心跳`） */
export function isControlPlaneRegistrationCurrent(
  registration: Pick<ControlPlaneRegistration, 'startedAt'> | undefined,
  now: number,
  heartbeatSec: number,
): boolean {
  if (registration === undefined) return false
  return registrationFresh({ heartbeatAt: registration.startedAt, now, ttlMs: registrationTtlSec(heartbeatSec) * 1000 })
}

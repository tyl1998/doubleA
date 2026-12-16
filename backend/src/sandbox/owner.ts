/**
 * 会话→执行面目录 + 身份注册（**P1-14** 沙箱多机部署；**P1-9 · R9** 复用；**P1-25e-3** 收缩）
 *
 * 依据：`docs/子方案/沙箱多机部署.md`（§三 5 会话→实例目录 / §五 1 同名自检 / §八 4 实例发现）、
 *      `docs/子方案/Code模式工作区.md` §十六 B/C（钉机记录**早于建容器**、寿命**跟随工作区**）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么这里只有两张表、而且它们都是 Redis（不是 PG）
 * ─────────────────────────────────────────────────────────────────────
 * 容器归属是**运行期事实**（按需创建、可能落在任意实例），不是 `hash(会话) % N` 能算出来的 ⇒
 * 必须有一张登记表。放进 Redis 而不是 `sandboxes` 表，是因为：
 *   · 它是**软状态**（进程崩溃 / 实例下线后，由 TTL 自然摘除即可）—— 放 PG 会留下"指向死实例"
 *     的行，还得写一套对账去清；
 *   · 它是**路由的热路径**（每条粘性请求都要读）—— Redis 的一次 `GET` 比 DB 往返便宜得多。
 * `Sandbox.instanceId`（账本归属列，见 `prisma/schema.prisma`）仍落在 PG —— 那是"**曾经由谁创建**"
 * 的审计留痕，与"**此刻该去哪台**"是两问，刻意分开。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 三处 TTL 都是刻意的
 * ─────────────────────────────────────────────────────────────────────
 *   · **容器目录**（`handler=C`）：`SANDBOX_OWNER_TTL_SEC`（默认 2h），必须 > 容器空闲回收。
 *   · **工作区目录**（`handler=W`）：`retentionDays` 天 + 1h —— 工作区是**宿主本地盘**、寿命按天计
 *     （`Code模式工作区.md` §十六 C），用容器那 2h 会让"容器回收后会话被重钉、工作区留在原机"。
 *   · **实例注册**：`3 × 心跳`（`§八 4`）；关掉心跳时退化为一个短 TTL（仅够做启动同名自检）。
 *
 * ★ P1-25e-3：`sandbox:instance:*` 与 `sandbox:drain:*` 已删除。网关改读 `cp:instance:*` +
 *   `cp:instance-drain:*`，粘性改读 `chat.active.controlPlaneId`；本模块只保留
 *   **`sandbox:owner`**（控制面→host 目录）与 `cp:instance` / `sandbox:host` 注册键。
 *
 * ⚠️ 本模块是**唯一**写这些键的地方（同 `token.ts` 的纪律）：读出口可以有很多，写出口只此一个。
 */

import { hostname } from 'node:os'

import {
  cpInstanceKey,
  identityClaimVerdict,
  isSandboxInstanceId,
  newControlPlaneRegistration,
  parseControlPlaneRegistration,
  registrationHeartbeatMs,
  registrationTtlSec,
  workspaceOwnerKey,
  type InstanceLoad,
} from '@doubulea/shared'

import { config } from '../config.js'
import { getLogger } from '../infra/logger.js'
import {
  deleteRegistrationIfOwned,
  ensureRedisConnected,
  sandboxOwnerKey,
  writeControlPlaneRegistration,
} from '../infra/redis.js'
import { chatBotSlots } from '../orchestrator/load.js'

/** 目录项（`sandbox:owner:{id}` 的值）：值 = 实例 id；用 JSON 包一层以便将来扩字段 */
interface OwnerRecord {
  instanceId: string
  /** 写目录的时刻（epoch ms）—— 排障时能看出"这条钉了多久" */
  at: number
}

/** 身份心跳定时器（进程内；一条覆盖 `cp:instance` + 沙箱宿主时的 `sandbox:host`） */
let identityHeartbeatTimer: NodeJS.Timeout | undefined

// ───────────────────────────── 实例身份 ─────────────────────────────

/** 网关回连本实例的地址；未显式配置时由宿主名 + 监听端口拼出（`子方案` §四） */
export function instanceAdvertiseAddr(): string {
  return config.sandbox.instanceAdvertiseAddr ?? `${hostname()}:${config.port}`
}

/**
 * 本进程的**控制面副本 id**（P1-25a-4；设计稿 §四「`chat.active` 快照加 `controlPlaneId`」）。
 *
 * = `CONTROL_PLANE_ID`（默认 `hostname:p<pid>`，`shared#defaultIdentityId`）。
 * 它同时进两处：`chat.active` 快照的 `controlPlaneId`（写侧见 `orchestrator/sse.ts` / `scheduledRun.ts`）
 * 与 `cp:instance:{controlPlaneId}`（v2 网关上游表，本批起实际读写）。
 *
 * ⚠️ 它**不是** `config.sandbox.controlPlaneId`（legacy 执行面的账本 id）的别名：两者在部署里可以不同，
 *    但 P1-25e-3 起**网关只认 `controlPlaneId`**；`boundaryControlPlaneId` 是唯一出口。
 */
export function boundaryControlPlaneId(): string {
  return config.sandbox.controlPlaneId
}

/** 控制面 / host 注册键的 TTL（秒）：3 × 心跳（`shared#registrationTtlSec` 同一口径） */
export function identityRegistrationTtlSec(): number {
  return registrationTtlSec(config.sandbox.instanceHeartbeatSec)
}

/** 工作区钉机记录的 TTL（秒）：至少跟到工作区保留期之后（`§十六 C`） */
export function workspaceOwnerTtlSec(): number {
  return Math.max(config.sandbox.ownerTtlSec, config.workspace.retentionDays * 86_400 + 3_600)
}

// ═════════════════════════ 身份注册：cp:instance / sandbox:host（P1-25e-3 起唯一注册表）════════════════════════
//
// 设计稿 §四：控制面副本与控制面同进程 ⇒ `cp:instance` **恒写**（P1-25e-3 起也是网关唯一上游表）。
// 沙箱 host 注册值归**真正的 host 进程**（`sandbox-host/src/registration.ts`）；控制面在 legacy
// 执行面下仍以 `ready=false` 占位，让 rollback 窗口内的旧路径可见但不被调度。
//
// 两条硬约束：
//   ① **默认 id 带后缀**（`config` 里 `defaultIdentityId`）⇒ 同宿主多副本不会同名；
//   ② **启动 `SET NX` 抢注**：抢不到且**另一台机器**在线 ⇒ **拒绝启动**并打印冲突的注册值。
//      「同宿主 ⇒ 接管」的判据在 `shared#identityClaimVerdict`（容器里 pid 会复用）。

/**
 * 抢注 `cp:instance:{controlPlaneId}`（启动、起服务之前调用）。
 *   · 抢到 ⇒ `claimed`；同宿主 ⇒ `takeover`（继承旧 TTL，`startupReady=false` 时不续满）；
 *   · 异宿主 / 值不可读且键存在 ⇒ `conflict`（调用方**拒绝启动**）。
 *
 * @returns `{ ok:true }` 拿到（或接管）；`{ ok:false, heldBy }` 有同名活控制面在线（`heldBy` 是冲突原值）
 */
export async function claimControlPlaneIdentity(opts: {
  startupReady?: boolean
} = {}): Promise<{ ok: true; tookOver: boolean } | { ok: false; heldBy: string }> {
  const redis = await ensureRedisConnected()
  const id = config.sandbox.controlPlaneId
  const key = cpInstanceKey(id)
  const selfHost = hostname()
  const ttl = registrationTtlSec(config.sandbox.instanceHeartbeatSec)
  const registration = newControlPlaneRegistration({
    controlPlaneId: id,
    advertiseAddr: instanceAdvertiseAddr(),
    pid: process.pid,
    host: selfHost,
    ready: false,
    startedAt: Date.now(),
  })
  const claimed = await redis.set(key, JSON.stringify(registration), 'EX', ttl, 'NX')
  const existingRaw = claimed === null ? await redis.get(key) : null
  const existing = existingRaw === null ? undefined : parseControlPlaneRegistration(existingRaw)
  // ⚠️ 值坏（`existing === undefined`）时 `existingHost` 为 `undefined` ⇒ 纯判据按"冲突"（不猜）：
  //    宁可让运维清掉一条坏键再启动，也不误接管另一台机器。归属判据只在 `shared#identityClaimVerdict` 一处。
  const verdict = identityClaimVerdict({
    claimed: claimed !== null,
    existingHost: existing?.host,
    selfHost,
  })
  if (verdict === 'claimed') return { ok: true, tookOver: false }
  if (verdict === 'conflict') {
    // 值坏 / 异宿主：把**原始串**交给日志与上层（v1 的做法：打印冲突的那条注册值，便于运维定位）
    const heldBy = existing?.advertiseAddr ?? (existingRaw ?? '（值不可读）')
    return { ok: false, heldBy }
  }
  // 同宿主 ⇒ 接管（容器 pid 复用）。`startupReady=false` 时继承旧 TTL，避免"这次启动崩了"还占满一个 TTL。
  const remaining = opts.startupReady === false ? await redis.pttl(key) : -1
  if (remaining > 0) await redis.set(key, JSON.stringify(registration), 'PX', remaining, 'XX')
  else await redis.set(key, JSON.stringify(registration), 'EX', ttl, 'XX')
  getLogger().warn(
    { scope: 'cp:instance', controlPlaneId: id, previousHost: existing?.host, ttlInheritedMs: remaining > 0 ? remaining : null },
    '接管了同宿主上一个进程留下的同名 cp:instance 注册键（不同宿主仍拒启）',
  )
  return { ok: true, tookOver: true }
}

/**
 * 启动新身份心跳（P1-25a-4）：周期续期 `cp:instance:{controlPlaneId}`（**恒写**）。
 *
 * ★ P1-25e-4：`sandbox:host` 注册值**只由真正的 host 进程**写（控制面不再占位）。
 *
 * 为什么单独一条定时器而不是塞进 v1 的实例心跳：v1 心跳在**非沙箱宿主**（网关角色）上是停掉的，
 * 而 `cp:instance` 是**控制面身份**，与"本机跑不跑容器"无关 —— 让两条心跳共用一个开关会把
 * "控制面在线"和"沙箱宿主在线"这两件事重新绑回一起（那正是 v2 要拆开的）。
 *
 * @returns 是否真的启动了（`SANDBOX_INSTANCE_HEARTBEAT_SEC=0` 时返回 `false`，退化为由启动抢注值单次存活）
 */
export function startIdentityHeartbeat(): boolean {
  if (identityHeartbeatTimer !== undefined) return false
  const heartbeatSec = config.sandbox.instanceHeartbeatSec
  if (heartbeatSec <= 0) {
    getLogger().info('SANDBOX_INSTANCE_HEARTBEAT_SEC=0 ⇒ 不续期 cp:instance / sandbox:host（仅保留启动抢注值，靠 TTL 摘除）')
    return false
  }
  identityHeartbeatTimer = setInterval(() => {
    void refreshIdentityRegistrations('heartbeat')
  }, registrationHeartbeatMs(heartbeatSec))
  identityHeartbeatTimer.unref()
  getLogger().info(
    {
      controlPlaneId: config.sandbox.controlPlaneId,
      heartbeatSec,
    },
    '新身份心跳已启动（cp:instance 恒续）',
  )
  return true
}

/** 停新身份心跳并**按归属摘除** `cp:instance`（优雅退出；崩溃靠 TTL） */
export async function stopIdentityHeartbeat(): Promise<void> {
  if (identityHeartbeatTimer !== undefined) {
    clearInterval(identityHeartbeatTimer)
    identityHeartbeatTimer = undefined
  }
  try {
    await deleteRegistrationIfOwned(cpInstanceKey(config.sandbox.controlPlaneId), 'controlPlaneId', config.sandbox.controlPlaneId)
  } catch (error) {
    getLogger().debug({ err: error }, '退出时摘除新身份注册键失败（TTL 会兜底）')
  }
}

/** 续期控制面身份注册键（尽力而为：失败只 warn，下一拍再试） */
async function refreshIdentityRegistrations(scope: string): Promise<void> {
  const heartbeatSec = config.sandbox.instanceHeartbeatSec
  const ttl = registrationTtlSec(heartbeatSec)
  try {
    const load = sampleInstanceLoad(Date.now())
    const cp = newControlPlaneRegistration({
      controlPlaneId: config.sandbox.controlPlaneId,
      advertiseAddr: instanceAdvertiseAddr(),
      pid: process.pid,
      host: hostname(),
      // v1 的 `InstanceLoad`（`chatbotInFlight`）与 v2 的 `ControlPlaneLoad`（`chatInFlight`）字段名不同 ⇒ 显式改名
      load: {
        slotsUsed: load.slotsUsed,
        slotsTotal: load.slotsTotal,
        queueDepth: load.queueDepth,
        chatInFlight: load.chatbotInFlight,
        sampledAt: load.sampledAt,
      },
      // 控制面"就绪"：启动收尾前报 `ready=false`（网关据此剔候选）
      ready: startupReady,
      startedAt: Date.now(),
    })
    await writeControlPlaneRegistration(cpInstanceKey(config.sandbox.controlPlaneId), JSON.stringify(cp), ttl)
  } catch (error) {
    getLogger().warn({ err: error, scope: `cp:instance:${scope}` }, 'cp:instance 注册续期失败（下一拍再试）')
  }
}

/**
 * **启动阶段的就绪闸**：`false` 时心跳照常续期，但注册值里写 `ready=false` / `missing=['startup']`。
 *
 * 为什么需要：`app.listen()` 早于控制面启动收尾，这期间端口已经在接流量了。网关只按注册键在不在
 * 判断可用性 ⇒ 启动时**先以未就绪发布**（`ready=false`，网关剔除候选 + 路由请求返回 503），
 * 收尾完成后再翻成真实就绪。
 */
let startupReady = false

/** 对账完成（或确认无需对账）后调用：下一次心跳起按**真实**自检结果发布 */
export function isSandboxStartupReady(): boolean {
  return startupReady
}

export function markInstanceStartupReady(): void {
  startupReady = true
  // 立刻续一拍，让 `cp:instance.ready` 在下一次轮询前就翻成真实值（不必等一个完整心跳周期）。
  void refreshIdentityRegistrations('startup-ready')
}

/**
 * 采样本实例负载并挂到注册值上（P1-14 · R3；`子方案` §九·补 2.1）。
 *
 * v2 的容量 / 队列在 host，控制面本来没有本机名额册 ⇒ 沙箱三项恒为 0；控制面自己的负载只报
 * ChatBot 在飞数（网关的 P2C 仍能据此在副本间选较空闲的那台）。
 */
export function sampleInstanceLoad(now: number = Date.now()): InstanceLoad {
  return {
    slotsUsed: 0,
    slotsTotal: 0,
    queueDepth: 0,
    chatbotInFlight: chatBotSlots.inFlight,
    sampledAt: now,
  }
}

// ───────────────────────────── 会话 → 实例目录 ─────────────────────────────

/**
 * 写"容器目录"（**抢锁之后、建容器之前**，`子方案` §六 1）：`SET NX`，先到先得。
 *
 * ⚠️ `NX` 而非无条件 `SET`：并发首个 `/chat` 由 `chat.active:{id}` 锁串行化，登记只可能有一个赢家；
 * 输家读回已有值即可。**不设"NX 失败即冲突"**。
 *
 * @returns 写入之后目录里的实例 id（赢家是自己，输家读到自己的对手）
 */
export async function registerSandboxOwner(conversationId: string): Promise<string> {
  return await registerSandboxOwnerFor(conversationId, config.sandbox.controlPlaneId)
}

/**
 * 写目录到**指定**执行面（P1-25b-6：host 模式下 owner 的值 = hostId，不再是本控制面 id）。
 *
 * 语义与 {@link registerSandboxOwner} 逐字相同（`SET NX`、先到先得、返回最终值），只是把"用什么 id"
 * 变成显式参数 —— 这样 `Sandbox.instanceId` / `sandbox:owner` / 网关路由三处对"谁是执行面"只有一个答案。
 */
export async function registerSandboxOwnerFor(conversationId: string, instanceId: string): Promise<string> {
  const redis = await ensureRedisConnected()
  const key = sandboxOwnerKey(conversationId)
  const record: OwnerRecord = { instanceId, at: Date.now() }
  await redis.set(key, JSON.stringify(record), 'EX', config.sandbox.ownerTtlSec, 'NX')
  return (await readSandboxOwner(conversationId)) ?? instanceId
}

/**
 * 写"工作区目录"（**首次 code 触达 / 首次建工作区**，`§十六 B`）：寿命**跟随工作区**。
 *
 * 三态处理（不抢占别人的工作区）：
 *   · 键不存在 ⇒ `SET NX EX workspaceTtl`（首个触达者成为 owner）；
 *   · 键存在且 = 自己 ⇒ `EXPIRE workspaceTtl`（续到工作区寿命 —— 若此前是容器那 2h 的短 TTL，这里把它拉长）；
 *   · 键存在且 ≠ 自己 ⇒ **不动**（字节在那台机器上；网关会把后续 `/workspace*` 转发过去）。
 *
 * @returns 目录里最终生效的实例 id
 */
export async function ensureWorkspaceOwner(workspaceId: string): Promise<string> {
  const redis = await ensureRedisConnected()
  const key = workspaceOwnerKey(workspaceId)
  const existing = await readWorkspaceOwner(workspaceId)
  if (existing === undefined) {
    const record: OwnerRecord = { instanceId: config.sandbox.controlPlaneId, at: Date.now() }
    await redis.set(key, JSON.stringify(record), 'EX', workspaceOwnerTtlSec(), 'NX')
    return (await readWorkspaceOwner(workspaceId)) ?? config.sandbox.controlPlaneId
  }
  if (existing === config.sandbox.controlPlaneId) {
    await redis.expire(key, workspaceOwnerTtlSec())
  }
  return existing
}

/**
 * 写"工作区目录"到**指定执行面**（P1-25d-3 host 模式：值 = hostId，不是控制面 id）。
 *
 * 语义与 {@link ensureWorkspaceOwner} 逐字相同（键不存在 ⇒ `SET NX`；是自己 ⇒ 续到工作区寿命；
 * 是别人 ⇒ 不动），只把"用什么 id"变成显式参数。host 模式下工作区字节在 host 本机，
 * 控制面 id 写进这个键会让后续读 / 删都找不到 host。
 */
export async function ensureWorkspaceOwnerFor(workspaceId: string, instanceId: string): Promise<string> {
  const redis = await ensureRedisConnected()
  const key = workspaceOwnerKey(workspaceId)
  const existing = await readWorkspaceOwner(workspaceId)
  if (existing === undefined) {
    const record: OwnerRecord = { instanceId, at: Date.now() }
    await redis.set(key, JSON.stringify(record), 'EX', workspaceOwnerTtlSec(), 'NX')
    return (await readWorkspaceOwner(workspaceId)) ?? instanceId
  }
  if (existing === instanceId) {
    await redis.expire(key, workspaceOwnerTtlSec())
  }
  return existing
}

/** 读工作区归属（`workspace:owner:{workspaceId}`；值坏 / 不存在一律 `undefined`） */
export async function readWorkspaceOwner(workspaceId: string): Promise<string | undefined> {
  return await readOwnerRecord(workspaceOwnerKey(workspaceId))
}

/** 读目录（值坏 / 不存在 / 键里没有 instanceId 一律 `undefined`） */
export async function readSandboxOwner(conversationId: string): Promise<string | undefined> {
  return await readOwnerRecord(sandboxOwnerKey(conversationId))
}

/** 读一个归属键里的 instanceId（键不存在 / 值坏 / 形状不符一律 `undefined`） */
async function readOwnerRecord(key: string): Promise<string | undefined> {
  const redis = await ensureRedisConnected()
  const payload = await redis.get(key)
  if (payload === null) return undefined
  try {
    const parsed: unknown = JSON.parse(payload)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const { instanceId } = parsed as Partial<OwnerRecord>
    return isSandboxInstanceId(instanceId) ? instanceId : undefined
  } catch {
    return undefined
  }
}

/**
 * **按用户意图**把会话钉到某台实例（P1-14 多机：`POST /api/conversations/:id/instance`）。
 *
 * 与 {@link registerSandboxOwner} 的区别只在"谁来当赢家"：
 *   · 自动路径 = 谁先拿到 `/chat` 谁登记；
 *   · 本函数 = **用户点名**，但沿用同一个键、同一套 TTL、同一份 `SET NX` 语义（网关不用改）。
 *
 * 三种结果（**不覆盖别人的 owner** —— 容器与工作区字节都可能在原机上）：
 *   · `written`：键不存在，登记成功；
 *   · `unchanged`：键已存在且**就是**目标实例（刷新 TTL）；
 *   · `conflict`：键已存在且指向别的实例。要换机必须先让原实例回收（现在不做自动迁移），
 *     所以这里**拒绝并如实回报当前 owner**，由上层给出可读错误。
 *
 * ⚠️ 这里**不**校验实例"具备该运行时"：那是调用方（路由）的事 —— 本模块只认"哪些实例在线"
 *    与目录，能力判据在 `routes/conversations.ts`（避免 owner.ts 依赖 Docker 探测）。
 */
export async function pinSandboxOwner(
  conversationId: string,
  instanceId: string,
  options: { allowReselect?: boolean } = {},
): Promise<{ status: 'written' | 'unchanged' | 'reselected' } | { status: 'conflict'; current: string }> {
  const redis = await ensureRedisConnected()
  const key = sandboxOwnerKey(conversationId)
  const record: OwnerRecord = { instanceId, at: Date.now() }
  const payload = JSON.stringify(record)
  const written = await redis.set(key, payload, 'EX', config.sandbox.ownerTtlSec, 'NX')
  if (written !== null) return { status: 'written' }
  const current = await readSandboxOwner(conversationId)
  // ★ 自动重选（P1-14 × P1-17a）：**仅**在"原实例不满足所选运行时"时由调用方授权覆盖。
  //   覆盖是有代价的：原实例上的容器/工作区不会自己消失（下次它派活会被 `ensureSandbox` 按
  //   `doubulea.runtime` 标签比对而重建；老旧容器由原实例的空闲回收/启动对账收掉）。
  //   所以这里只换目录，**不做跨机清理**（`recycleSandbox` 只认本机行）。
  if (options.allowReselect === true && current !== undefined && current !== instanceId) {
    const replaced = await redis.set(key, payload, 'EX', config.sandbox.ownerTtlSec, 'XX')
    if (replaced !== null) {
      getLogger().warn(
        { conversationId, from: current, to: instanceId },
        '自动重选落点：原实例不满足所选运行时 ⇒ 覆盖会话目录（原实例的容器/工作区由它自己的回收兜底）',
      )
      return { status: 'reselected' }
    }
    return { status: 'conflict', current: current }
  }
  if (current === instanceId) {
    // 已经是目标实例：只续期，不改成新值（保持"先到先得"的值稳定，便于排障比对）
    await redis.expire(key, config.sandbox.ownerTtlSec)
    return { status: 'unchanged' }
  }
  return { status: 'conflict', current: current ?? '（值不可读）' }
}

/**
 * 清目录（**回收成功后**调，`§六 4`）。
 * ⚠️ **只删自己的**：值不是自己时不动（回收路径的归属断言在 `manager.ts`，这里再兜一道）。
 */
export async function clearSandboxOwner(conversationId: string): Promise<boolean> {
  return await clearSandboxOwnerFor(conversationId, config.sandbox.controlPlaneId)
}

/** 按**指定归属**清工作区钉机记录（只删自己的那一份） */
export async function clearWorkspaceOwnerFor(workspaceId: string, instanceId: string): Promise<boolean> {
  const existing = await readWorkspaceOwner(workspaceId)
  if (existing !== instanceId) return false
  const redis = await ensureRedisConnected()
  const removed = await redis.del(workspaceOwnerKey(workspaceId))
  return removed > 0
}

/** 按**指定归属**清目录（host 模式下值是 hostId；只删自己的那一份） */
export async function clearSandboxOwnerFor(conversationId: string, instanceId: string): Promise<boolean> {
  const existing = await readSandboxOwner(conversationId)
  if (existing !== instanceId) return false
  const redis = await ensureRedisConnected()
  const removed = await redis.del(sandboxOwnerKey(conversationId))
  return removed > 0
}

// ───────────────────────────── 内部小工具 ─────────────────────────────

/**
 * 沙箱生命周期（P1-25e-4 起**只剩 host 执行面**）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §3.2 / §3.3 / §5.2 / §7.2；实施计划 P1-25e-4。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 本文件负责
 * ─────────────────────────────────────────────────────────────────────
 *   ① `ensureSandbox()` —— 校验 / 调度一台 host / 下发 `SandboxSpec`（排队由 host 负责）；
 *   ② `recycleSandbox()` —— 让持有该容器的 host 收掉容器，并收账本 / 令牌 / 目录；
 *   ③ `touchSandbox()` —— `sandboxes.last_active_at` 的唯一写入口（引擎事件调它）。
 *
 * ★ 控制面**不碰 docker.sock、不建容器、不删容器** —— 所有容器动作都经 `sandbox/hostClient.ts`
 *   的签名 API 下发。v1 的本机 Docker 路径（对账 / 名额册 / 网络 / 出口预检）随 P1-25e-4 退役。
 * ★ 容量 / 队列归 host（`POST /host/containers/create` 返回 `queued` + 位次）；控制面只在
 *   host 返回 `queued` 时轮询同一个 create（按会话去重，不会重复占位）。
 */

import { config } from '../config.js'
import { getLogger } from '../infra/logger.js'
import { getPrisma } from '../infra/prisma.js'
import { appMsg, normalizeGitIdentity } from '@doubulea/shared'
import { resolveSandboxLlm } from './llm.js'
import {
  buildSandboxHostSpec,
  piRpcArgv,
  piThinkingLevelOf,
  sandboxEgressEnv,
  sandboxProxyEnv,
  sandboxSkillsEnv,
  workspaceMediationEnv,
  SANDBOX_NETWORK_NAME,
} from './spec.js'
import { gitCredentialHelperEnv } from './gitCredential.js'
import { loadSandboxCatalog, catalogVariantOf, type SandboxCatalog } from './catalog.js'
import { selectSandboxHost } from './scheduler.js'
import {
  containerActionOnHost,
  createContainerOnHost,
  describeHostCallFailure,
  HostCallError,
  pullArtifactOnHost,
  releaseCapacityOnHost,
  resolveHostTarget,
  workspaceRootOnHost,
  type HostTarget,
} from './hostClient.js'
import { listAllRuntimeRows } from './runtimeCatalog.js'
import { clearCredentialPhase } from './credentialPhase.js'
import { bindSandboxToken, revokeSandboxToken } from './token.js'
import { clearSandboxMcpMap } from './mcpMap.js'
import { clearSandboxOwnerFor, readSandboxOwner, registerSandboxOwnerFor } from './owner.js'
import { ensureWorkspace, workspaceIdOfConversation } from '../workspace/service.js'
import { startWorkspaceWatcher } from '../workspace/watcher.js'
import { flushWorkspaceBackupsForConversation } from '../workspace/hostFlush.js'

/**
 * 排队轮询间隔（**代码常量**，不进 env）。
 *
 * 它是**轮询粒度**而不是行为窗口：改它只改变"位次更新与拿名额的及时性"（250ms 对人眼已经够），
 * 不改变任何语义。
 */
const SLOT_POLL_INTERVAL_MS = 250

/** 一个可用的沙箱（交付给编排层的句柄） */
export interface SandboxHandle {
  /** `sandboxes.id` */
  sandboxId: string
  conversationId: string
  containerId: string
  image: string
  createdAt: Date
  /** 这一轮是**复用**了已有容器（true）还是新建的（false）—— 只有日志与验收关心 */
  reused: boolean
}

/** 拿不到沙箱的原因（**枚举**而不是自由文本：编排层要按它决定回什么事件，见 `02` §5.1） */
export type SandboxAcquireFailure =
  /** 没配必要配置（egress 代理 / host 回调地址 / 制品目录 / 签名密钥） */
  | 'NOT_CONFIGURED'
  /** 会话不存在 / 已结束（只读） */
  | 'CONVERSATION_NOT_FOUND'
  /** 这一轮用的**模型不可用**（模型没配 Key、模型/Provider 已停用或被删） */
  | 'MODEL_NOT_AVAILABLE'
  /** 等名额超时（= host 队列项 TTL 到期） */
  | 'QUEUE_TIMEOUT'
  /** 会话选中的**运行时未就绪**（目录 / `sandbox_runtimes` 没有该变体的 digest） */
  | 'RUNTIME_NOT_READY'
  /** 等待期间被取消（用户点了停止 / 流断了） */
  | 'ABORTED'
  /** 建容器失败（host 不可用、镜像缺失、网络建不出来…）—— `message` 是给人看的原因 */
  | 'CREATE_FAILED'
  /** 本实例刚重启、身份还没翻成就绪（启动闸） */
  | 'STARTING'

export type SandboxAcquireResult =
  | { ok: true; sandbox: SandboxHandle }
  | { ok: false; code: SandboxAcquireFailure; message: string }

export interface AcquireSandboxOptions {
  /** 取消信号（SSE 层的用户停止 / 锁丢失等；刷新/关页不触发，见 `SseChannel.detachClient`） */
  signal?: AbortSignal
  /** 位次变化时回调。前端那张 `queued` 卡靠它更新（`shared` 里"1 = 下一个"） */
  onQueued?: (position: number) => void
  /**
   * **本轮指定模型**（模型池特性；省略 = 用 `agents.model_id` 默认模型）。
   *
   * ⚠️ 为什么由调用方给：聊天页允许**每一轮换模型**，`assertConversationSendable` 已按请求解析出
   * 本轮的 `target`；沙箱（TaskAgent）的模型是**建容器时烘焙进 env** 的，必须用**本轮**模型来解析，
   * 否则页面上换了模型、容器却仍按 `agents.model_id` 建（用户实测：换模型无效）。
   */
  modelId?: string
}

// ───────────────────────────── 对外：拿沙箱 ─────────────────────────────

/**
 * 拿到一个能用的沙箱：控制面只做校验 / 调度 / 规格生成，**不做任何 Docker 调用**。
 *
 * 判据顺序刻意是"校验排在删除之前"：
 *   ① 会话存在且 ACTIVE + 模型可解析（必然失败的派活不付建容器成本）；
 *   ② 读 `release.json` → 选 runtime digest → 调度一台 host（容量 / 平台 / toolbox / agent / runtime）；
 *   ③ 写 `sandbox:owner:{id}` = hostId（**先写目录再 create**），再调 `POST /host/containers/create`；
 *   ④ 排队（host 返回 `queued`）时就地轮询同一个 create（capability 队列按会话去重，不会重复占位）。
 *
 * ⚠️ **host 不可用时如实失败**：不退回本机 Docker（控制面本来就没有 docker.sock）。
 */
export async function ensureSandbox(
  conversationId: string,
  options: AcquireSandboxOptions = {},
): Promise<SandboxAcquireResult> {
  if (config.sandbox.hostSigningKey === undefined) {
    return fail('NOT_CONFIGURED', appMsg('app.m341').text)
  }
  const proxyUrl = config.sandbox.egressProxyUrl
  if (proxyUrl === undefined) {
    return fail(
      'NOT_CONFIGURED',
      '未配置 SANDBOX_EGRESS_PROXY_URL：容器挂在专用 internal bridge 上、没有公网路由，' +
        '没有 egress 代理就必然调不到模型池。把沙箱出公网的代理地址（只放行模型池 baseURL）配好再派活。',
    )
  }
  if (config.sandbox.backendUrl === undefined) {
    return fail(
      'NOT_CONFIGURED',
      'host 模式必须配置 SANDBOX_BACKEND_URL（容器眼里的控制面回调地址）—— host 不会替你猜控制面地址',
    )
  }

  const conversation = await getPrisma().conversation.findUnique({
    where: { id: conversationId },
    select: { status: true, userId: true, agentId: true, runtime: true, agent: { select: { modelId: true } } },
  })
  if (conversation === null) return fail('CONVERSATION_NOT_FOUND', appMsg('app.m001').text)
  if (conversation.status !== 'ACTIVE') return fail('CONVERSATION_NOT_FOUND', '会话已结束（只读）')

  // 本轮模型：调用方显式给了（聊天页每轮换模型）就用它，否则回落到智能体默认模型。
  // ⚠️ 这与容器 env / `doubulea.model` 复用判据同源 ⇒ 换模型会触发容器重建（用新模型 env）。
  const chosenModelId = options.modelId ?? conversation.agent.modelId
  const llm = await resolveSandboxLlm(chosenModelId, conversation.userId)
  if (!llm.ok) return fail(llm.code, llm.message)

  const catalogLoaded = await loadSandboxCatalog()
  if (!catalogLoaded.ok) {
    getLogger().warn({ conversationId, reason: catalogLoaded.reason, detail: catalogLoaded.detail }, '沙箱制品目录不可用')
    return fail('NOT_CONFIGURED', appMsg('app.m343', { p0: catalogLoaded.detail }).text)
  }
  const catalog = catalogLoaded.catalog
  const variant = catalogVariantOf(conversation.runtime)
  const imageDigest = await resolveHostRuntimeDigest(catalog, variant)
  if (imageDigest === undefined) {
    getLogger().warn({ conversationId, variant }, '会话运行时没有可用 digest ⇒ 拒绝派活（P1-25c-3）')
    return fail('RUNTIME_NOT_READY', appMsg('app.m357', { p0: variant }).text)
  }

  // ★ 粘性：已有 `sandbox:owner` 就**只在那台**上找（否则多 host 下"更空闲"的一台会另建一套，
  //   而 owner 仍是旧值 ⇒ 回调/路由都指错）。旧 owner 指向的 host 已不在注册表 ⇒ 视为已过期，先清再选。
  let pinned = await readSandboxOwner(conversationId).catch(() => undefined)
  if (pinned !== undefined && (await resolveHostTarget(pinned).catch(() => undefined)) === undefined) {
    await clearSandboxOwnerFor(conversationId, pinned).catch(() => undefined)
    pinned = undefined
  }
  let choice = await selectSandboxHost({
    request: {
      variant,
      imageDigest,
      toolboxDigest: catalog.toolbox.digest,
      agentVersion: catalog.agent.version,
      agentDigest: catalog.agent.seed,
      platforms: catalog.manifest.platforms,
    },
    ...(pinned === undefined ? {} : { pinnedHostId: pinned }),
  })
  let pulledRuntime = false
  if (!choice.ok && choice.reason === 'runtime-missing') {
    // 设计稿 §5.2：host 没有该 digest ⇒ 控制面**先请求 host pull**，再创建（不静默换运行时不装的那台）
    const withoutRuntime = await selectSandboxHost({
      request: {
        variant,
        imageDigest,
        toolboxDigest: catalog.toolbox.digest,
        agentVersion: catalog.agent.version,
        agentDigest: catalog.agent.seed,
        platforms: catalog.manifest.platforms,
        requireRuntime: false,
      },
      ...(pinned === undefined ? {} : { pinnedHostId: pinned }),
    })
    if (withoutRuntime.ok) {
      try {
        const pulled = await pullArtifactOnHost({
          host: withoutRuntime.host,
          request: {
            requestId: `pull-${variant}-${String(Date.now())}`,
            artifact: {
              kind: 'runtime',
              variant,
              digest: imageDigest,
              // 动态变体的 host 侧登记需要知道它属于哪个 base（旧 base 的运行时不能装到新 base 上）
              baseDigest: catalog.base.digest,
            },
          },
        })
        if (pulled.state !== 'ready') throw new Error(pulled.error ?? 'host 拉取 runtime 未完成')
        pulledRuntime = true
        choice = withoutRuntime
      } catch (error) {
        getLogger().warn({ err: error, variant, digest: imageDigest }, 'host 拉取 runtime 失败')
      }
    }
  }
  if (!choice.ok) {
    // ★ P1-25c-3：host 缺该 digest（自动 pull 也没成功）⇒ 运行时未就绪，不回退到别的变体 / none。
    if (choice.reason === 'runtime-missing') {
      getLogger().warn({ conversationId, variant, reason: choice.reason, detail: choice.detail }, '沙箱调度失败（运行时未就绪）')
      return fail('RUNTIME_NOT_READY', appMsg('app.m357', { p0: variant }).text)
    }
    const message = choice.reason === 'artifact-mismatch'
      ? appMsg('app.m342', { p0: variant }).text
      : appMsg('app.m341').text
    getLogger().warn({ conversationId, variant, reason: choice.reason, detail: choice.detail }, '沙箱调度失败')
    return fail('CREATE_FAILED', message)
  }
  const host = choice.host

  const startedAt = new Date()
  const workspace = await ensureWorkspace(conversationId, { host }).catch((error: unknown) => {
    getLogger().warn({ err: error, conversationId }, '准备宿主工作区失败')
    return null
  })
  if (workspace === null) return fail('CREATE_FAILED', '宿主工作区不可用（见日志）')
  const skillRootPath = await ensureSkillRuntimeDir(conversationId, host).catch((error: unknown) => {
    getLogger().warn({ err: error, conversationId }, '准备 Skill 宿主副本目录失败')
    return null
  })
  if (skillRootPath === null) return fail('CREATE_FAILED', 'Skill 宿主副本目录不可用（见日志）')

  const conversationRow = await getPrisma().conversation.findUnique({ where: { id: conversationId }, select: { codeMode: true } })
  const codeMode = conversationRow?.codeMode ?? false
  const gitIdentityRow = await getPrisma().user
    .findUnique({ where: { id: conversation.userId }, select: { gitName: true, gitEmail: true } })
    .catch((error: unknown) => {
      getLogger().warn({ err: error, conversationId }, '读取用户 git 身份失败（本轮不注入身份）')
      return null
    })
  const gitIdentity = normalizeGitIdentity({ name: gitIdentityRow?.gitName, email: gitIdentityRow?.gitEmail })

  startWorkspaceWatcher(conversationId)
  const token = await bindSandboxToken({ conversationId, userId: conversation.userId, agentId: conversation.agentId })

  const spec = buildSandboxHostSpec({
    conversationId,
    runtime: variant,
    imageDigest,
    baseDigest: catalog.base.digest,
    toolboxDigest: catalog.toolbox.digest,
    agent: catalog.agent,
    workspacePath: workspace.rootPath,
    skillRootPath,
    networkName: SANDBOX_NETWORK_NAME,
    startedAt,
    modelId: llm.modelId,
    limits: { ...config.sandbox.limits },
    // P1-27c：`--thinking` 只是新建容器的启动兜底（每轮派活前都会发 `set_thinking_level`）。
    // 不支持思考的模型显式给 `off`；支持但没有默认档位 = 不追加（交给引擎默认，存量行为不变）。
    cmd: piRpcArgv(
      llm.modelName,
      llm.supportsReasoning ? piThinkingLevelOf(llm.reasoningEffort) : 'off',
    ),
    env: {
      ...sandboxEgressEnv({ proxyUrl, backendUrl: config.sandbox.backendUrl }),
      ...llm.env,
      ...sandboxProxyEnv({ token, proxyTimeoutSec: config.sandbox.proxyTimeoutSec }),
      ...sandboxSkillsEnv(),
      ...workspaceMediationEnv(codeMode),
      ...gitCredentialHelperEnv(gitIdentity),
    },
  })

  const existing = await getPrisma().sandbox.findFirst({
    where: { conversationId, status: 'RUNNING', instanceId: host.hostId },
    orderBy: { createdAt: 'desc' },
    select: { id: true, containerId: true, createdAt: true },
  })
  const row = existing ?? (await getPrisma().sandbox.create({
    data: {
      conversationId,
      status: 'CREATING',
      image: imageDigest,
      imageDigest,
      instanceId: host.hostId,
      lastActiveAt: startedAt,
      createdAt: startedAt,
    },
    select: { id: true, createdAt: true },
  }))

  await registerSandboxOwnerFor(conversationId, host.hostId)
  let ticket: string | undefined
  let created: { containerId: string; reused: boolean } | undefined
  try {
    for (;;) {
      if (options.signal?.aborted === true) {
        await releaseCapacityOnHost({ host, conversationId, ...(ticket === undefined ? {} : { ticket }) }).catch(() => undefined)
        await revokeSandboxToken(conversationId).catch(() => undefined)
        if (existing === null) {
          await getPrisma().sandbox.updateMany({ where: { id: row.id, status: 'CREATING' }, data: { status: 'FAILED', errorMsg: 'aborted' } }).catch(() => undefined)
        }
        return fail('ABORTED', '等待沙箱 host 名额期间被取消')
      }
      // host 的契约要求 `spec.requestId` 与信封里的 `requestId` 逐字相等 ⇒ 两处都用同一个值
      const result = await createContainerOnHost({ host, spec, requestId: spec.requestId })
      if (result.outcome === 'created') {
        created = { containerId: result.containerId, reused: false }
        break
      }
      if (result.outcome === 'reused') {
        created = { containerId: result.containerId, reused: true }
        break
      }
      ticket = result.ticket
      options.onQueued?.(result.position)
      await sleep(SLOT_POLL_INTERVAL_MS)
    }
    if (created === undefined) throw new Error('host 未返回容器（create 既不是 created 也不是 reused）')
    const updated = await getPrisma().sandbox.updateMany({
      where: { id: row.id, status: { in: ['CREATING', 'RUNNING'] } },
      data: { containerId: created.containerId, status: 'RUNNING', lastActiveAt: new Date() },
    })
    if (updated.count === 0) throw new Error('host 已创建容器，但账本行状态已变化（并发回收？）')
    getLogger().info(
      { conversationId, hostId: host.hostId, containerId: created.containerId, reused: created.reused, variant, imageDigest, pulledRuntime },
      '沙箱容器已在 host 就绪',
    )
    return {
      ok: true,
      sandbox: {
        sandboxId: row.id,
        conversationId,
        containerId: created.containerId,
        image: imageDigest,
        createdAt: row.createdAt,
        reused: created.reused,
      },
    }
  } catch (error) {
    const reason = error instanceof HostCallError ? describeHostCallFailure(error) : toUserFacingReason(error)
    await releaseCapacityOnHost({ host, conversationId, ...(ticket === undefined ? {} : { ticket }) }).catch(() => undefined)
    await revokeSandboxToken(conversationId).catch(() => undefined)
    if (existing === null) {
      await getPrisma().sandbox
        .updateMany({ where: { id: row.id, status: 'CREATING' }, data: { status: 'FAILED', errorMsg: reason } })
        .catch((markError: unknown) => {
          getLogger().warn({ err: markError, sandboxId: row.id }, 'host 创建失败后标 FAILED 失败')
        })
    }
    getLogger().error({ err: error, conversationId, hostId: host.hostId, variant }, 'host 创建沙箱容器失败')
    return fail('CREATE_FAILED', appMsg('app.m344', { p0: host.hostId, p1: reason }).text)
  }
}

/**
 * 某变体在 host 模式下该用的 runtime digest：
 *   ① manifest 的基线（`release` 桶，权威发布）；② manifest 没有时查 `sandbox_runtimes` 同 base 的 `current`
 *      （动态构建的变体不回写 manifest —— 设计稿 §5.2）。**并列/缺失都不猜**。
 */
async function resolveHostRuntimeDigest(catalog: SandboxCatalog, variant: string): Promise<string | undefined> {
  const fromManifest = catalog.runtimes[variant]
  if (fromManifest !== undefined) return fromManifest
  try {
    const rows = await listAllRuntimeRows()
    const candidates = rows.filter(
      (row) => row.variant === variant && row.baseDigest === catalog.base.digest && row.status === 'current' && row.digest !== null,
    )
    const digests = [...new Set(candidates.map((row) => row.digest as string))]
    return digests.length === 1 ? digests[0] : undefined
  } catch (error) {
    getLogger().warn({ err: error, variant }, '读 sandbox_runtimes 失败 ⇒ 动态 runtime 暂不可调度')
    return undefined
  }
}

// ───────────────────────────── 运行时就绪 ─────────────────────────────

/**
 * 会话运行时**是否已就绪**（P1-25c-3）—— `POST /:id/runtime` 落库前的闸门。
 *
 * 判据：`release.json` 的基线 digest，或 `sandbox_runtimes` 里同 base 的 `current`。
 *
 * ⚠️ **目录不可用 / DB 读失败时返回 `ok:true`**：那是部署故障（`/chat` 会回 `app.m343` 或
 *    `CREATE_FAILED`），不该在这里被误报成"用户选的运行时没构建"。本函数只拦**确定没构建**。
 * ⚠️ 不检查 host 是否**已安装**该 digest：调度器会在 create 前让 host `pull`（设计稿 §7.2 第 6 步）。
 */
export type SandboxRuntimeReadiness =
  | { ok: true; variant: string }
  | { ok: false; variant: string; reason: 'missing-digest' }

export async function sandboxRuntimeReadiness(runtime: string): Promise<SandboxRuntimeReadiness> {
  const variant = catalogVariantOf(runtime)
  const loaded = await loadSandboxCatalog()
  if (!loaded.ok) return { ok: true, variant }
  const digest = await resolveHostRuntimeDigest(loaded.catalog, variant)
  return digest === undefined ? { ok: false, variant, reason: 'missing-digest' } : { ok: true, variant }
}

// ───────────────────────────── 回收 ─────────────────────────────

/**
 * 收掉一个沙箱：容器 → 账本 → 令牌 / 别名 / 钉机目录。
 *
 * @param reason 只进日志（`RECYCLED` 行不记原因）。
 * @returns 这一轮**真的动了东西**吗（重复调用返回 false）
 *
 * 幂等：容器已经不在了（host remove 返回 404 视为成功）、账本行已经 `RECYCLED` —— 两种情形都走同一条路。
 * ⚠️ 工作区是宿主 bind 目录、不再有具名卷 ⇒ 回收**绝不删工作区目录**（寿命由 workspace reaper 收口）。
 * ⚠️ host 离线 / remove 失败 ⇒ **不动令牌与账本**（容器可能还活着，撤令牌只会让它变成"活着但不可用"）。
 */
export async function recycleSandbox(conversationId: string, reason: string): Promise<boolean> {
  const prisma = getPrisma()
  const anyOwned = await prisma.sandbox.count({ where: { conversationId } })
  if (anyOwned === 0) {
    getLogger().debug({ conversationId, reason }, '该会话没有任何沙箱账本 ⇒ 回收不做')
    return false
  }
  // §8.2：停容器前 flush 冷备（host 的写 / 删本身也归档，这里再排空一次去抖队列；失败只 warn）
  await flushWorkspaceBackupsForConversation(conversationId)
  const rows = await prisma.sandbox.findMany({
    where: { conversationId, status: { in: ['CREATING', 'RUNNING'] } },
    select: { id: true, containerId: true, status: true, instanceId: true },
  })

  let changed = false
  let unremoved = false
  for (const row of rows) {
    if (row.containerId !== null) {
      const host = await resolveHostTarget(row.instanceId).catch(() => undefined)
      if (host === undefined) {
        unremoved = true
        getLogger().warn(
          { conversationId, containerId: row.containerId, hostId: row.instanceId, reason },
          'host 不在线 ⇒ 保留账本与令牌，等 host 回来后重试回收（不删别人的容器）',
        )
        // ★ 账本**不能**先标 RECYCLED：否则下一轮 reaper 只扫 RUNNING/CREATING，永远不会再试；
        //   host 的容量也会被这只容器一直占着（`slotsUsed` 迟迟不降）。
        continue
      }
      try {
        await containerActionOnHost({ host, action: 'remove', containerId: row.containerId, requestId: `recycle-${row.id}-${String(Date.now())}`, force: true })
        changed = true
      } catch (error) {
        unremoved = true
        getLogger().warn({ err: error, conversationId, containerId: row.containerId, hostId: row.instanceId }, 'host remove 失败（保留账本，下一轮重试）')
        continue
      }
    }
    // 账本 CAS（只从"活着"的状态前进；已经 RECYCLED/FAILED 的行一个字都不动）
    const updated = await prisma.sandbox.updateMany({
      where: { id: row.id, status: row.status },
      data: { status: 'RECYCLED' },
    })
    changed = changed || updated.count > 0
  }

  // host 不在线 / remove 失败 ⇒ **不动令牌与账本**（容器可能还活着，撤令牌只会让它变成"活着但不可用"）。
  if (unremoved) return false

  // 容器收了 ⇒ 它那只代理令牌、别名映射、执行相一起消失（失败只 warn；回收路径是幂等的）。
  await revokeSandboxToken(conversationId)
  await clearSandboxMcpMap(conversationId)
  await clearCredentialPhase(conversationId)

  // ★ 有工作区的会话不能清目录：工作区是宿主本地盘，里面还有依赖（node_modules / venv …）。
  const workspaceId = await workspaceIdOfConversation(conversationId).catch(() => conversationId)
  const hasWorkspace = await prisma.workspace
    .findUnique({ where: { id: workspaceId }, select: { id: true } })
    .catch((error: unknown) => {
      getLogger().warn({ err: error, conversationId }, '查工作区行失败（保守按"无工作区"处理：清目录）')
      return null
    })
  if (hasWorkspace === null) {
    const owner = await readSandboxOwner(conversationId).catch(() => undefined)
    if (owner !== undefined) await clearSandboxOwnerFor(conversationId, owner).catch(() => undefined)
  } else {
    const hostId = rows[0]?.instanceId
    if (hostId !== undefined) {
      await registerSandboxOwnerFor(conversationId, hostId).catch((error: unknown) => {
        getLogger().warn({ err: error, conversationId }, '续 host 目录失败（留给 TTL）')
      })
    }
  }

  if (changed) {
    getLogger().info({ conversationId, reason, rows: rows.length }, '沙箱已回收')
  } else {
    getLogger().debug({ conversationId, reason }, '沙箱回收：没有可回收的对象（幂等路径）')
  }
  return changed
}

// ───────────────────────────── 活动时间与观测 ─────────────────────────────

/**
 * 刷新 `last_active_at`（**唯一写入口**）。
 *
 * 调用时机：引擎每产生一个事件（P0-3-5 的桥接层）。判据是"最后一次**引擎事件**的时间"，
 * 不是 CPU 占用 —— 一个跑了 30 分钟但只输出了一次的容器仍然是活跃的。
 *
 * @returns 命中了 `RUNNING` 行返回 `true`；没有（会话没在跑）返回 `false`（**不抛错**）。
 */
export async function touchSandbox(conversationId: string, at: Date = new Date()): Promise<boolean> {
  const updated = await getPrisma().sandbox.updateMany({
    where: { conversationId, status: 'RUNNING' },
    data: { lastActiveAt: at },
  })
  return updated.count > 0
}

/**
 * 某个 Agent 名下**活着**的会话 id（工具清单广播用）。
 *
 * v1 用本进程名额册；v2 的容量在 host，本控制面没有本机名额册 ⇒ 判据改成 DB 的 `RUNNING` 行。
 * 多副本下每个控制面都会看到同一批行（重发布是幂等的），比漏发安全。
 */
export async function listLiveConversationsOfAgent(agentId: string): Promise<string[]> {
  const rows = await getPrisma().sandbox.findMany({
    where: { status: 'RUNNING' },
    select: { conversationId: true },
    distinct: ['conversationId'],
  })
  if (rows.length === 0) return []
  const active = await getPrisma().conversation.findMany({
    where: { id: { in: rows.map((row) => row.conversationId) }, agentId },
    select: { id: true },
  })
  return active.map((row) => row.id)
}

/**
 * 确保一个会话的 Skill 宿主副本目录存在（P1-24b-1）。
 *
 * @returns 宿主**绝对路径**（由 host 报回，bind 源必须与 host 上真实目录逐字一致）。
 *
 * ⚠️ **失败必须抛**：源目录建不出来时容器照样能起来，只是 `$HOME/.skills` 是一个空目录 ——
 *    症状是"Skill 绑了但模型看不见"，且没有任何一条错误。
 */
export async function ensureSkillRuntimeDir(conversationId: string, host?: HostTarget): Promise<string> {
  const target = host ?? (await resolveWorkspaceTargetForSkills(conversationId))
  const root = await workspaceRootOnHost({ host: target, conversationId, kind: 'skill' })
  return root.targetRoot
}

/** host 模式下没显式传 host 时（旧调用点）按 `sandbox:owner` / 唯一就绪 host 解析 */
async function resolveWorkspaceTargetForSkills(conversationId: string): Promise<HostTarget> {
  const [{ resolveWorkspaceHost }, { workspaceIdOfConversation }] = await Promise.all([
    import('../workspace/dataPlane.js'),
    import('../workspace/service.js'),
  ])
  return await resolveWorkspaceHost(await workspaceIdOfConversation(conversationId))
}

// ───────────────────────────── 小工具 ─────────────────────────────

function fail(code: SandboxAcquireFailure, message: string): SandboxAcquireResult {
  return { ok: false, code, message }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * 把错误转成**给人看的一句话**（`02` §九 的纪律：连接串/存储键/堆栈只进日志）。
 */
function toUserFacingReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  const oneLine = raw.replace(/\s+/gu, ' ').trim()
  return oneLine.length > 300 ? `${oneLine.slice(0, 300)}…` : oneLine
}
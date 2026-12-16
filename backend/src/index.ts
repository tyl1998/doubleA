/**
 * 后端进程入口（P0-1-4 起真的会监听端口）
 *
 * 职责（刻意只有这三件，其余都在 app.ts / routes/）：
 *   1. `--check-config`：只校验配置并打印脱敏摘要（部署前自检，P0-1-3 起沿用）
 *   2. 启动：`buildApp()` → `listen(config.port)` → **启动流水线 worker**（P0-1-17）
 *   3. 优雅退出：SIGINT/SIGTERM/未捕获异常 → 停 worker → 停止接流 → 关依赖连接 → flush 日志 → 退出
 *
 * ⚠️ **流水线 worker 的生命周期归本文件**（P0-1-17）：不放进 `buildApp()`，因为它是
 *    "进程级后台组件"而不是"HTTP 应用的一部分" —— 放进 `buildApp()` 会让所有走
 *    `app.inject` 的契约验收（verify:app）被迫连 Redis，还会莫名开始消费队列里的任务。
 *
 * ⚠️ import 顺序有意义：`./config.js` 必须最先求值 —— 它负责加载环境变量并做启动前校验，
 *    校验失败时在 logger 就绪之前用 stderr 打印缺失清单并 `exit 1`。
 */

import { config, describeConfig, envFile } from './config.js'
import { DEFAULT_HOST, buildApp } from './app.js'
import { logger } from './infra/logger.js'
import { closePg } from './infra/pg.js'
import { closePrisma } from './infra/prisma.js'
import { closeRedis } from './infra/redis.js'
import { getPipelineWorkerStats, startPipelineWorker, stopPipelineWorker } from './pipeline/worker.js'
import {
  getScheduledTaskStats,
  startScheduledTaskScheduler,
  stopScheduledTaskScheduler,
} from './scheduler/scheduledTasks.js'
import {
  applySandboxRoleOverride,
  claimControlPlaneIdentity,
  markInstanceStartupReady,
  closeAllSandboxRpcs,
  getSandboxListenerStats,
  getSandboxRpcStats,
  reapExpiredSkillRuntimeDirs,
  reapOrphanSkillRuntimeDirs,
  startArtifactReaper,
  startIdentityHeartbeat,
  startArtifactGc,
  startSandboxListener,
  startSkillReaper,
  stopArtifactGc,
  stopArtifactReaper,
  stopIdentityHeartbeat,
  stopSandboxListener,
  stopSkillReaper,
} from './sandbox/index.js'
import { startEgressPolicyPusher } from './sandbox/egressPush.service.js'
import { startBuildJobReconciler, stopBuildJobReconciler } from './sandbox/runtimeBuild.js'
import { ok, type Envelope } from '@doubulea/shared'
import {
  flushWorkspaceColdBackups,
  reapExpiredWorkspaceDirs,
  reapOrphanWorkspaceDirs,
  startWorkspaceReaper,
  stopAllWorkspaceWatchers,
  stopWorkspaceEventBroadcast,
  stopWorkspaceReaper,
} from './workspace/index.js'

/** 「优雅退出」的兜底时限：超时则强杀，避免卡在某个不肯关闭的连接上（`06` P0-1-4 落地要点） */
const SHUTDOWN_TIMEOUT_MS = 10_000

// ★ 曾经有一个 `/tmp/doubulea-boot.marker`（"本容器起过一次"的标记），用来判断"这次是重启、
//   可以接管注册键"。已删除：接管判据改成"同宿主即接管"（容器里 pid 会复用、`docker rm -f`
//   重建容器还会把 /tmp 标记一起丢掉 ⇒ 靠标记反而在"改镜像重启"时卡满 TTL）。
//   现在的判据见 `sandbox/owner.ts#claimControlPlaneIdentity`；**不同宿主**上的同名副本仍然拒启。

/** `--check-config`：只校验配置并打印脱敏摘要（部署前自检 / 本批次验收用），不启动服务 */
const checkConfigOnly = process.argv.includes('--check-config')

if (checkConfigOnly) {
  // 这一路刻意用 console 而非 pino：输出要稳定、可被 CI/grep 直接消费，
  // 且不依赖日志级别与 pino-pretty 是否可用。
  // eslint-disable-next-line no-console
  console.log(
    JSON.stringify(
      {
        code: 0,
        msg: 'ok',
        data: {
          envFile: { path: envFile.path ?? null, note: envFile.note },
          config: describeConfig(config),
        },
      },
      null,
      2,
    ),
  )
  process.exit(0)
}

for (const warning of config.warnings) {
  logger.warn({ scope: 'config' }, warning)
}

// ★ P1-14 · R1（部署编排）：**同一个镜像**既跑业务后端、也跑路由网关（只换启动命令）⇒ 先判"本进程
//   是不是沙箱宿主"，再决定要不要启用沙箱。必须在**任何消费方读 `config.sandbox.enabled` 之前**做
//   （各后台组件的构造函数/启动函数都在下面；`buildApp()` 里的路由也只是读同一个单例）。
//   ⚠️ 网关容器会读到三台共用的 `SANDBOX_IMAGE` ⇒ 只看"配没配镜像"会把网关误判成宿主；
//      因此显式声明（`DOUBULEA_SANDBOX_ROLE=router`，compose 里给网关写了）优先。
const sandboxRole = applySandboxRoleOverride(config.sandbox)
/**
 * 本进程是否登记控制面身份（`cp:instance`）。
 *
 * ⚠️ 网关角色**必须为 false**：网关是上游表的读者，若它也写 `cp:instance`，自动发现会把它当上游
 * （请求转回自己 ⇒ 回环）。
 */
const ownsControlPlaneIdentity = sandboxRole.decision.role !== 'router'
if (sandboxRole.decision.role === 'router') {
  logger.warn(
    {
      scope: 'config',
      role: sandboxRole.decision.role,
      source: sandboxRole.decision.source,
      reason: sandboxRole.decision.reason,
      sandboxWasEnabled: sandboxRole.wasEnabled,
    },
    '本进程按「非沙箱宿主」运行：不抢实例名、不起对账/监听器/心跳（应只用于路由网关；业务后端请设 DOUBULEA_SANDBOX_ROLE=backend 或挂 docker.sock）',
  )
} else {
  logger.info({ scope: 'config', role: sandboxRole.decision.role, source: sandboxRole.decision.source }, '沙箱角色：后端宿主')
}

const app = buildApp()

let shuttingDown = false
/** P1-25b-5：egress 策略周期下发的停止函数（`listen` 之后才赋值；`shutdown` 时收） */
let stopEgressPusher: (() => void) | undefined

/**
 * 优雅退出：① 停止接收新连接并在途请求收尾 ② 关 PG/Redis ③ flush 日志 ④ 退出。
 * 幂等 —— 信号可能连来两次（Ctrl-C 连按），第二次直接忽略，交给兜底定时器兜底。
 */
async function shutdown(reason: string, exitCode: number): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true

  // 兜底：万一某个连接不放手，10s 后强退（不挂死在退出流程里）
  const forceExit = setTimeout(() => {
    logger.error({ reason }, `优雅退出超时（>${SHUTDOWN_TIMEOUT_MS}ms），强制退出`)
    process.exit(exitCode === 0 ? 1 : exitCode)
  }, SHUTDOWN_TIMEOUT_MS)
  forceExit.unref()

  logger.info({ reason }, '开始优雅退出：停止接收新请求')
  try {
    // ⚠️ 顺序：先停后台消费者（流水线 worker 还在用 PG/Redis/S3、沙箱对账器还在删容器），
    //    再收 app，最后关依赖。反过来的话它们会拿着已关闭的连接继续干活，
    //    日志里出现一堆"数据库不可用"的假故障。
    await stopPipelineWorker()
    // 定时任务调度器（P1-6）：同一条纪律 —— 它还在用 PG/Redis 驱动 TaskAgent，
    // 必须在关依赖之前停掉（在飞的那几轮不打断，跑完自己收尾）。
    await stopScheduledTaskScheduler()
    // ★ P0-3-5：**先拆引擎桥**（在此之前停对账器，免得它把正在被"告别"的容器也删一遍）。
    //   拆桥 = 关掉 attach 连接 + 把在飞的那一轮判成"桥已关闭"，**不碰容器** ——
    //   ⚠️ 不在这里杀容器：v2 的容器归 sandbox-host，控制面退出不碰任何容器。
    //   而退出路径的兜底时限只有 10s。
    const rpcStats = getSandboxRpcStats()
    await closeAllSandboxRpcs('shutdown')
    if (rpcStats.open > 0) {
      logger.info(rpcStats, '已拆掉全部引擎桥（容器仍归 sandbox-host）')
    }
    await stopArtifactReaper()
    // ★ 僵尸构建任务对账（builder 不持久化任务；久未刷新的 RUNNING 行由这里收口）。
    await stopBuildJobReconciler()
    // ★ P1-24b-1：停 Skill 宿主副本清理器（它在用 PG / FS；先停它再关依赖）。
    await stopSkillReaper()
    // ★ 摘掉 `cp:instance` 身份注册键（按归属删，不误删接管者的）。
    //   网关角色从未登记 ⇒ 也不该在退出时去删同名的键。
    if (ownsControlPlaneIdentity) await stopIdentityHeartbeat()
    // ★ P1-9 · R5：停工作区保留期清理器（进程内定时器），并等在飞的那一轮收尾 —— 它在用 PG/S3/FS。
    await stopWorkspaceReaper()
    // ★ P1-9：停掉工作区 watcher（进程内定时器）。放在关依赖之前 —— 它会读 PG。
    stopAllWorkspaceWatchers()
    // ★ 2026-11-20：断开工作区事件的跨进程广播连接（独立 Redis 连接，`closeRedis()` 管不到它）。
    //   放在 `closeRedis()` 之前 —— 它是一条**自己收尾**的连接（见 `workspace/broadcast.ts` 文件头）。
    await stopWorkspaceEventBroadcast()
    // ★ P1-9 · R3：退出前把还在去抖窗口里的**工作区冷备上行**排空（尽力，失败只 warn）——
    //   否则刚写完就重启会丢掉"最后一跳"的 S3 冷备。放在关依赖之前（它要用 S3/PG）。
    await flushWorkspaceColdBackups().catch((error: unknown) => {
      logger.warn({ err: error }, '退出前排空工作区冷备队列失败（已忽略）')
    })
    // ★ P1-25f-1：停制品 GC（进程内定时器；不再发起 host 调用）
    await stopArtifactGc()
    // ★ P1-25b-5：停 egress 周期下发（进程内定时器；不占依赖）
    stopEgressPusher?.()
    // ⚠️ 出口② 的 listener 也是"后台组件"（它服务的是容器来的请求），排在这里：
    //    先停它再关 app —— 反过来的话容器还可能打进来，而进程已经在拆依赖了。
    await stopSandboxListener()
    await app.close()
    // ⚠️ 顺序：Prisma 先于探活池（业务查询收尾不会晚于探活）。
    //    closePrisma 对「从未创建过客户端」的进程是空操作，因此不引入退出负担。
    await closePrisma()
    await Promise.all([closePg(), closeRedis()])
    logger.info({ reason }, '依赖连接已关闭，进程退出')
  } catch (error) {
    logger.error({ err: error, reason }, '优雅退出过程中出错（仍会退出）')
  }

  clearTimeout(forceExit)
  // pino 的 transport 可能带 worker 线程：flush 保证最后几行日志真的落盘再退
  logger.flush(() => process.exit(exitCode))
}

process.once('SIGINT', () => void shutdown('SIGINT', 0))
process.once('SIGTERM', () => void shutdown('SIGTERM', 0))
process.on('uncaughtException', (error) => {
  logger.fatal({ err: error }, '未捕获异常，进程即将退出')
  void shutdown('uncaughtException', 1)
})
process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: reason }, '未处理的 Promise 拒绝，进程即将退出')
  void shutdown('unhandledRejection', 1)
})

// ★ P1-25e-3：**控制面唯一性自检**（硬约束）—— 抢注 `cp:instance:{CONTROL_PLANE_ID}`。
//   抢不到 = 有**同名活控制面**在线 ⇒ 拒绝启动（同名副本会让 `chat.active.controlPlaneId` 指向错误的进程）。
//   · `cp:instance`：控制面副本表（网关唯一上游）；同名在线 ⇒ 拒启（设计稿 §四）。
//   · `sandbox:host` 由真正的 host 进程写；控制面不占这个 id（P1-25e-4）。
//   ⚠️ Redis 不可达**不**据此拒启（查不了 ≠ 冲突），只 warn 并按单实例语义继续。
const cpIdentity = ownsControlPlaneIdentity
  ? await claimControlPlaneIdentity({ startupReady: false }).catch((error: unknown) => {
      logger.warn({ err: error }, 'cp:instance 唯一性自检未能完成（Redis 不可达）⇒ 跳过')
      return undefined
    })
  : undefined
if (cpIdentity !== undefined && !cpIdentity.ok) {
  logger.fatal(
    { controlPlaneId: config.sandbox.controlPlaneId, heldBy: cpIdentity.heldBy },
    'CONTROL_PLANE_ID 与在线的另一控制面冲突 ⇒ 拒绝启动（同名副本会让确认类回调/路由指向错误的实例）',
  )
  process.exit(1)
}
try {
  const address = await app.listen({ port: config.port, host: DEFAULT_HOST })
  const bootEnvelope: Envelope<{ service: string; step: string; address: string }> = ok({
    service: 'doubulea-backend',
    // ⚠️ 每批必须顺手改成当前批次（P0-1-6 起连漏三批：P0-1-7/8/9 都忘改，
    //    启动日志一直报「P0-1-6」导致冒烟时无法从日志判断跑的是哪一版；**P0-1-19 又漏了一次**
    //    ⇒ 已配机器自检 `pnpm check:batch`，它比对本行与 `docs/06` 里最后一个 `[✓]` 的批次号）。
    //    批次清单见 `docs/06-实施计划.md` §三；收尾清单见本仓批次工作流技能。
    // ⚠️ **支线批次的写法（P0-3-9b 起）**：`check:batch` 取的是**批次号最大**的那个（不是文件里
    //    最后出现的），而 `P0-3-11` 的键大于 `P0-3-9b` ⇒ 插队补做的支线**不能**把 step 改成
    //    "P0-3-9b …"（那会让自检必红）。支线当时的写法是「P0-3-11 + P0-3-9b」：既说明代码状态是
    //    "里程碑批次之上叠了这条支线"，又仍带着那个最大批次号。⚠️ **P0-3-12 起该写法退役** ——
    //    P0-3-12 > P0-3-11 > P0-3-9b ⇒ 本行直接写"P0-3-12 …"即可（规则只在"补做的批次号更小"时才需绕）。
    // ⚠️ **P1 批次号是两段式（P1-1）**：与 P0 的"计划-批次-步"三段式不同，P1 只有
    //    "计划-项"两层 ⇒ `check:batch` 的正则从 P1-1 起**同时接受两段与三段**（见该脚本）。
    //    ⚠️ 本批是 **P1-8**（批次号 8 < 已完成的 P1-12），故沿用 P0-3-9b 起的"支线写法"：
    //    写成 `P1-12 + P1-8 …`（`check:batch` 取批次号最大者 = P1-12，仍满足自检）。
    step: 'P1-26e 环境续接（五语言 /work/.doubulea-env + 前端项目 UI）（2026-12-16）→ P1-26d 调度与并发（2026-12-15：`scheduled_tasks.project_id` 建/改校验 + 工作区运行锁 `workspace.run:{workspaceId}`（定时先抢锁再建会话、前台同锁 BUSY、心跳续期 / 丢锁中断、顺序 工作区锁→会话锁）+ 项目工作区宿主就绪与钉机 + `workspace:regression` 增 L1~L4；e 已完成）→ P1-24a-6 页面内新建 Skill（2026-11-19）；P1-24c-6 Proposal + 三方合并（2026-11-17：`skill_proposals` 表 + 迁移 `20261117100000_skill_proposals`（`skill_proposal_status` 五档 / `baseVersion` / `diff` / `files` / `sourceConversationId` / `reviewedBy` / `acceptedVersion`，目标删除级联）+ `shared` 提案契约（`SKILL_PROPOSAL_STATUSES` / 提交 / 接受 / 拒绝 / 重做 / 撤回 / 列表 / 详情 + `mergeSkillThreeWay` 纯函数 + 子码 `SKILL_PROPOSAL_*` + `app.m332~m339`）+ `services/skillProposal.service`（从副本建 `PROPOSAL` 草稿 → 提交时服务端算 diff 并把整版文件物化到 `skill-proposals/{id}/` → 所属人审核；默认 `REQUIRE_BASE` 409，显式 `THREE_WAY` 按 `section:*` / `file:*` 逐项选边；接受落完整内容 vN+1 + `SkillChange(source=PROPOSAL, proposedBy)`；提交者不能自审自批；来源会话只做归属校验与审计）+ `skillDraft.service` PROPOSAL 物化 / 从副本建草稿 + `sync-upstream` 放开 `THREE_WAY/MANUAL` + `routes/skills` 三条 + `routes/skillProposals` 六条 + 前端「提交更新建议」/「更新建议」/「我的建议」/ `SkillProposalReviewModal` / `UpstreamDiffModal` 三方冲突选边 + `skill-proposal:regression` 49；不做 c-7 增强）→ P1-24c-5 Fork + fast-forward（2026-11-17：`forkSkillBodySchema` / `skillUpstreamDiffSchema`（含 parent 展示位）/ `syncSkillUpstreamBodySchema`（仅 FAST_FORWARD）/ 子码 `SKILL_FORK_REQUIRED` + `SKILL_UPSTREAM_*` / `app.m326~m329`；`skillForkModel`（副本命名 + 内容判据）与 `skillFork.service`（fork / upstream-diff / sync-upstream / promote；先 S3 后 DB、CAS、本地改动 409 不覆盖）+ `routes/skills` 三条 + `routes/conversations` promote + `SkillItem.parentName/parentAvailable/parentDeleted/parentLatestVersion` + 前端副本徽标 / 来源卡 / `UpstreamDiffModal` / 提示卡 FORK / 覆写面板 promote + `skill-fork:regression` 47；**不做 Proposal（c-6）/ THREE_WAY**）→ P1-24c-4b 会话级 Skill 覆写（2026-11-16：`conversation_skill_overrides` 表 + 迁移 `20261116120000_conversation_skill_overrides`（`@@unique(conversationId, skillId)` / `revision` / `storageKey` / `files` / `basedOnVersion` + 三处反向关系与级联）+ `shared` 覆写契约（`SkillDraftKind=SESSION_OVERRIDE`、草稿 `overrideConversationId/expectedRevision`、`ConversationSkillOverrideItem/Detail`、创建/替换/rebased body、`SKILL_OVERRIDE_NOT_FOUND/NOT_BOUND/CONFLICT` 走 `data.code`、`request_skill_revision.mode=UPSTREAM|OVERRIDE`、`tool_calls.overrideRevision`）+ `services/skillOverride.service.ts`（六条：非本人 404 / 未绑定 400 / `expectedRevision` 409 CAS / 写 S3 先 DB 后 / 只由服务端拼 `storageKey`）+ `skillDraft.service` 物化 `SESSION_OVERRIDE` 草稿与按上游重建 + `skillExtract.service` `intent=OVERRIDE` 复用纠正窗口（非所属人可调模型；inline+scripts 400）+ ChatBot 按 `contentKey` 读覆写前缀且覆写期间不写 / 不比 `skill:last-loaded` + `skillSync` 物化 `overrides/r{n}/<slug>/` 并让 `current/<slug>` 指向覆写（manifest `path/override/overrideRevision`，fingerprint 随 revision 变化，上游 `vN/` 不被覆盖）+ c-4c 接线（FOREIGN `canOverride=true`、`EDIT_IN_SESSION` 可用；`FORK` 仍置灰）+ 前端 `api/skillOverrides` / `SkillOverridePanel` / 审核页覆写保存与提示 / 工具卡 `r{n}` + i18n `app.m320~m325` 与 `skillOverride.*` 中英齐平 + `skill-override:regression` 54；**不做 fork（c-5）/ Proposal（c-6），`promote` 置灰**）→ P1-24c-4c Agent 工具 + 提示卡入口（2026-11-16：`shared` 增 `request_skill_draft` / `request_skill_revision` / `revise_skill_draft` 三工具（参数只收意图 / 目标 / 捕获范围，不收 messageIds / markdown / patch）+ `skillDraftToolResult` / `skillDraftNotice` 契约 + manifest/OpenAI 六工具定义；`services/skillDraftNotice.service.ts`（Redis `skill-draft-notice:{conversationId}`：GET 不消费、POST OPEN/DISMISS、同 draftId 幂等、草稿过期即丢弃）+ `orchestrator/skillDraftTools.ts`（新建 / 更新先判 canEditSkill、非所属人 FOREIGN 不调模型；revise 同稿按意见改）+ `skillExtract.service#reviseSkillDraftFromInstruction` + `skillDraft.service#applySkillDraftRevision` + `routes/conversations.ts` 两条 skill-notices + `chatBot.ts` 始终下发入口工具并分流执行 + `sandbox/proxy.ts` builtin/call 代理 + 容器 skills 扩展代理入口工具（只读仍本地）+ `taskAgent.ts` 工具卡识别与发现性提示 + 前端 `SkillDraftNoticeStack` / `SkillDraftReviewDrawer` / `api/skillNotices` / ChatPage 接线 + 移除 `SaveAsSkillButton` / `UpdateSkillButton` + 镜像 base 8→9 / toolkit 11→12；`skill-notice:regression` 33；**不做会话级覆写（c-4b）/ fork（c-5）/ Proposal（c-6）**）→ P1-24c-4 Revision（2026-11-16：`shared` 增「从会话纠正更新既有 Skill」契约（`SKILL_REVISION_SCOPES` / `SKILL_REVISION_PROMPT`（最小改动 + 其余段逐字保留 + `changeSummary`）/ `skillRevisionExtractBodySchema`（`targetSkillId + baseVersion` 必填）/ `skillExtractRequestSchema`（按 `targetSkillId` 分流，不用 `z.union`）/ `skillExtractSelectionOf` / `skillCorrectionTurnRange`（纠正窗口）/ `detectSkillRevisionRisks`（只判纠正原文 + 变更说明 + 新增行）/ `skillRevisionTarget{Schema,s}` / 子码 `SKILL_REVISION_FOREIGN_DENIED` / `app.m315~m319` / `SaveSkillRevisionFromDraftBody.pinAgentId` / `SaveSkillFromDraftResult.pinError`）+ `skillExtract.service#extractSkillFromConversation` 接两种 body（REVISION 先判目标：不存在 404 `app.m316` / 非所属人 403 / 基准过期 409；默认只捕获纠正窗口、至少一条用户消息；空正文 ⇒ 502 不生成空草稿；草稿 `kind=REVISION` + `targetSkillId` + `baseVersion` + `changeSummary`/`risks`）+ `services/skillRevision.service.ts`（`GET /api/conversations/:id/skill-targets`：最近加载优先 + `canUpdate` + 影响范围（跳过软删智能体））+ `skillDraft.service#tryPinSkillVersion`（保存选项 ②：合并写 `config.skillVersion`，失败只回 `pinError`）+ 前端 `UpdateSkillButton`（四选一作用域，**默认「仅这一次」零写入**；覆写置灰属 c-4b；更新 Agent 提示词跳编辑页；目标默认最近加载）+ `SkillDraftPage` 改动对比 / 影响范围 / 风险提示 / 固定新版本勾选 + `skill-revision:regression` 90；**不做会话级覆写（c-4b）/ fork（c-5）/ Proposal（c-6）**）→ P1-24c-3 TRACE + TaskAgent 产物（2026-11-16：`POST /api/conversations/:id/skills/extract` 放开 `mode=TRACE`（**只有 TaskAgent**；ChatBot 传 TRACE 仍 400 `SKILL_TRACE_NOT_ALLOWED`，不静默降级；`includeToolOutputs`/`includeArtifacts` 任一为真 ⇒ 前端自动升级 TRACE）+ `shared` 抽取契约（`SKILL_EXTRACT_MODES_SUPPORTED` 两档 / `SKILL_EXTRACT_TRACE_RULES`（`$SKILL_DIR/scripts/...`、cwd `/work`、只读、只生成稳定命令的脚本）/ 模型输出增 `files[]` / `rewriteBareScriptPaths` / `normalizeExtractedFiles` / `resolveExtractedRuntime`（带脚本 ⇒ 强制 sandbox）/ `resolveExtractedBins`（shebang 并集）/ `SkillDraftSource.includeArtifacts|includeToolOutputs` 审计位）+ `skillExtract.service`（TRACE 带工具**完整参数**（先脱敏后裁剪）与 `kind/serverName`、`commandsOfToolCall`、`workspaceChangesOfContent`、`artifactToDraftFiles`（文本 → `assets/`，二进制 → `references/<名字>.md` 说明）、`readConversationArtifacts`（`openArtifactSource` 同一"仅本人"判据，读失败 ⇒ 502 `app.m314`）、TRACE 提示词追加规则段（SUMMARY prompt 逐字不变））+ `skillDraft.service#createSkillDraft` 收 `files`（与上传同一条写入路径：先 S3 后 JSON、失败回收并回滚）+ 前端「另存为 Skill」向导增「把产物一起带入草稿」与 TRACE/SUMMARY 徽标（仅 TaskAgent）+ i18n `app.m314` / `skillExtract.includeArtifacts*`；`skill-extract:regression` 104；**不做纠正更新（c-4）/ 覆写（c-4b）/ Fork·Proposal（c-5/c-6）**）→ P1-24c-2 SUMMARY 抽取（2026-11-16：`POST /api/conversations/:id/skills/extract`（只有会话所有者能抽，ADMIN 也没有导出他人会话的口子；`messageIds`/`turnRange` 二选一；空选择/只有系统消息/只有工具卡 ⇒ 400；ChatBot+TRACE ⇒ `SKILL_TRACE_NOT_ALLOWED`；ChatBot+产物 ⇒ 400）+ `services/skillExtract.service.ts`（服务端脱敏（`scanSkillSecrets`，凭据形状先打码）→ 头尾裁剪 → `SKILL_EXTRACT_PROMPT` 数据块 + 忽略注入 → 非流式 `chat()` 重试一次 → `parseSkillExtractOutput` zod → 写 `CREATE` 草稿（带 `source` 会话 + 消息 + 模式）；SUMMARY **默认不带原始工具输出**，勾选后才带脱敏后的输出；进程级并发闸 `SKILL_EXTRACT_CONCURRENCY`）+ `shared` 抽取契约（`skillExtractBodySchema` / `checkSkillExtractRequest` 矩阵 / `splitSkillExtractTurns` / `clipSkillExtractText` / `skillExtractModelOutputSchema` / `parseSkillExtractOutput` / `SKILL_EXTRACT_INVALID` + `SKILL_EXTRACT_FAILED` 两个子码 + `app.m309~m313`；`SKILL_DRAFT_KINDS_SUPPORTED` 收成只剩 `REVISION` —— CREATE 草稿只能由抽取生成）+ `skill_extract_model_config` 表（平台单例，`/api/admin/skill-extract-model` 两条；没配 ⇒ 回落标题模型，都没有 ⇒ 502 `EXTRACT_MODEL_UNAVAILABLE` **不降级**）+ `SkillDraft.source` / `SaveSkillFromDraft` 落 `sourceType=CONVERSATION` + `source_conversation_id/message_ids` + `SkillItem.sourceConversationId/sourceMessageIds/sourceAvailable` + 前端会话头部「另存为 Skill」向导（`SaveAsSkillButton`）/ 审核页来源条 / 列表来源徽标 / 管理面抽取模型卡；**不做 TRACE 与 TaskAgent 产物（c-3）、不做纠正更新（c-4）、不做覆盖（c-4b）**）→ P1-24c-1 Skill 草稿基础设施（2026-11-16：`shared/src/skill.ts` 草稿段（`SkillDraft` 投影 + 建/改/保存/落版本 schema + `scanSkillSecrets` 凭据形状与业务形状分档 + `computeSkillDiff` section 级 diff + `SKILL_DRAFT_NOT_FOUND` / `DRAFT_INVALID` / `DRAFT_SECRET_FOUND` / `DRAFT_KIND_MISMATCH` 四个子码 + `app.m304~m308`）+ `infra/redis` 的 `skill-draft:{draftId}`（TTL 续期）+ `config.skill.draft.*` + `services/skillDraft.service.ts`（草稿 CRUD / S3 `skill-drafts/{userId}/{draftId}/` / from-draft → v1 / revisions/from-draft → vN+1（CAS + `SkillChange.diff`）/ 顺带绑定失败只回 `bindError`）+ `routes/skillDrafts.ts` 七条 + `routes/skills.ts` 增 `from-draft` / `revisions/from-draft` / `versions` / `changes` + `skillScript#normalizeSkillDraftContent` + 前端 `api/skillDrafts` / `/skills/drafts/:draftId` 审核页（左表单右预览、800ms 防抖自动保存 + 60s 心跳、脱敏复核闸门、文件清单、REVISION 变更说明）/ 列表页「新建本地草稿」+ `skill-drafts:regression`（74）；**不接会话抽取（c-2/c-3）、不做覆写（c-4b）、不做 Fork/Proposal（c-5/c-6）**）→ P1-24b-3 脚本路径与预检（2026-11-16：`sandbox/skillScript.ts`（**新增纯函数**：`$SKILL_DIR` 绝对路径 / 裸 `scripts/...` 引用发现（只提示不拦导入）/ bins 白名单与 `sh -c command -v` 探针命令与解析 / 预检提示块）+ `skillSync#formatSkillCatalogPromptBlock` 增脚本口径小节与目录项 `bins=` + `taskAgent.ts` 在注入 Skill 目录段后跑一次 bins 预检（**只提示、不阻断派活**，探针失败只 warn）；**不新增 `run_skill_script`（脚本统一走既有 bash）**、不改镜像、不做覆写（c-4b））→ P1-24b-2 容器 skills 扩展与 refresh（2026-11-16：`infra/sandbox/base/pi-agent/extensions/skills/{index,contract}.ts`（读 `$HOME/.skills/manifest.json` → 按 manifest `tools[]` 注册 `list_skills` / `load_skill` / `read_skill_file` → **本地读只读目录**并自行按 `maxChars` 切片，**不请求** `/api/sandbox/builtin/call`；`/doubulea:skills-refresh` 幂等重注册）+ `shared#formatSkillPageText` / `normalizeSkillPagingArgs`（页文本单一实现）+ `sandbox/skillContainer.ts`（refresh 判据 / 挂载探针 / 工具集合）+ `spec.ts#SANDBOX_SKILLS_DIR_ENV`（manager 注入）+ `taskAgent.ts`（新容器挂载探针 ⇒ 失效回收容器 + `app.m303`；工具集合 0→N/N→0 才注入 refresh）+ `skillSync#readConversationSkillManifest` + 镜像 `BASE 7→8` / `TOOLKIT 10→11` + `Dockerfile` 两条 `test -f` + `infra/.env` tag；**不跑脚本（b-3）、不做覆写（c-4b）**）→ P1-24b-1 TaskAgent 宿主副本与同步（2026-11-16：`spec.ts` 第二条 bind `{SKILL_RUNTIME_ROOT}/{conversationId}` → `$HOME/.skills`（**ReadOnly**）+ `manager.ts#ensureSkillRuntimeDir`（建目录 + chown 10001，排在 buildSandboxContainerSpec 之前）+ `sandbox/skillSync.ts`（desired 集合 `{conversationId, agentId}` / manifest 指纹 / S3 补齐 `vN/<slug>` / manifest 原子写 / `current/<slug>` 原子 rename / Redis 同会话短锁 / 目录内容 + manifest 判据 ⇒ 空目录必 rehydrate；S3 / manifest 失败 ⇒ `SKILL_SYNC_FAILED`（`app.m302`），**不重建容器**；`overrides/` 与 `override` / `overrideRevision` 位先占好）+ `shared#skillManifestSchema` / `skillManifestFingerprint`（`overrideRevision` 参与；null 时既有目录指纹逐字不变）+ `sandbox/skillRuntime/reaper.ts`（独立 reaper：`conversations.updated_at` 超保留期 ⇒ 先停容器再删副本）+ `taskAgent.ts` 派活前同步 + Skill 目录段 prompt 注入 + `infra/.env.example` / `docker-compose.host.yml` 透传 `SKILL_RUNTIME_ROOT`；**不注册工具、不做容器扩展（b-2）、不跑脚本（b-3）、不做覆写（c-4b）**）→ P1-24a-4 Skill 版本提示与审计（2026-11-13：`skill:last-loaded:{conversationId}`（哈希 `skillId → version`，读写恒不抛，TTL=会话有效期）+ `orchestrator/skillVersionNotice.ts`（零依赖：只有本会话加载过且上游版本变了才提示；提示是**一条不落库的 user 消息**，下一轮重建 messages 时自然消失）+ `skillObjectCache.ts`（LRU，key = skillId+version+path，失败不缓存）+ `shared#sha256Hex` 纯 JS 标准 SHA-256 / `skillCatalogFingerprint`（b-1 manifest 用）+ 前端工具卡显示 `Skill v{n}` 与 `{slug} · {path}`，历史卡永远显示当时那一版；**不做覆写（c-4b）、不碰容器（b-1/b-2）**）→ P1-24a-3 ChatBot 渐进披露（2026-11-13：`orchestrator/skillTools.ts` 三工具 `list_skills`/`load_skill`/`read_skill_file`（恒不抛；`skillPageOf` 自行按码点切片并回 `nextOffset`，`truncateToolResult` 只兜底；`SKILL.md` frontmatter 按 DB 字段重生成）+ 本轮 `skillSnapshot`（进工具循环前读一次元数据，一轮内版本固定）+ `buildSystemPrompt` 第四段目录（`slug+name+description+version`，超 20 条收成一行、总长超预算逐条压 description；**没绑 Skill 时 prompt 逐字不变**）+ `chatBot` 分流（`serverName=Skill`，`tool_calls` 写 `skillSlug/skillVersion/skillPath`）+ `shared#buildSkillOpenAiTools`（与容器 manifest 共用参数 schema）；**不写 `skill:last-loaded`、不做版本提示（a-4）**）→ P1-24a-2 Skill 管理面（2026-11-13：`/api/skills` 列表 / 详情 / 新建（zip）/ 重新导入 / 改元数据 / 软删（被绑定时 409）/ 转移 / 单文件预览与下载 + 迁移 `20261113120000_skill_changes`（变更记录，版本历史）+ 前端 `/skills` 列表与 `/skills/:id`（文件树 + Markdown 预览 + 版本历史 + 元数据编辑）+ Agent 表单 Skill 多选（ChatBot 只列 INLINE、他人 sandbox 置灰、失败按 `data.code` 原样展示）；**不注册模型工具、不改运行时**）→ P0-3-2 遗留 · 时区偏移修复（2026-11-12：连接串固定会话 UTC + 纯 JS 写列一次性 +8h + 写入方清单/纪律，迁移 20261112000000_timezone_offset_fix）+ P1-23 界面语言切换（中文 / 英文，2026-10-26）：平台此前从未做过界面多语言（全站文案硬编码、AntD locale 写死 zhCN）⇒ 支持 zh / en 两种、默认中文。自研 typed 零依赖 i18n 运行时（`shared/src/i18n/`：`zh` 是 key 全集真相、`en` 以 `Record<MessageKey,string>` 约束 ⇒ 漏译即编译期报错；`translate()` 纯函数）+ locale 纯客户端偏好（localStorage `doubulea.locale`，口径同 themeMode）+ 切换入口（会话栏底部 + 头像菜单）+ AntD `ConfigProvider` 与 dayjs locale 联动 + 公共外壳层抽取（`AppShell` / `nav` 的 label→labelKey / `ConvRail` / `UserMenu` / `NoticePage` / `feedback` 的 `error.<CODE>` 兜底）+ 零依赖 `verify:i18n`（31 项）。零新依赖 / 零新表 / 零迁移 / 零 env / 后端零改动；本批只覆盖公共外壳层，其余 109 个前端文件按模块分批。★ 历史累积（最近在最后）→ P1-22 智能体开放平台（OpenAPI + API Key，2026-10-22）：`open_api_keys` 表（Key 归属 = 用户 + 智能体；只存 sha256，明文只回显一次）+ `usage_records.channel/open_key_id`（X1 分内外）+ `plugins/openAuth.ts`（校验链 ①–⑦：401 同一句文案 / 403 NOT_OPENABLE 与 FORBIDDEN 分开 / 429 BUSY + Retry-After / 依赖故障 500）+ 内部管理四条 `GET|POST /api/open-keys`、`PUT|DELETE /api/open-keys/:keyId`（**按人**：Key = 我 × 智能体，签发体带 agentId；吊销即删缓存键；**元数据可编辑**（2026-10-22 追加：name/scopes/过期/限额/自动审批可改，明文与 agentId 不可变，已吊销 409，保存即删缓存键））+ 对外 17 条 `/open/v1/**`（agent / models / conversations CRUD / messages / active / chat·regenerate·stream（SSE，逐字复用 docs/07）/ stop / steer / confirm / auto-approve / files / usage）+ 网关粘性 `/open/v1/conversations/:id/{chat,regenerate,stream}` + 错误码 `NOT_OPENABLE` + B4 契约链路（`openV1Spec.ts` → 入库 `openapi/open-v1.json`、`GET /open/v1/openapi.json` 与 `/open/v1/docs`、`openapi:check` / `openapi:smoke`、nginx 样例）。★ 历史累积（最近在最后）→ P1-21 工具清单热更新（绑定/缓存变化 ⇒ 重发布活会话清单；mcp-bridge /doubulea:mcp-refresh 运行期增删；toolkit 层 8→10、base 层 6→7）+ P1-19 + P1-14 R1 部署编排 + R2① 自动发现 + R3 负载感知 + R4 全局可观测 + R5 实例注册表只读端点 + R6 运维摘流/chat 首跳重试（2026-10-21）。★ R6 摘流：sandbox:drain:{id}（shared#sandboxDrainKey）+ POST /api/admin/sandbox/instances/:id/drain（仅 ADMIN；目标不在注册表 ⇒ 404）+ 注册值可选 drained（被摘那台心跳读标记后自报）+ 网关只从新 owner 候选剔除（粘性命中/点名照旧，全摘光退回完整表）+ 实例页「摘流/恢复接收」按钮；/chat 首跳失败且未写响应头 ⇒ 换一台重发一次（forwardOnce，SSE 已开流不重放）。详见 子方案/沙箱多机部署.md §九·补2。★ 历史累积（最近在最后）→ R5（2026-10-19）。★ **P1-14 · R5**：`GET /api/admin/sandbox/instances`（**仅 ADMIN**）—— 读 `sandbox:instance:*`（复用网关的 `readInstanceRegistrations` + `parseInstanceRegistrationWithPort`，判据只有一处）回 `{upstreams,discovered,items(含 load),role,selfInstanceId,loadStaleMs,error}`，Redis 抖动**如实回 error** 而不是渲染成零台；契约 `shared/src/sandboxInstance.ts` + `services/sandboxInstance.service.ts` + `routes/sandboxInstances.ts` + 前端 `/admin/sandbox-instances` 页。★ **P1-14 · R3/R4**：`shared#selectUpstream` P2C（三级字典序 占用率→队深→ChatBot 在飞，平局按 cursor，随机源注入）+ `InstanceLoad` 进注册值（`sandbox/owner.ts#sampleInstanceLoad`，ChatBot 闸提到 `orchestrator/load.ts` 供心跳复用）+ 网关 `/health.load` 每台上游 `{slotsUsed,slotsTotal,queueDepth,chatbotInFlight,ageMs,stale}` + `ROUTER_LOAD_AWARE`（默认开）/`ROUTER_LOAD_STALE_MS`（派生 2× 心跳）；粘性优先不变，无新鲜负载/心跳关/单实例 ⇒ 退回轮询。自证 `router:regression`（**43**）。★ 历史累积（最近在最后）→ P1-19 + P1-14 R1 部署编排（一个镜像两个角色 + 两套 compose + 自动发现，2026-10-19）。★ **P1-14 · R1**：`infra/router/Dockerfile`（业务后端与路由网关**同一个镜像**，三阶段 deps→build→runtime，tini 作 PID 1、非 root 10001）+ `docker-compose.host.yml`（每台：`network_mode: host` + 挂 `docker.sock` + 工作区**同路径** bind mount + 每台 egress；egress 先等 `doubulea-sandbox` 网出现再接网）+ `docker-compose.router.yml`（网关：不挂 docker.sock、`DOUBULEA_SANDBOX_ROLE=router`）+ 根 `.dockerignore`（任何 `.env` 不进镜像）+ `infra/scripts/router-image.mjs`（`pnpm router:build`，tag 来自 `versions.mjs#platformImageRef`，`--save`/`--push`）+ `infra/scripts/router-compose-check.mjs`（`pnpm router:config`）+ `infra/.env.example` 两段。★ **角色判据（新增模块 `sandbox/roleOverride.ts`）**：同一镜像两个角色 —— 显式 `DOUBULEA_SANDBOX_ROLE` 优先，未声明时「配了 `SANDBOX_IMAGE` **且**本机能拿到 Docker」才算宿主（只看镜像不够：网关容器会读三台共用的 `SANDBOX_IMAGE`）；网关进程在起服务前 `applySandboxRoleOverride` ⇒ **不抢实例名 / 不登记心跳（否则自动发现会把网关自己当上游 ⇒ 回环）/ 不对账 / 不起出口② listener**，`ensureSandbox` 回 `NOT_CONFIGURED` 并说明原因（否则会走到 Docker、报指向错误的「建容器失败」）。★ **R2① 实例自动发现**：`shared/src/routerInstance.ts`（注册值契约：解析 / 缺端口补全 / 合并）+ `backend/src/router/discovery.ts`（`SCAN sandbox:instance:*` → 上游表 = **静态种子 ∪ 发现到的**；**id→地址映射**供粘性翻译；过期只排后不摘除；Redis 失败保持上一轮）+ `ROUTER_DISCOVERY_SEC`（默认 10s，0 = 关闭）+ 网关每个请求读进程内快照 + `/health` 增 `discovery{enabled,seed,discovered,stale,registrations,lastScanAt}`+ 网关**自动读 `infra/.env`**（与后端同款进程环境优先）。★ **两个实测坑**：`COPY --from` **不跟随软链**（`node_modules/@doubulea/shared -> ../../shared` 拷贝后悬空 ⇒ 运行期 `ERR_MODULE_NOT_FOUND`、构建期无错）⇒ 镜像里显式重建链接；compose `command:` **没有 WORKDIR 语义** ⇒ 镜像 CMD 与网关 command 一律绝对路径。自证 `pnpm router:build`（真构建 813MB）+ `pnpm router:config`（两套 compose 均过）+ 容器内真跑（默认 CMD 走到后端配置校验；网关角色 /health 两种 discovery 形态）+ `pnpm -r typecheck`（三包 Done，Node 22）+ `eslint` + `router:regression`（**31**）+ `config:check`；⚠️ 多机真跑（子方案 §八 6 R1~R6）留给用户。★ 历史累积（最近在最后）→ P1-19 MCP 工具网关（渐进披露：工具多时只下发两个内置工具 list/call，其余按需发现，2026-10-16）。**问题**：Agent 绑多台 MCP server、每台几十个工具 ⇒ 原实现把**全部**工具（+内置）一次性放进 `tools` 逐轮下发，上下文被几十上百个工具定义挤爆、模型挑工具准确率下降。**方案（用户定案）**：混合网关 —— 全部工具总数 ≤ 阈值（`MCP_INLINE_TOOL_LIMIT`，默认 24）⇒ 全部直接下发（旧行为逐字不变）；**超过**阈值 ⇒ 只直接下发 Agent 标的**常驻工具**（没有则一个都不直接下发），其余走网关：内置 `mcp_list_tools`（按 server/关键词列目录）+ `mcp_call_tool`（按名调用，**入口改写成一次真实调用** ⇒ 危险确认/凭据/卡片/错误回填逐字复用既有 MCP 链路，网关不引入第二条执行语义）。**新增/改动**：`shared/src/mcp.ts`（两个网关工具名/常量/`isMcpGatewayToolName`/`mcpListToolsArgsSchema`/`mcpCallToolArgsSchema` + `pinnedMcpToolNamesFromConfig` 契约）+ `backend/src/mcp/gatewayModel.ts`（**纯函数**：`selectMcpInlineTools`/`filterMcpToolEntries`/`formatMcpToolCatalog`）+ `backend/src/orchestrator/mcpGatewayTools.ts`（工具定义 + `executeListMcpTools` + `resolveMcpGatewayCall`）+ `services/mcpCall.service.ts#resolveMcpToolCatalog`（改返回 `{tools(仅直接下发), routes(全部), entries, servers, gatewayActive}`；**两个网关名先占住跨 server 命名集合**，避免真实工具撞名）+ `orchestrator/chatBot.ts`（按 `catalog.gatewayActive` 下发网关工具 + 循环里分流 `mcp_list_tools`/`mcp_call_tool`）+ 沙箱同策（`sandbox/mcpMap.ts#inlineTools` + `sandbox/proxy.ts`：只注册 `inlineTools`、网关当**内置工具**走 `/api/sandbox/builtin/call` ⇒ **容器镜像零改动**）+ 常驻工具存储复用既有 `agent_components.config`（`{ pinnedMcpTools: [...] }`，**无迁移**）+ `shared/src/agent.ts`（`pinnedToolNames` 读/写契约 + `pinnedMcpToolNamesFromConfig`）+ `agent.service.ts`（`config` 读写 + 集合判等含常驻）+ 前端 `AgentFormPage`/`agentModel.ts`（常驻工具选择器；**保存随绑定一起提交**，否则整体替换会清空）+ `config`/`infra/.env.example`（`MCP_INLINE_TOOL_LIMIT`）。自证 `pnpm -r typecheck`（三包 Done，Node 22）+ `eslint`（改动文件）+ `pnpm gateway:regression`（**14**）+ `config:check`；⚠️ 端到端真跑（真 server 工具数超阈值 → 目录/调用、危险工具经网关仍弹确认、沙箱容器）留给用户。★ 历史累积（最近在最后）→ P1-18 资产共享与用户组标签（可见范围重设计 + 受众组 + Provider 用户级凭据，2026-10-16）。**授权跟着使用路径走**（核心定案）：**Agent 是唯一共享单位**，模型只能通过 Agent 被使用、组件（KB/MCP）也通过 Agent 被使用 ⇒ "谁能用这个 Agent"决定"谁能用它的组件与模型"。**子批 A（可见范围重设计）**：`AssetVisibility` 加 `SHARED`（`PRIVATE`/`SHARED`/`PUBLIC` 三档）+ 新表 `agent_audiences`（`subject_type` USER/GROUP 多态无 FK）；**Agent = 三档**（唯一带 per-user 受众）、**知识库/MCP = 两档**（服务层/契约拒 `SHARED`）；**取消可见性闭包**（删 `assertAgentPublicClosure`/`canReferencePublicly`/`ASSET_VISIBILITY_CLOSURE_HINT`，改 PUBLIC/SHARED 不再 422）+ **删运行时组件过滤**（`chatBot#filterVisibleAssetIds`）；**删除 Provider 定向分享**（`provider_shares` 表/端点/`ShareProviderModal`）；Provider **读 = 全体登录用户（平台模型池，人人可见、只读）、写 = 所属人 + ADMIN**（2026-10-16 修订：初版误把读也收成"所属人+ADMIN"，导致 MEMBER 打开模型池为空、建 Agent 也选不到平台模型）。**子批 B（受众组 + 用户搜索）**：`user_groups`/`user_group_members`（ADMIN 维护，组端点 = `GET /api/user-groups` 登录可读 + `/api/admin/groups` 六条管理，删组连带清受众行）+ **登录可用**用户搜索 `GET /api/users/search`（只回 `{id,name}`、ACTIVE、限 20）；受众选择器按 人/组 圈选（**标签本次未做**，见 06 待决）。**子批 C（Provider 用户级凭据）**：`model_providers.credential_mode`（SHARED/PER_USER）+ 新表 `provider_user_credentials`（`(provider_id,user_id)`、AES-256-GCM、AAD=`user:provider:<uid>:<pid>`）+ `/:id/my-credential` 三条端点（登录即可、仅本人、ADMIN 无后门）；`readProviderCredential`/`resolveChatTarget`/`resolveEmbeddingTarget` 增"凭据主语"（SHARED 取 Provider Key、PER_USER 取调用者 Key，缺 ⇒ **424 NEED_CREDENTIAL**），主语贯通会话（`viewer.id`）/沙箱（会话发起者）/记忆提取（用户）/embedding 与 caption（**库所属人**）。→ 迁移 `20261016120000_asset_acl`（在同名未提交迁移上就地改：加 `SHARED` 值 + `agent_audiences` + `user_groups`/`user_group_members` + `provider_user_credentials` + `credential_mode`，删 `provider_shares`）。★ **施工修订（2026-10-16 用户定案）**：① 用户组**并进「用户管理」页第二 tab**（删 `/admin/groups` 路由 / `nav.ts` 的 `GP` / `ADMIN_GROUPS_PATH`；组读取走登录可用的 `GET /api/user-groups`）；② **「我的 Key」只在「各自 Key」模式出现**（`SHARED` 行不显示，共享 Key 在编辑表单改；「凭据」列按模式显示"已配置/未配置"与"我已配置/我未配置"）；③ 补普通用户配置入口：新增 `GET /api/model-providers/my-credentials`（从"我能用的 Agent"倒推待配的 `PER_USER` Provider）+「我的凭据」页「模型 Provider · 我的 Key」区，424 文案指向该页。自证 `pnpm -r typecheck`（三包 Done，Node 22）+ `eslint` + `check:batch` + `verify:asset-acl`（24）；**真跑取证留给用户**。★ **2026-10-16 用户反馈修订**：① MCP **连通测试**收窄为**所属人 + ADMIN**（`testMcpServer` 先 404 再 403；前端「测试」并入 `canEdit`）；② `listMyProviderCredentials` 增列**全部启用的 `PER_USER` Provider**（成员能在「我的凭据」看到各自 Key 配置入口）；③ **新建对话前模型 Key 预检**（`features/chat/modelKeyGuard.ts` + `MissingModelKeyModal`：池内模型分"能用 / 被 Key 挡住"，**一个能用的都没有**才在 `AgentPicker` 拦；有能用的就放行，默认模型缺 Key 时自动换一个能用的（优先共享 Key），手动选到缺 Key 的模型时由选择器弹窗；`ChatPage` 发送前兜底）；④ Provider **读 = 全体登录用户**（平台模型池，只读）、写 = 所属人 + ADMIN。★ 历史累积（最近在最后）→ P1-17 沙箱执行环境：运行时与依赖（a+b+c 全量落地，2026-10-14）：运行时预烘焙（方案 B 一栈一份镜像 none/node/python/go/java/rust + `Conversation.runtime` + `ensureSandbox` 按会话选镜像 + `doubulea.runtime` 标签复用前比对 + 回退 `SANDBOX_IMAGE`）+ 依赖运行期拉（`workspace/dependencyModel.ts` 名单一处定义：依赖目录不进索引/产物/冷备、不算源码配额、中介写不进；依赖字节单独计量）+ 凭据隔离（`sandbox/credentialPhase.ts`：`bash` 装依赖/跑项目命令 ⇒ 会话钉 `run` 相 ⇒ `gitProxy` 拒凭据 CREDENTIAL_ISOLATED；helper 只实现 get = 只读；全量审计）。自证 pnpm -r typecheck（三包 Done，Node 22）+ pnpm check:batch（真跑留给用户）。★ 历史累积（最近在最后）→ P1-16 沙箱出网范围与注册表专用代理（P1-16a 平台级出网范围落地，2026-10-14；P1-16b 注册表专用代理经决定不做、关闭）：`egress_policy.scope` 三档（ALL 全放行 / NONE 仅模型 / REGISTRY 模型+取包，默认 ALL）+ `resolveEgressPolicy`（范围 + 两张表 + 模型池 → 解析后两张表，收窄档空放行项兜 deny=[*]）+ 平台出网策略页出网范围下拉 + `egress-up.sh` 读 scope 解析成代理的 {allow,deny}（代理不做 per-conversation）；P1-16b 关闭 ⇒ REGISTRY 以主机级放行为最终形态。★ 施工修订（用户定案 2026-10-14）：初版按会话级出网覆盖（Conversation.egressScope + per-container token + 策略文件 tokens/conversations + POST /:id/egress-scope + 会话下拉）实现，用户要求"不要放在会话里配、放到出网策略里配、默认全放行" ⇒ 改平台级并移除全部会话级机制。自证 egress:regression（16）/ verify:admin-ui（82）/ verify:chat-home（30）/ pnpm -r typecheck + eslint + build:frontend。★ 历史累积（最近在最后）→ P1-15 聊天主页与信息架构改造（以聊天为主页 + Code 模式布局，2026-10-12；前端为主 + 一条后端端点 `GET /api/conversations` 与用量权限放宽）。★ 历史累积（最近在最后）→ P1-12 + P1-8a 长期记忆 v2（两层作用域 + 按需检索，2026-10-10 需求变更）。① 契约 `shared/src/memory.ts` v2：`MEMORY_KINDS`=PROFILE/PREFERENCE/HABIT/HIGHLIGHT/OTHER + `MEMORY_SCOPES`（派生 `scope`）+ `RECALL_MEMORY_TOOL_NAME` + `updateMemoryBodySchema.agentId`(null=提升为全局) + `memorySettingsSchema.memoryProfileMax` + `memoryNoticeSchema.memoryScope` + `listMemoriesQuery.scope`。② 迁移 `20261010140000_memory_kind_values`（枚举加值）+ `20261010141000_memory_kind_backfill`（旧数据 CASE backfill + `users.memory_profile_max` + 检索索引 `(user_id,agent_id,kind,created_at desc)`）。③ 服务 `services/memory.service.ts`：`buildUserProfileBlock`（USER 常驻画像，上限用户可调）+ `buildMemoryToc`（AGENT 极简目录 TOC，解决"模型不知道有记录"）+ `recallMemories`（关键词，未命中显式文案）；`updateMemory` 支持 `agentId`（提升/降级）；settings 读写 `memoryProfileMax`。④ 编排：`memoryTools` 的 `remember` 加 `scope` + 新增 `recall_memory` 执行体；`memoryExtract` **只写 USER 画像/偏好**（AGENT 记忆改为模型驱动，不再每轮规则抽取）；`chatContext#buildSystemPrompt` 按 §8.4a 合成（人设→默认→USER 画像→AGENT TOC+记忆工具说明与反幻觉→能力/规则）；ChatBot / TaskAgent / `memoryDoc` 注入画像+TOC、注册 `recall_memory`、**不再注入 AGENT 正文**；沙箱 `/api/sandbox/builtin/call` 增 `recall_memory` 代跑。⑤ 前端：记忆面板**作用域分组/筛选** + 作用域选择 + **提升为全局** + 提示文案按作用域分流 + `recall_memory` 工具卡。自证 `pnpm verify:memory-ui`（9 项）；`verify:chat-sse`（92）/`verify:usage-ui`（13）未回归。⚠️ AGENT 记忆由模型决定、检索先关键词（向量预留）。**2026-10-10 修订**：`remember` 工具也尊重会话级「不记入记忆」（`memoryExcluded=true` 拒绝写入），与后端偏好检测一致；用户显式"记住：…"仍不受限。上一层是 **P1-8**。★ 叠 **P1-9 P0+P1+P2+P3 工作区（2026-10-12，WIP）**：`shared/src/workspace.ts` 契约 + `workspaces` 五表迁移 + `config.workspace` + `backend/src/workspace/`（归一化/realpath 判据 · CAS 写 · 事件总线 · watcher · 孤儿 reaper · claims · proxy · edit · sse）+ 沙箱 `/work` 具名卷→宿主 bind mount + `routes/workspace.ts`（六条 + 事件 SSE，仅本人）+ `services/previewHeaders.ts` + 沙箱代理端点 `/api/sandbox/workspace/{read,write,edit}` + 容器内 pi workspace 扩展（默认 env 关闭）+ `sandbox/proxyAuth.ts` + 会话 `codeMode` 持久列（迁移 `20261012110000_conversation_code_mode`）+ `POST /:id/code-mode` + 派活注入 `DOUBULEA_WORKSPACE_MEDIATION=1` + 前端 `api/workspace.ts`/`stores/workspace.ts`/`workspaceModel.ts`/`WorkspacePanel.tsx`（编辑器为原生 textarea，非 CodeMirror）+ ChatPage 接线 + P4 变更集（`foldWorkspaceEvents` + `GET /workspace/changes` + 面板「最近变更」）；**P4 R1 steer 中途注入（2026-10-12 复核 pin `0.87.1` 运行时原型：`{type:\'steer\',message}` → `success:true` + `queue_update`）**：`bridge#steer` 运行时命令通道 + `chat.steer:{id}` 列表信号 + `ChatProducerInput#onSteer` + TaskAgent 双源（用户插话 / 工作区 USER 写主动感知，落到助手 turn 边界）+ `POST /:id/steer` + 前端「边跑边插话」入口（仅沙箱会话）；★ P4 R2 撤销本轮（2026-10-12）：`workspace/blob.ts` 本地内容寻址历史字节（覆盖/删除前 stash）+ `workspace/round.ts` 轮次起止标记（Redis）+ `service#revertWorkspaceRound`（按 `beforeVersion` CAS 回写，轮末后被改过记 conflict、缺历史记 unavailable、二进制/改名记 unsupported）+ `POST /:id/workspace/revert`（`dryRun` 可预演）+ 前端「撤销本轮」入口；★ P5 R3 S3 冷备/恢复（2026-10-12）：`workspace/coldModel.ts`（纯：内容寻址键 `workspaces/{id}/blobs/{sha256}` + 恢复计划）+ `workspace/cold.ts`（写后异步去抖上行 + `s3Key` 回填 + 空目录 `restoreWorkspaceFromCold` + 按前缀删孤儿）+ `service#ensureWorkspace` 空目录 rehydrate + `store#workspaceDirIsEmpty` + `reaper` 清孤儿时清冷备 + `sandbox/manager` 派活前 rehydrate + 退出前排空队列；★ P5 R4 artifact 集成（2026-10-12，产物 = 工作区变更集视图）：新增 `sandbox/artifactChanges.ts`（纯函数：变更集 → 产物路径，隐藏/`.git`/node_modules 排除）+ `collectRoundArtifacts` 判据由"容器快照 diff"改为"本轮工作区变更集"（`shared#foldWorkspaceEvents`）并从**宿主工作区 FS** 读字节 + TaskAgent 轮次起点前 `reconcileWorkspaceOnce`（setup 写落定、不被收成产物）；快照基线与 `docker exec` 扫容器退役；★ P5 R5 保留期清理（2026-10-12，会话仍在但工作区超保留期即整份收）：`workspace/reapModel.ts`（新增纯函数：`workspaceRetentionCutoff`/`isWorkspaceExpired`，严格 `<`）+ `reaper.ts` 新增 `reapExpiredWorkspaceDirs`（判据 `workspaces.updated_at < now - 保留期`，与产物共用 `ARTIFACT_RETENTION_DAYS`，已决 4；有活体容器 `RUNNING`/宽限 `CREATING` **跳过**）+ `purgeWorkspace`（先删 S3 冷备、失败保留行下一轮再试 ⇒ "对象删成功才删行"；再停 watcher/丢弃去抖冷备、删本地目录+历史字节、删 DB 行）+ 孤儿路径补"孤儿本地历史字节目录 GC" + 周期清理器 `startWorkspaceReaper`/`stopWorkspaceReaper`（1h；启动另跑一次）+ `ensureWorkspace` 只在行缺失时才写（读路径不再刷新 `updated_at`，否则保留期永不到期）+ `cold#dropPendingWorkspaceBackups` + `deleteWorkspaceColdBlobs` 改为 `{removed,failed}`；CodeMirror 待后续**。`workspace:regression`（34 项）+ `verify:workspace-ui`（12 项）+ `verify:chat-sse`（93 项）全绿。★ 叠 **P1-9 P6 R6 配额/二进制硬化（2026-10-12，WIP）**：`backend/src/workspace/quotaModel.ts`（**新增**纯函数：`looksBinaryWorkspaceContent`（前 8KB 见 NUL ⇒ 二进制，git `buffer_contains_NUL` 同款）+ `decideWorkspaceQuota`（`BINARY_CONTENT`/`FILE_TOO_LARGE`/`TOO_MANY_FILES`/`TOO_MANY_ROWS`/`TOTAL_TOO_LARGE` 逐条判定）+ `isWorkspaceWriteRateExceeded`/`workspaceWriteRateWindowStart`）+ `backend/src/workspace/rateLimit.ts`（**新增**：`assertWorkspaceWriteRate`，Redis 固定窗口 `INCR`，超限抛 `BUSY`/429，Redis 抖动 **fail open**）+ `infra/redis#workspaceWriteRateKey`/`WORKSPACE_WRITE_RATE_TTL_SEC` + `config`（`WORKSPACE_MAX_ROWS`=20000 含墓碑 / `WORKSPACE_WRITE_PER_MIN`=600 且 `maxRows ≥ maxFiles` 校验）+ `workspace/service.ts`（`WorkspaceFileSource.binary` + 读/写两侧二进制闸门 + `assertWithinQuota` 重写为"现状快照 → `decideWorkspaceQuota`"）+ `workspace/store#workspaceContentIsBinary` + `routes/workspace`（保存/新建限流）+ `workspace/proxy`（`write`/`edit` 限流 + 读二进制闸门 + `BUSY` 按 200 结论回）+ `workspace-regression`（**43** 项，新增 N1–N9）；★ 叠 **P1-9 P7 R7 CodeMirror 6 编辑器（2026-10-12，P1-9 首次引前端新依赖）**：`frontend/package.json` 增 11 个 `@codemirror/*`（5 内核 `state`/`view`/`commands`/`language`/`search` + 6 语言包 `lang-{javascript,python,html,css,json,markdown}`）+ `frontend/src/features/chat/CodeMirrorEditor.tsx`（**新增**：`EditorView` 只建一次的受控壳 —— 外部 `value` 整篇替换、语言/只读 `Compartment` 热切换、`Mod-s` 保存、行号/高亮/历史/括号匹配/搜索/多选/折行 + 默认高亮 + 自定义浅色主题）+ `workspaceModel.ts#workspaceEditorLanguage`（**纯函数**：扩展名 → 语言 id，`workspaceModel.ts` 仍零 CodeMirror 依赖）+ `WorkspacePanel` 用编辑器替换 `<textarea>`；自证 `verify:workspace-ui`（**14** 项，新增 W13/W14）+ `verify:chat-sse`（93）+ `frontend build` + `pnpm -r typecheck`（三包 Done，Node 22）全绿。⚠️ 只引 CodeMirror 家族（无 `@lezer/highlight` 直接依赖）；语言包按需（js/ts·json/html/css/py/md 七族，其余纯文本）；单标签、无 lint/补全（后续增强）。★ 叠 P1-9 P2 R8 容器内 pi workspace 扩展最小原型复核 + 对齐 pin 0.87.1（2026-10-12）：真跑 pin 0.87.1 容器（假上游 SSE + DOUBULEA_WORKSPACE_MEDIATION=1）确认①同名覆盖 read/write/edit 生效（发给 LLM 的 tools[] 是本扩展定义）②写经 /api/sandbox/workspace/* 带 baseVersion 走 CAS③CONFLICT 回喂模型；据此把扩展 edit 形状由 old_string/new_string 对齐为 {path, edits:[{oldText,newText}]}（新增 backend workspace/edit.ts#applyWorkspaceEdits 原子多改 + 代理端点改 {path, edits[], baseVersion?} 兼容旧形）+ 三个覆盖工具补 promptSnippet/promptGuidelines/constrainedSampling（覆盖时不给会把内置工具从系统提示 <tools> 里静默抹掉）+ infra/sandbox/versions.mjs 层版本 5→6（P2 加扩展却漏升 ⇒ 宿主 toolkit:5 里根本没有该扩展，需重建镜像并改 .env）；自证 workspace:regression（44 项，新增 F3）+ pnpm -r typecheck（三包 Done，Node 22）+ check:batch。★ 叠 P1-14 沙箱多机部署（路线 A）+ P1-9 R9 多机粘性路由（2026-10-12）：实例身份 SANDBOX_INSTANCE_ID（默认 hostname）+ 启动同名抢注自检（sandbox/owner.ts#claimInstanceIdentity）+ 会话→实例目录 sandbox:owner:*（读/写/清）+ 实例在线注册表 sandbox:instance:*（心跳 3× TTL）+ 三处对账/空闲回收按 instanceId=self 过滤 + recycleSandbox 归属断言 + 队列键自动加 :instanceId 后缀 + Sandbox.instanceId 列（迁移 20261012120000_sandbox_instance_id，回填 default）+ 工作区钉机记录寿命跟随保留期（ensureWorkspaceOwner，早于建容器）+ 路由网关 backend/src/router/*（自研 Fastify，按会话粘性转发 /chat /stream /regenerate /workspace*，SSE 流式透传、不设 idle 超时，其余轮询）+ shared/router.ts 路由分类与上游选择（纯函数）+ 回归 router:regression；自证 pnpm -r typecheck + eslint + router:regression + workspace:regression（44）未回归 + check:batch。★ P1-9 R10 复核结案（2026-10-12，纯文档批/零代码）：剩余清单 R10「CLI/终端产物区（前端）与工作区面板的整合口径」按自带判据复核 `子方案/Code模式工作区.md` §六/§十 ⇒ 设计不要求、从清单移除（产物区与工作区面板关系已由 P3 第三列 Code 模式切换 + R4 产物=工作区变更集视图定案落地）；余项仅 R11（git 凭据）。★ 叠 P1-9 R11 git 凭据注入 + 出网默认放行（2026-10-12）：契约 `shared/src/gitCredential.ts`（`SSH_KEY`/`HTTPS_TOKEN` + item/list/create/update/delete + `missingGitCredentialSecretFields`）+ 迁移 `20261012130000_git_credentials`（`git_credentials` 表 + 枚举，挂 `User`）+ `services/gitCredential.service.ts`（**用户级**凭据：AAD=`userId:kind:label`、AES-256-GCM、`hasValue` 出口、条数闸门 `GIT_CREDENTIAL_MAX_PER_USER`）+ `routes/gitCredentials.ts` 四条（`GET/POST/PUT/DELETE /api/git-credentials`，仅本人、ADMIN 无后门）+ `sandbox/gitCredential.ts`（**纯函数**：`gitCredentialEnv`（SSH 的 `GIT_SSH_COMMAND` + HTTPS 的 `GIT_CONFIG_*`，token 不落盘）+ `gitCredentialFiles`（`.ssh` 0700 / `id_*` 0600 / `known_hosts` 0644））+ `sandbox/tar.ts`（**手写 ustar 编码器**）+ `sandbox/docker.ts#putArchive`（第一个消费方）+ `sandbox/manager.ts`（派活时按用户解密注入：env 进 spec、文件 `putArchive` 到 tmpfs `$HOME`，**绝不写 `/work`**）+ `config`（`SANDBOX_EGRESS_ALLOW_HOSTS`=* / `GIT_CREDENTIAL_MAX_PER_USER`=5）+ `infra/scripts/egress-up.sh`（读 `.env` 白名单）；前端 `/settings/git-credentials`（`pages/settings/GitCredentialsPage.tsx` + `gitCredentialModel.ts` + `api/gitCredentials.ts` + 路由/导航）；自证 `pnpm -r typecheck`（三包 Done，Node 22）+ 改动文件 `eslint` + `git:regression`（**19**）+ `verify:git-credentials-ui`（**10**）+ `workspace:regression`（44）/`router:regression`（17）未回归 + `frontend build` + `check:batch`。⚠️ 真跑（配只读 deploy key → `git clone` 私有仓库；容器回收后 `$HOME` 无残留）留给用户。★ 叠 P1-9 R11 修订 —— git 凭据改**按需拉取**（2026-10-13）+ egress 黑白名单平台化。**为什么改**：原设计的 `putArchive` 把 SSH 私钥注到容器 tmpfs `$HOME`，但容器 `ReadonlyRootfs:true` ⇒ Docker 归档 API 直接 400（`container rootfs is marked read-only`），私钥从来落不了盘（`$HOME/.ssh` 恒空、`GIT_SSH_COMMAND -i …` 指向不存在的私钥）；token 也只能建容器时定死。**改法**：凭据**不进容器**（不落盘、不进 env），容器里只有两个 toolkit 预烘焙的无状态 helper（`/opt/sandbox-git/git-credential-doubulea.mjs`（`credential.helper`）+ `git-ssh-doubulea.mjs`（`GIT_SSH_COMMAND`，把私钥按需写到可写的 `/tmp` 再 exec ssh）），git 用时经出口②回调 `POST /api/sandbox/git/credential`（令牌即会话身份，主语 = 会话发起者）按需取回 ⇒ 绕开 RO rootfs、改凭据不用重建容器。**新增**：`sandbox/gitProxy.ts`（端点）+ `sandbox/gitCredential.ts` 重写（`gitCredentialHelperEnv`（**不含秘密**）/`selectGitCredential`（按 protocol+host 挑）+ helper 路径常量）+ `spec.ts#SANDBOX_GIT_CREDENTIAL_PATH` + `listener.ts` 注册 + `manager.ts`（去掉解密与 `putArchive`，只注入固定 helper env）+ 两个容器脚本 + toolkit `Dockerfile`/`selfcheck.sh`（+2 断言）+ `versions.mjs` 层版本 `7→8` + `.env` 镜像标签。**egress 平台化**：`shared/src/egressPolicy.ts`（纯函数）+ 迁移 `20261013100000_egress_policy`（单例表）+ `services/egressPolicy.service.ts` + `routes/egressPolicy.ts`（`GET/PUT /api/admin/egress-policy`，仅 ADMIN）+ 前端 `/admin/egress` 页 + `egress-up.sh`（读表写策略文件）+ `egress-proxy.mjs`（模式/黑名单/审计，deny 优先、两张表都空=全放行）。自证 `git:regression`（**14**，重写）+ `egress:regression`（**9**，新）+ 两脚本本地冒烟（HTTPS 取凭据 / SSH 注入 `-i` 与回落）+ `pnpm -r typecheck` + `eslint`。⚠️ 端到端（真容器 `git clone`、平台→代理热更新）留给用户真跑；`sandbox/tar.ts` 与 `docker.ts#putArchive` 保留为通用原语但已不再用于 git 凭据。',
    address,
  })
  logger.info(
    {
      address,
      envFile: envFile.path ?? null,
      config: describeConfig(config),
      routes: app.printRoutes({ commonPrefix: false }),
      bootEnvelope,
    },
    `后端已启动：${address}（健康检查 GET /health）`,
  )

  // 流水线 worker：**在 listen 成功之后**才启动（绑定失败就没必要开始消费任务），
  // 且刻意放在 `index.ts` 而不是 `buildApp()` —— `app.inject` 式的契约验收（verify:app）
  // 不该顺带拉起一个消费者（那会要求它连 Redis，还会莫名其妙开始吃队列里的任务）。
  logger.info(getPipelineWorkerStats(), '正在启动文档流水线 worker')
  startPipelineWorker()

  // ★ P1-25e-3：身份心跳 —— 控制面**恒续** `cp:instance`（与"本机跑不跑容器"无关），
  //   legacy 执行面时一并续 `sandbox:host` 占位。网关自动发现只读 `cp:instance:*`。
  //   网关角色**不登记**（否则自动发现会把网关自己当上游 ⇒ 回环）。
  if (ownsControlPlaneIdentity) startIdentityHeartbeat()
  else logger.info('网关角色 ⇒ 不登记 cp:instance / sandbox:host（只读上游表）')

  // ★ P1-25e-4：执行面只剩 host —— 控制面不做本机容器对账（容器与容量归 sandbox-host）。
  //   但**空闲回收必须留在控制面**：host 只收已停止的容器（它不知道这一轮说完了没有），
  //   running 容器按 `sandboxes.last_active_at` + `chat.active` 由 `startArtifactReaper()`
  //   里的空闲回收收口；动作仍走 host API（`recycleSandbox`），控制面不碰 Docker。
  if (ownsControlPlaneIdentity) markInstanceStartupReady()
  logger.info('沙箱执行面 = sandbox-host（控制面不做本机容器对账；空闲回收经 host API）')
  startArtifactReaper()

  // Code 模式工作区（P1-9）：启动时清一次"会话已没、目录还留着"的孤儿工作区，
  // 再清一次"会话仍在、但工作区超保留期"的（P5 · R5；与产物保留期共用同一个值，已决 4）。
  // ⚠️ 失败只 warn —— 工作区清理不该让后端起不来（与沙箱对账同款纪律）。
  await reapOrphanWorkspaceDirs()
    .then((report) => {
      if (report.removed > 0 || report.removedBlobDirs > 0) logger.info(report, '工作区 reaper：已清理孤儿工作区')
    })
    .catch((error: unknown) => {
      logger.warn({ err: error }, '工作区 reaper 启动清理失败（已忽略）')
    })
  await reapExpiredWorkspaceDirs()
    .then((report) => {
      if (report.removed > 0) logger.info(report, '工作区 reaper：已清理超保留期工作区')
    })
    .catch((error: unknown) => {
      logger.warn({ err: error }, '工作区 reaper 保留期清理失败（已忽略）')
    })
  // 保留期以"天"计，周期清理器每小时兜一轮（启动那一次上面已经跑过了）。
  startWorkspaceReaper()

  // Skill 宿主副本（P1-24b-1）—— **独立 reaper**（判据 = `conversations.updated_at`，
  // 与工作区那条表行驱动的不共用，见 `sandbox/skillRuntime/reaper.ts` 文件头）：
  // 启动先清一次"会话已不存在"的孤儿副本，再清一次"会话仍在、但很久没动"的。
  // ⚠️ 与工作区同款纪律：失败只 warn —— 副本是可再生的，清理不该让后端起不来。
  await reapOrphanSkillRuntimeDirs()
    .then((removed) => {
      if (removed > 0) logger.info({ removed }, 'Skill reaper：已清理孤儿宿主副本')
    })
    .catch((error: unknown) => {
      logger.warn({ err: error }, 'Skill reaper 启动清理失败（已忽略）')
    })
  await reapExpiredSkillRuntimeDirs()
    .then((report) => {
      if (report.removed > 0) logger.info(report, 'Skill reaper：已清理超保留期宿主副本')
    })
    .catch((error: unknown) => {
      logger.warn({ err: error }, 'Skill reaper 保留期清理失败（已忽略）')
    })
  startSkillReaper()

  // 出口②（P0-3-3）：**独立 listener**，只挂 `/api/sandbox/*`（自 P0-3-9b 起是
  // `GET /api/sandbox/mcp/tools` 与 `POST /api/sandbox/mcp/call` 两条，见 `sandbox/proxy.ts`）。
  // 放在对账之后起：对账会清掉上一个进程留下的容器，而"能连回来的容器"此刻一个都不该存在。
  // ⚠️ 与前面几项同款纪律：**失败只 warn**（没配镜像 / 端口被占 / Docker 不可达都不该让后端起不来）。
  const listenerUp = await startSandboxListener()
  logger.info(getSandboxListenerStats(), listenerUp ? '沙箱代理 listener 就绪' : '沙箱代理 listener 未就绪')

  // 定时任务调度器（P1-6，2026-10-09 需求变更）：**进程级后台组件**，同 `startPipelineWorker`
  // 的纪律放在 index.ts（不放进 buildApp —— 否则 app.inject 式契约验收会顺带把调度器拉起来）。
  // ⚠️ 必须在 listen 之后：`app.inject` 验收不该触碰到点派活。
  logger.info(getScheduledTaskStats(), '正在启动定时任务调度器')
  startScheduledTaskScheduler()

  // ★ P1-25b-5：egress 策略的周期下发（设计稿 §9「周期心跳里推给每个已注册 host」）。
  //   没有 host 注册时是一次空转（`listRegisteredHosts` 的 SCAN 结果为空），所以 v1 单机部署零成本。
  //   `SANDBOX_EGRESS_PUSH_SEC=0` 关闭（只保留"改策略即下发"那一次）。
  stopEgressPusher = startEgressPolicyPusher({ intervalSec: config.sandbox.egressPushSec })
  logger.info({ intervalSec: config.sandbox.egressPushSec }, 'egress 策略周期下发已启动')

  // ★ P1-25f-1：制品 GC（runtime / toolbox / agent 的镜像与物化目录；控制面只算存活集）。
  //   与 egress 同款：没有 host 注册时是一次空转（不会误删本机 —— 控制面本来就没有本机字节）。
  if (startArtifactGc()) {
    logger.info({ intervalSec: config.sandbox.artifactGcSec, retentionDays: config.sandbox.runtimeRetentionDays }, '制品 GC 周期清理已启用')
  } else {
    logger.info({ intervalSec: config.sandbox.artifactGcSec }, '制品 GC 周期清理未启用（0 = 关闭；可用 ADMIN 端点手动触发）')
  }

  // ★ 僵尸构建任务对账：builder 不持久化任务，用户关掉构建弹窗后不会再有轮询 ⇒ 这里每 60s
  //   把久未刷新的 RUNNING 行向 builder 复核一次（unknown-job ⇒ FAILED），管理页不再挂"运行中"。
  if (startBuildJobReconciler()) {
    logger.info({ intervalSec: 60 }, '僵尸构建任务对账器已启动')
  }
} catch (error) {
  logger.fatal({ err: error, port: config.port }, '监听端口失败，进程退出')
  await shutdown('listen-failed', 1)
}

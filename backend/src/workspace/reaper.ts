/**
 * 工作区 reaper（P1-9 · P0 建；P5 · R5 补保留期清理）—— 清理工作区的唯一收口
 *
 * 依据：`docs/子方案/Code模式工作区.md` §八（生命周期：workspace reaper 按"会话是否还在/保留期"清理）、
 *      §四 4（GC：孤儿 blob 与超保留期对象由 reaper 清理）、
 *      §十三 已决 4（保留期与产物共用 `ARTIFACT_RETENTION_DAYS`，默认 7 天）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 两条清理，判据不同、落点一致
 * ─────────────────────────────────────────────────────────────────────
 *   · **孤儿**（{@link reapOrphanWorkspaceDirs}）：`conversations` 行没了（删会话会级联删工作区
 *     索引行），但宿主目录 / `.blobs` 还在 —— 删它**零风险**（没有任何活着的会话指向它）；
 *   · **超保留期**（{@link reapExpiredWorkspaceDirs}）：会话**仍在**，但工作区**很久没动**
 *     （`workspaces.updated_at < now - 保留期`）—— 与产物保留期共用同一个值、同一套"到期即真删"
 *     口径（已决 4：产物到期 `reapExpiredArtifacts` 删对象 + 删行 ⇒ 工作区同口径）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 清 = 本地目录 + 本地历史字节 + S3 冷备 + DB 行（四层一起收）
 * ─────────────────────────────────────────────────────────────────────
 * §八 明写"本地目录 + DB 行 + S3 冷备一起收"。⚠️ **S3 对象删成功才删行**（与 `reapExpiredArtifacts`
 * 同款纪律）：冷备删失败则**保留行**、下一轮再试 —— 否则会留下"行没了、对象还在"的暗账。
 *
 * ⚠️ 单机形态下目录名 = workspaceId（旧数据 = conversationId，均为 UUID）。非 UUID 名的目录**不是我们的**，一律跳过
 * （与沙箱"只删带 role 标签的"是同一条纪律：判据要能回答"这东西是不是我的"）。
 *
 * ⚠️ **有活体容器时不删**（{@link hasActiveSandbox}）：容器把工作区 bind mount 成 `/work`，
 * 删目录 = 把运行中的 agent 脚下的地抽掉。RUNNING 与宽限期内的 CREATING 都算"活体"。
 */

import { config } from '../config.js'
import { getLogger } from '../infra/logger.js'
import { getPrisma } from '../infra/prisma.js'
import { clearWorkspaceOwnerFor, readWorkspaceOwner } from '../sandbox/owner.js'
import { gcWorkspaceOnHost, resolveHostTarget } from '../sandbox/hostClient.js'
import { dropPendingWorkspaceBackups } from './cold.js'
import { workspaceRetentionCutoff } from './reapModel.js'
import { stopWorkspaceWatcher } from './watcher.js'

/** 保留期清理的周期（毫秒，**代码常量**）：以"天"计的保留期无需高频；启动时另跑一次兜底 */
export const WORKSPACE_REAP_INTERVAL_MS = 60 * 60 * 1000

/** 单轮最多处理的过期工作区数（防一次扫描把时间/内存打满；剩余留给下一轮） */
export const WORKSPACE_REAP_MAX_PER_TICK = 200

export interface WorkspaceReapReport {
  /** 扫描到的工作区目录数 */
  scanned: number
  /** 删掉的孤儿工作区目录数 */
  removed: number
  /** 顺带删掉的孤儿本地历史字节目录数（会话已删 / 工作区目录早已不在） */
  removedBlobDirs: number
}

/** 一次保留期清理的计数（观测 / 验收用） */
export interface WorkspaceRetentionReport {
  /** 保留期截止时刻（ISO）：`updated_at < cutoff` 即过期 */
  cutoff: string
  /** 本轮扫到的过期工作区数 */
  scanned: number
  /** 真的清掉的工作区数 */
  removed: number
  /** 因"还有活体容器"而跳过的工作区数（下一轮再判） */
  skippedActive: number
  /** 因"工作区钉在别的实例名下"而跳过的工作区数（P1-14 §十六 D：不跨机清理） */
  skippedForeign: number
  /** 因"有产物 / 有用户手写保护"而跳过的工作区数（2026-10-28） */
  skippedProtected: number
  /** 清理失败、留待下一轮的工作区数 */
  failed: number
}

/** 一次"软删项目工作区回收"的计数（P1-26c，观测 / 验收用） */
export interface ProjectRetentionReport {
  /** 回收截止时刻（ISO）：`projects.deleted_at < cutoff` 即到期 */
  cutoff: string
  /** 本轮扫到的到期项目数 */
  scanned: number
  /** 真的收掉项目工作区的项目数 */
  removed: number
  /** 因"还有活体容器"而跳过的项目数（下一轮再判） */
  skippedActive: number
  /** 回收失败、留待下一轮的项目数 */
  failed: number
}

// 保留期判据（截止时刻 / 是否过期）在 `reapModel.ts`（纯函数，零 config 依赖）——
// 这里 import 只为就近使用，不在此重定义（自证脚本 `workspace-regression` 直接测 reapModel）。

/**
 * **彻底清掉**一个会话的工作区：本地目录 + 本地历史字节 + S3 冷备 + DB 行。幂等。
 *
 * 顺序是正确性的一部分（★ 2026-10-28 调整）：
 *   ① 停 watcher + 丢弃去抖窗口里的冷备上行（否则目录会被对账重建、对象会被补传回来）；
 *   ② **先删本地**（目录 + 历史字节）：本地删失败 ⇒ 原样返回 `false`、什么都不再动，
 *      冷备**完好无损**（以前是"先删 S3"，本地删失败时冷备已经没了 ⇒ 永久丢数据）；
 *   ③ 再删 S3 冷备：失败同样返回 `false`（本地已空，下一轮重试仍安全，因为 `rm -f` 幂等）；
 *   ④ 删 DB 行（`workspaces` 级联 `files`/`versions`/`events`/`claims`）。
 *
 * @returns `true` = 已清干净；`false` = 本地或 S3 删除失败、本轮放弃（下一轮重试）
 */
async function purgeWorkspace(workspaceId: string): Promise<boolean> {
  // §8.2：字节在 host 本机，控制面**不碰 FS** —— 下发清理计划等回执，回执成功后才删 DB 行。
  return await purgeWorkspaceOnHost(workspaceId)
}

/**
 * **删除一个私有工作区**（行 + 目录 + 历史字节 + 冷备）—— 供 `removeConversation` 在
 * "私有时删会话即删工作区"分支调用（P1-26c）。幂等：
 *   · 工作区行不存在 ⇒ 返回 `false`（没什么可删；不是错误）；
 *   · host / S3 删失败 ⇒ 返回 `false`，**保留行**（reaper 下一轮兜底）。
 *
 * ⚠️ 只用于 `project_id IS NULL` 的私有工作区；连续工作空间不随会话删除而回收。
 */
export async function purgeWorkspaceById(workspaceId: string): Promise<boolean> {
  const row = await getPrisma().workspace.findUnique({ where: { id: workspaceId }, select: { id: true } })
  if (row === null) return false
  return await purgeWorkspaceOnHost(workspaceId)
}

/**
 * 只在 host 侧删字节（目录 + `.blobs` + S3），**不动 DB 行、不撤销钉机**。回执成功返回
 * `{ ok: true, hostId }`；否则 `{ ok: false }`（调用方保留行 / 下一轮重试）。
 *
 * 拆出来是为了让"项目工作区回收"能在删 DB 行之前**先释放会话引用**（见
 * {@link reapExpiredProjects}）：`conversations.workspace_id` 是 `Restrict`，不清引用就删不掉行。
 */
async function gcWorkspaceBytesOnHost(workspaceId: string): Promise<{ ok: true; hostId: string } | { ok: false }> {
  stopWorkspaceWatcher(workspaceId)
  dropPendingWorkspaceBackups(workspaceId)
  const owner = await readWorkspaceOwner(workspaceId).catch(() => undefined)
  if (owner === undefined) {
    getLogger().warn({ workspaceId }, '清理工作区：host 模式下没有钉机记录 ⇒ 无法定位 host（保留行，下一轮重试）')
    return { ok: false }
  }
  const host = await resolveHostTarget(owner).catch(() => undefined)
  if (host === undefined) {
    getLogger().warn({ workspaceId, hostId: owner }, '清理工作区：host 不在线 ⇒ 保留行，下一轮重试')
    return { ok: false }
  }
  let receipt: Awaited<ReturnType<typeof gcWorkspaceOnHost>>['items'][number] | undefined
  try {
    const result = await gcWorkspaceOnHost({
      host,
      workspaces: [{ workspaceId, deleteLocal: true, deleteBlobs: true, deleteCold: true }],
    })
    receipt = result.items.find((item) => item.workspaceId === workspaceId)
  } catch (error) {
    getLogger().warn({ err: error, workspaceId, hostId: owner }, '清理工作区：host GC 调用失败（保留行，下一轮重试）')
    return { ok: false }
  }
  if (receipt === undefined || receipt.failed) {
    getLogger().warn({ workspaceId, hostId: owner, receipt }, '清理工作区：host 回执失败（保留行，下一轮重试）')
    return { ok: false }
  }
  return { ok: true, hostId: owner }
}

/** host 模式下的整份清理：控制面下发计划 → host 删本地 + `.blobs` + S3 → 回执 → 删 DB 行 */
async function purgeWorkspaceOnHost(workspaceId: string): Promise<boolean> {
  const cleared = await gcWorkspaceBytesOnHost(workspaceId)
  if (!cleared.ok) return false
  await getPrisma().workspace.deleteMany({ where: { id: workspaceId } })
  await clearWorkspaceOwnerFor(workspaceId, cleared.hostId).catch((error: unknown) => {
    getLogger().warn({ err: error, workspaceId }, '清理工作区后撤销钉机记录失败（TTL 会兜底）')
  })
  return true
}

/**
 * 删掉"会话已不存在"的工作区目录（顺带收它的本地历史字节与 S3 冷备）。幂等、失败只 warn。
 *
 * ⚠️ **不删活会话的目录** —— 保留期清理见 {@link reapExpiredWorkspaceDirs}。
 * ⚠️ 顺带扫 `{root}/.blobs` 下的**孤儿**历史字节目录（会话已删、或工作区目录早已被清，
 *    只靠上面的目录扫描漏掉的那些），补上 §四 4 说的"孤儿 blob GC"。
 */
export async function reapOrphanWorkspaceDirs(): Promise<WorkspaceReapReport> {
  // ★ 字节不在控制面盘上 —— 本地扫描只能看到空目录（删了会误伤 DB 行）。
  //   孤儿字节由 host 的周期对账 / 显式 GC 计划处理（§8.2「清理决策在控制面，执行在 host」）。
  // ★ P1-26c：即便将来在此做孤儿对账，**绝不能按"没有会话"判死 `project_id IS NOT NULL`
  //   的工作区** —— 项目工作区由项目行判死（`reapExpiredProjects`），不是"还有没有会话"。
  return { scanned: 0, removed: 0, removedBlobDirs: 0 }
}

/**
 * **保留期清理**（P1-9 · P5 · R5）：会话仍在、但工作区**超保留期**（`workspaces.updated_at`
 * 早于 `now - config.workspace.retentionDays`）⇒ 整份收掉（本地 + 历史字节 + S3 冷备 + DB 行）。
 *
 * ⚠️ **判据是 `workspaces.updated_at`**（= 最近一次"内容事件"的时间，任何写/删/移都会
 *    `headVersion + 1` 顺带 bump 它）——**不是**会话活跃时间，也**不是**读时间：只读不写不会让它
 *    变新（读取路径刻意无副作用，见 `service#ensureWorkspace`）。
 *
 * ⚠️ **有活体容器时不删**（{@link hasActiveSandbox}）：容器正把工作区挂成 `/work`，删目录会
 *    抽掉运行中 agent 的脚下地；跳过、下一轮再判（容器空闲 2h 后由沙箱对账器回收）。
 *
 * @param options.now 注入"现在"（自证 / 测试用；缺省 = 真实时间）
 */
export async function reapExpiredWorkspaceDirs(
  options: { now?: Date } = {},
): Promise<WorkspaceRetentionReport> {
  const now = options.now ?? new Date()
  const cutoff = workspaceRetentionCutoff(now, config.workspace.retentionDays)
  const report: WorkspaceRetentionReport = {
    cutoff: cutoff.toISOString(),
    scanned: 0,
    removed: 0,
    skippedActive: 0,
    skippedForeign: 0,
    skippedProtected: 0,
    failed: 0,
  }
  const logger = getLogger()

  const expired = await getPrisma().workspace.findMany({
    // ★ P1-26c：会话私有工作区才归"会话保留期"管（`project_id IS NULL`）。
    //   `project_id IS NOT NULL` 的连续工作空间是长期空间：不按"最后写入"到期，
    //   只由 {@link reapExpiredProjects} 在**项目软删后**按独立保留期回收。
    where: { updatedAt: { lt: cutoff }, projectId: null },
    select: { id: true },
    orderBy: { updatedAt: 'asc' },
    take: WORKSPACE_REAP_MAX_PER_TICK,
  })
  report.scanned = expired.length

  for (const row of expired) {
    const workspaceId = row.id
    try {
      const conversationIds = await conversationIdsForWorkspace(workspaceId)
      // v2 的 owner 是 hostId ⇒ 不再按"本实例"过滤；`purgeWorkspaceOnHost` 会按 owner 定位 host。
      if (await hasActiveSandbox(conversationIds)) {
        report.skippedActive += 1
        continue
      }
      // ★ 2026-10-28（用户反馈「NGPOS 星礼包会话生成的 docx 没了」）：
      //   到期**不等于**可以删。两条保护，任一命中就跳过这一轮：
      //   ① 该会话还有**未过期的产物**（`artifacts` 行）—— 产物是交付物，清掉工作区会让它读不到内容；
      //   ② 该会话有**用户手写过**的文件、且最近一次在保护期内 —— 手打的东西不该和中间产物同命。
      const guard = await retentionGuard(workspaceId, conversationIds, now)
      if (guard !== undefined) {
        report.skippedProtected += 1
        logger.info({ workspaceId, reason: guard }, '工作区 reaper：到保留期但有保护，跳过（下轮再判）')
        continue
      }
      if (await purgeWorkspace(workspaceId)) {
        report.removed += 1
        logger.info(
          { workspaceId, cutoff: report.cutoff, retentionDays: config.workspace.retentionDays },
          '工作区 reaper：删掉超保留期工作区（会话仍在）',
        )
      } else {
        report.failed += 1
      }
    } catch (error) {
      report.failed += 1
      logger.warn({ err: error, workspaceId }, '工作区 reaper：删超期工作区失败（下一轮再试）')
    }
  }

  if (report.scanned > 0) {
    logger.info({ ...report }, '工作区保留期清理完成')
  }
  return report
}

/**
 * **软删项目工作区回收**（P1-26c）：`projects.deleted_at < now - PROJECT_WORKSPACE_RETENTION_DAYS`
 * 且仍有工作区的项目 ⇒ 收掉它的工作区（目录 + `.blobs` + S3 冷备 + DB 行）。
 *
 * 与 {@link reapExpiredWorkspaceDirs} 的区别：
 *   · 计时起点是 `projects.deleted_at`（软删那一刻），**不是** `workspaces.updated_at`；
 *   · 只处理 `project_id IS NOT NULL` 的工作区（会话私有工作区不受项目保留期影响）。
 *
 * ⚠️ **先释放会话引用再删行**：`conversations.workspace_id` 是 `Restrict`，项目工作区可能仍被
 *    若干历史运行会话引用。删字节成功后，在**同一个事务**里把这些会话的 `workspace_id` 置空
 *    （它们此后按自身 id 解析成空私有工作区，不再指向已回收的项目目录），再删 `workspaces` 行。
 *    会话行与消息**保留**（只是不再共享那份目录）。
 * ⚠️ 有活体容器时跳过（下一轮再判）。回收失败（host/S3）保留行、下一轮重试（幂等）。
 *
 * @param options.now 注入"现在"（自证 / 测试用；缺省 = 真实时间）
 */
export async function reapExpiredProjects(options: { now?: Date } = {}): Promise<ProjectRetentionReport> {
  const now = options.now ?? new Date()
  const cutoff = workspaceRetentionCutoff(now, config.project.workspaceRetentionDays)
  const report: ProjectRetentionReport = {
    cutoff: cutoff.toISOString(),
    scanned: 0,
    removed: 0,
    skippedActive: 0,
    failed: 0,
  }
  const logger = getLogger()
  const expired = await getPrisma().project.findMany({
    where: { deletedAt: { lt: cutoff }, workspace: { isNot: null } },
    select: { id: true, workspace: { select: { id: true } } },
    orderBy: { deletedAt: 'asc' },
    take: WORKSPACE_REAP_MAX_PER_TICK,
  })
  report.scanned = expired.length

  for (const project of expired) {
    const workspaceId = project.workspace?.id
    if (workspaceId === undefined) continue
    try {
      const conversationIds = await conversationIdsForWorkspace(workspaceId)
      if (await hasActiveSandbox(conversationIds)) {
        report.skippedActive += 1
        continue
      }
      // 先把字节删掉（host 回执成功才继续）；失败则保留行，下一轮重试
      const cleared = await gcWorkspaceBytesOnHost(workspaceId)
      if (!cleared.ok) {
        report.failed += 1
        continue
      }
      // 释放会话引用 + 删工作区行（同一事务；行删后 files/versions/events/claims 级联）
      await getPrisma().$transaction([
        getPrisma().conversation.updateMany({ where: { workspaceId }, data: { workspaceId: null } }),
        getPrisma().workspace.deleteMany({ where: { id: workspaceId } }),
      ])
      await clearWorkspaceOwnerFor(workspaceId, cleared.hostId).catch((error: unknown) => {
        logger.warn({ err: error, workspaceId }, '项目工作区回收后撤销钉机记录失败（TTL 会兜底）')
      })
      report.removed += 1
      logger.info(
        { projectId: project.id, workspaceId, cutoff: report.cutoff, retentionDays: config.project.workspaceRetentionDays },
        '项目 reaper：删掉超保留期的软删项目工作区',
      )
    } catch (error) {
      report.failed += 1
      logger.warn({ err: error, projectId: project.id, workspaceId }, '项目 reaper：回收项目工作区失败（下一轮再试）')
    }
  }

  if (report.scanned > 0) logger.info({ ...report }, '项目工作区保留期清理完成')
  return report
}

// ───────────────────────────── 周期任务的生命周期 ─────────────────────────────

let timer: NodeJS.Timeout | undefined
let ticking: Promise<void> | undefined

/**
 * 启动工作区保留期清理器（**在 `listen` 成功之后**调，与沙箱对账器同款纪律：进程级后台组件
 * 不放进 `buildApp()`，否则所有 `app.inject` 式的契约验收都会顺带连 PG）。
 *
 * ⚠️ 两处工程细节（与沙箱对账器一致）：
 *   · `unref()` —— 定时器不该成为"进程退不掉"的原因；
 *   · **重入保护** —— 一轮清理可能比间隔还慢，不保护就会同时跑两轮、互相把对方正在处理的行
 *     当成还在（同族：沙箱对账器的防重入）。
 *
 * @returns 真的启动了吗（重复调用返回 `false`）
 */
export function startWorkspaceReaper(): boolean {
  if (timer !== undefined) return false
  timer = setInterval(runReapTick, WORKSPACE_REAP_INTERVAL_MS)
  timer.unref?.()
  getLogger().info(
    { intervalMs: WORKSPACE_REAP_INTERVAL_MS, retentionDays: config.workspace.retentionDays },
    '工作区保留期清理器已启动',
  )
  return true
}

/** 停周期清理器，并**等在飞的那一轮收尾**（它可能正在删目录 —— 中途放手会留下半个回收态） */
export async function stopWorkspaceReaper(): Promise<void> {
  if (timer !== undefined) {
    clearInterval(timer)
    timer = undefined
  }
  const pending = ticking
  if (pending !== undefined) {
    try {
      await pending
    } catch (error) {
      getLogger().debug({ err: error }, '等待在飞的工作区清理轮次时出错（进程正在退出，已忽略）')
    }
  }
}

function runReapTick(): void {
  if (ticking !== undefined) {
    getLogger().debug('上一轮工作区保留期清理还没跑完，跳过本轮')
    return
  }
  ticking = (async () => {
    try {
      await reapExpiredWorkspaceDirs()
      // P1-26c：会话私有工作区之外，再收"软删项目过独立保留期"的项目工作区。
      await reapExpiredProjects()
    } catch (error) {
      // 一轮炸了不该让清理器停摆（下一轮继续）；但必须留 error 级痕迹
      getLogger().error({ err: error }, '工作区保留期清理出错（下一轮继续）')
    } finally {
      ticking = undefined
    }
  })()
}

// ───────────────────────────── 内部 ─────────────────────────────

/** 会话行是否还在（`true` = 活会话，孤儿判据的反面） */

/**
 * 到期清理前的**保护判据**（2026-10-28）—— 返回 `undefined` = 可以删；否则是"为什么不删"。
 *
 * 两条保护针对的是同一件事：**工作区里可能装着用户当交付物的东西**。
 *   · `ARTIFACT_PRESENT`：该会话还有未过期的产物行（产物字节从宿主工作区 FS 读，
 *     工作区没了 ⇒ 产物就成了一条指向空处的记录）；
 *   · `USER_EDIT_PROTECTED`：有用户显式保存过的文件，且最近一次写入在
 *     `WORKSPACE_RETENTION_PROTECT_USER_EDIT_DAYS` 以内（`0` = 关闭这条保护）。
 *
 * ⚠️ 跳过不是"永不回收"：产物到期后 `reapExpiredArtifacts` 会删行，保护自然解除；
 *   用户手写保护期也是滑动窗口。两者都不会让清理器停摆。
 */
async function retentionGuard(
  workspaceId: string,
  conversationIds: readonly string[],
  now: Date,
): Promise<'ARTIFACT_PRESENT' | 'USER_EDIT_PROTECTED' | undefined> {
  if (conversationIds.length > 0) {
    const artifact = await getPrisma().artifact.findFirst({
      where: { conversationId: { in: [...conversationIds] } },
      select: { id: true },
    })
    if (artifact !== null) return 'ARTIFACT_PRESENT'
  }

  const protectDays = config.workspace.retentionProtectUserEditDays
  if (protectDays <= 0) return undefined
  const userCutoff = new Date(now.getTime() - protectDays * 24 * 60 * 60 * 1000)
  const userEdit = await getPrisma().workspaceFile.findFirst({
    where: {
      workspaceId,
      // `updated_by` 是**最近一次**写入者；用户保存过、且没被后来者覆盖的才算
      updatedBy: 'USER',
      deletedAt: null,
      updatedAt: { gte: userCutoff },
    },
    select: { path: true },
  })
  return userEdit === null ? undefined : 'USER_EDIT_PROTECTED'
}

/**
 * 该会话是否有**活体沙箱**（`RUNNING` ∪ 宽限期内的 `CREATING`）—— 有则工作区正被容器 bind mount，
 * 不能删。这与沙箱对账器的"本轮活着的会话"同款判据（`sandbox/reaper.ts#collectLiveConversations`）。
 */
async function hasActiveSandbox(conversationIds: readonly string[]): Promise<boolean> {
  if (conversationIds.length === 0) return false
  const cutoff = new Date(Date.now() - config.sandbox.createGraceSec * 1000)
  const row = await getPrisma().sandbox.findFirst({
    where: {
      conversationId: { in: [...conversationIds] },
      OR: [{ status: 'RUNNING' }, { status: 'CREATING', createdAt: { gte: cutoff } }],
    },
    select: { id: true },
  })
  return row !== null
}

/**
 * 工作区 → 引用它的会话（P1-26b）。旧数据的 `conversations.workspace_id` 为空，工作区名 = 会话 id
 * ⇒ 两个来源都查，供"活体容器 / 产物保护"这类**会话级**判据使用。
 */
async function conversationIdsForWorkspace(workspaceId: string): Promise<string[]> {
  const rows = await getPrisma().conversation.findMany({
    where: { OR: [{ workspaceId }, { id: workspaceId }] },
    select: { id: true },
  })
  return rows.map((row) => row.id)
}

/**
 * 会话服务（P0-1-25）
 *
 * 依据：`docs/02-后端设计.md` §4.5（`/api/conversations` 与 `/api/agents/:id/conversations`）
 *      + §三（`conversations` / `messages` 表与索引）+ §5.1/§5.2（活跃流锁与断线重连）
 *      + `01` §3.3 功能表第 9 条（新建/列表/删除/重命名，按最近活跃排序）
 *      + `03` §4.1（会话侧栏与输入区状态机）/ §七（**会话删除是级联删除**）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 本文件的六条口径
 * ─────────────────────────────────────────────────────────────────────
 *
 * **① 会话是私有资源：只有创建者本人能看/改/删。判据就是"这一行是不是你的"。**
 *    三族资源的口径**刻意各不相同**（判据 = `02` §三 有没有 owner 列，见 `shared/src/agent.ts`
 *    文件头 ① 那张表）：模型池 = ADMIN、知识库 = 登录即可、智能体 = 创建者 + ADMIN 行级，
 *    而**会话 = 仅本人**。`01`/`02`/`03` 都没有一处说管理员要能看别人的聊天记录 ——
 *    给 ADMIN 开一个口子就是**自己发明权限**，而且方向是"读别人的私密对话"。
 *
 *    实现上刻意**不看角色**：本文件所有查询一律带 `userId: viewer.id`，{@link ConversationViewer}
 *    更是**只有 `id` 一个字段**（连 `role` 都不给）—— 于是"顺手写一个 role 分支"这件事
 *    在类型层面就写不出来。对别人的会话一律 **404**（不是 403）：会话 id 不出现在任何对他人
 *    可见的列表里，藏得住；而 403 等于**确认这个 id 有效**。
 *
 * **② `last_message_at` 的维护点是"消息落库时"，不是"发起请求时"。**
 *    `06` P0-1-25 的坑预判原文说的就是这个。差别在用户看得到的地方：在"发起请求"时更新，
 *    那么一个**点了停止**（或上游报错、或断线）的会话仍然会被算成"刚刚活跃"、被顶到侧栏最前，
 *    而它其实一条新消息都没有。故唯一写入口是 {@link touchConversation}（P0-1-27 在**落库那个
 *    事务里**调它），本文件不提供任何"手工改活跃时间"的端点。
 *
 * **③ 排序 `last_message_at desc` 且**新会话（`null`）必须排最前**。**
 *    该列可空（见 `schema.prisma`），PG 的 `DESC` 默认就是 `NULLS FIRST`，但**显式写出来**
 *    （`{ sort: 'desc', nulls: 'first' }`）：靠默认值等于把顺序语义寄存在数据库的实现细节上，
 *    而这一条错了的症状是"新建了会话却在侧栏看不见它"（用户的第一反应是"新建没成功"）。
 *    `null` 之间再按 `createdAt desc`、`id desc` 兜底 —— 确定性是分页的刚需（P0-1-20 的教训）。
 *
 * **④ 删会话是"级联删除"，响应要带真的删了多少条消息。**
 *    `02` §三 的 `messages → conversations` 是 `ON DELETE CASCADE` ⇒ 一条 `delete` 就够；
 *    但 `03` §七 要求会话删除走「Modal + 红色危险按钮 + **明示影响范围**」步，
 *    所以必须把消息数**在同一个事务里数出来**再删（跨语句数会出现"数了 5 条、实际删了 6 条"，
 *    与 P0-1-19 的 `deletedChunks` 同款；用事务是为了消掉这个 TOCTOU）。
 *    ⚠️ **产物行不跟着删**（`TaskAgent记忆与产物` 块 3 起）：`artifacts.conversation_id` 是
 *    可空 + `ON DELETE SET NULL`，删会话只把它置空、产物归入"会话产物"。这不是漏了 ——
 *    `02` §三 的"消息与产物都不删"现在在删除路径上字面成立。
 *
 * **⑤ 「只读」= 不能再产生消息；改名与删除**刻意不按 status 拦**。**
 *    {@link isConversationReadOnly} 的消费方是 P0-1-26 的 `POST /:id/chat` 闸门（见
 *    {@link assertConversationSendable}）与 P0-1-34 的输入区禁用。**改名与删除不查 `status`**：
 *    用户需要能清理自己的历史，而"改个标题"跟"产生消息"是两回事 —— 顺手加一条
 *    `status === 'ACTIVE'` 才放行，就把"删除一个已结束会话"变成做不到的事
 *    （P0-1-11 的教训：自己发明约束会把合法操作挡在门外）。
 *
 * **⑥ 会话删除**不再收集/删除产物对象（`TaskAgent记忆与产物` 块 3）。**
 *   产物行随删除被置空 `conversation_id`、保留为"会话产物"，S3 对象**必须跟着保留**
 *   （行是下载的唯一入口，对象删了行就成了 404 —— 那正是"误删会话产物"）。
 *   所以 `removeConversation` **不再碰 S3**（也不再需要 `collectConversationObjectKeys`）。
 *   ⚠️ 真正删产物对象只有两条路，都**不是**删会话：① **撤回最新一轮**（{@link recallLastRound}）
 *   —— 撤回 = 撤销那一轮，产物行与 S3 对象一起删；② 用户在「会话产物」页**主动删除**
 *   （`DELETE /api/artifacts/:id`，见 `artifact.service.ts#deleteArtifact`）。
 *   ⇒ 本文件里 `removeConversationObjects` 仍保留，但它**只被撤回路径使用**。
 *
 * **⑦ 消息历史（P0-1-28）的游标是"行 id"，不是时间戳；且排序必须与上下文窗口同源。**
 *    `messages.created_at` 是毫秒精度，而**同一轮问答的两条消息在同一个事务里写入**
 *    （`chatBot.ts#persistRoundQuietly`：用户消息 + 助手消息 + `touchConversation` 一个事务）
 *    —— PG 的 `now()` 取的是**事务开始时刻** ⇒ 这两条的 `created_at` **必然相同**。
 *    用时间戳当游标就会漏掉同毫秒的另一条（"翻页漏一条"只在长会话里偶发，最难查）。
 *    故游标是**一个具体行的 id**，服务端拿它的 `(created_at, id)` 做**字典序**比较
 *    （`(a,b) < (c,d)` ⟺ `a < c` 或 `a = c 且 b < d`），这正是
 *    {@link MESSAGE_CHRONO_ORDER} 那个总序下的"更早"。
 *    ⚠️ 两个消费方（本文件的 {@link listMessages} 与 P0-1-27 的"最近 N 轮"）**共用同一个排序常量**
 *    ⇒ "模型看到的最近几轮"与"用户在界面上看到的最近几条"不可能对不上。
 *
 * ⚠️ 各批**刻意不做**的（属后续批次，不要顺手补）：
 *   · `/api/conversations/:id/artifacts` → **P0-3**（`artifacts` 表）。
 * ⚠️ P0-1-26 起**已落地**（不再是"刻意不做"）：`POST /:id/chat`（SSE，闸门见
 *   {@link assertConversationSendable}）与 `POST /:id/stop`（停止信号）。
 * ⚠️ P0-1-28 起**已落地**：`GET /:id/messages`（{@link listMessages}，游标分页）。
 * ⚠️ P0-2-10 起**已落地**：`POST /:id/confirm`（确认应答；它的**判据不在本文件** —— 见下一段）——
 *   于是 `02` §4.5 那张表的九条路由**全部有出口**，本文头部这句"仍缺一条"的旧注记已删除。
 *
 * ⚠️ `/confirm` 的判据**刻意不落在本服务层**：它读的 `pendingConfirmId` 是 `/active` 快照的
 *   一个字段（{@link getConversationActive}，四个字段之一），而匹配与写入在
 *   `orchestrator/sse.ts#answerConfirm`（那里同时是"这个会话的流到底在等哪个 id"的唯一真相源）。
 *   若在这里再判一次"该不该应用这条应答"，就出现了第二个实现 —— 而两者只要有一天不一致，
 *   症状是"确认点了没反应"，且**两处各自看都是对的**。
 */

import { appMsg,
  AppError,
  canViewAsset,
  EMPTY_ACTIVE_SNAPSHOT,
  isConversationReadOnly,
  parseActiveSnapshot,
  type AgentType,
  type ConversationActive,
  type ConversationItem,
  type ConversationListResult,
  type CreateConversationBody,
  type ListConversationsQuery,
  type ListMessagesQuery,
  type MessageItem,
  type MessagePageResult,
  type ReasoningChoice,
  type RecallConversationResult,
  type RemoveConversationResult,
  type RenameConversationBody,
  type UserRole,
} from '@doubulea/shared'

import { config } from '../config.js'
import { getLogger } from '../infra/logger.js'
import { getPrisma, type PrismaClientInstance } from '../infra/prisma.js'
import { chatActiveKey, chatAutoApproveKey, getRedis } from '../infra/redis.js'
import { sandboxCredentialPhaseKey } from '../sandbox/credentialPhase.js'
import { recycleSandbox } from '../sandbox/manager.js'
import { getS3Client } from '../infra/s3.js'
import type { LlmTarget } from '../llm/client.js'
import { resolveChatAttachments, type ChatAttachmentContext } from './file.service.js'
import { resolveChatTarget } from './model.service.js'
import { ensureProjectWorkspace } from './project.service.js'
import { purgeWorkspaceById } from '../workspace/reaper.js'

/**
 * 调用者 —— **只有 `id`，刻意没有 `role`**（见文件头 ①）。
 *
 * 与 `AgentViewer`（`{ id, role }`）的差别不是省事：那个资源要按角色判权，这个资源**不该按角色判**
 * —— 少一个字段，就越权实现无处落脚。
 */
/**
 * 调用者 —— 会话资源本身**只按 `id` 收窄**（见文件头 ①：所有查询一律带 `userId: viewer.id`）。
 *
 * `role` 是 **P1-13 加的、可选**：会话的归属判定**不用**它（那条纪律不变）；它只用于
 * **"这一轮所选模型对该用户是否可见"** 这一条**资产**可见性判据（私有 Provider 的模型对
 * 非所属人 / 非 ADMIN 不可用，防"公开 Agent 引用事后被收窄为私有的模型"时把别人的 Key 用掉）。
 * 不传时按 `MEMBER` 兜底（定时任务等后台路径），需要更准的角色时服务层会现查一次。
 */
export interface ConversationViewer {
  id: string
  role?: UserRole
}

/** 会话行的查询字段（列表 / 建 / 改名共用；`agent` 是**快照** join，见 `shared/src/conversation.ts` 文件头 ②） */
const CONVERSATION_SELECT = {
  id: true,
  agentId: true,
  topic: true,
  status: true,
  runtime: true,
  workspaceId: true,
  lastMessageAt: true,
  createdAt: true,
  updatedAt: true,
  agent: { select: { name: true, type: true } },
  workspace: { select: { projectId: true } },
} as const

/** {@link CONVERSATION_SELECT} 的产物形态（手写出来给 {@link toItem} 收窄用） */
interface ConversationRow {
  id: string
  agentId: string
  topic: string | null
  status: ConversationItem['status']
  runtime: ConversationItem['runtime']
  workspaceId: string | null
  lastMessageAt: Date | null
  createdAt: Date
  updatedAt: Date
  agent: { name: string; type: ConversationItem['agentType'] }
  workspace: { projectId: string | null } | null
}

// ═════════════════════════════════════════════════════════════════════
// 投影
// ═════════════════════════════════════════════════════════════════════

/** 行 → 对外形态（**唯一的出口**，列表/建/改名共用，见 P0-1-21 的"同一份数据不许有第二种形状"） */
function toItem(row: ConversationRow): ConversationItem {
  return {
    id: row.id,
    agentId: row.agentId,
    agentName: row.agent.name,
    agentType: row.agent.type,
    topic: row.topic,
    status: row.status,
    // Code 模式运行时（P1-17a）—— 列表也回带它（界面据此回显；非 Code 会话照样有这一列）
    runtime: row.runtime,
    // 工作区 / 项目（P1-26c）：界面据此提供"接着用这个环境新建会话"等入口
    workspaceId: row.workspaceId,
    projectId: row.workspace?.projectId ?? null,
    // 列可空 ⇒ 对外也是 `null`（**不要**回落成 `createdAt`：那会让"还没消息"与"刚发了消息"
    // 在界面上无法区分，而"最后活跃时间"正是侧栏唯一要显示的东西）
    lastMessageAt: row.lastMessageAt === null ? null : row.lastMessageAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

// ═════════════════════════════════════════════════════════════════════
// 列表（某 Agent 的会话）
// ═════════════════════════════════════════════════════════════════════

/**
 * 某 Agent 下**我**的会话列表（`GET /api/agents/:id/conversations`，`02` §4.5）。
 *
 * 两处容易做错的地方：
 *
 * ① **不过滤 `agents.deleted_at`**。软删 Agent 时它的会话是「只读**保留**」（`02` §4.4）
 *    —— 历史要看得见。若这里顺手加一个 `agent: { deletedAt: null }` 的关联过滤，
 *    用户会看到"智能体被删后我的历史一起消失了"，而数据库里它们明明还在
 *    （P0-1-24 门槛④ 的"会话仍在（只读）"就是靠这个端点做端点级取证的，见
 *    `verify-agent-package.mjs` 的 R4）。
 *    ⚠️ 但**"Agent 不存在"仍然要 404**（`{items: []}` 会让前端分不清"这个智能体没了"
 *    与"我还没聊过" —— 与文档列表的回 404 而不是空列表同款，P0-1-21）。
 *
 * ② **带上 `userId` 过滤**：见文件头 ①，这是本资源的权限全部落点。
 *
 * @throws {AppError} `NOT_FOUND`(404) 智能体不存在（软删的算存在）
 */
export async function listConversationsForAgent(
  agentId: string,
  query: ListConversationsQuery,
  viewer: ConversationViewer,
): Promise<ConversationListResult> {
  const db = getPrisma()

  // 不带 `deletedAt` 过滤（见 ①）；用 findUnique 而不是 findFirst 是刻意的：
  // 这里**没有**第二个过滤条件，写 findFirst 会让人以为"还有个条件被省略了"。
  const agent = await db.agent.findUnique({ where: { id: agentId }, select: { id: true } })
  if (agent === null) throw AppError.notFound(appMsg('app.m000'))

  const where = { agentId, userId: viewer.id } as const
  // 两次查询放进一个事务：`total` 与当页数据必须来自同一快照（与 `listAgents` 同款）
  const [rows, total] = await db.$transaction([
    db.conversation.findMany({
      where,
      select: CONVERSATION_SELECT,
      // 见文件头 ③：`nulls: 'first'` 必须显式写
      orderBy: [{ lastMessageAt: { sort: 'desc', nulls: 'first' } }, { createdAt: 'desc' }, { id: 'desc' }],
      skip: query.offset,
      take: query.limit,
    }),
    db.conversation.count({ where }),
  ])

  return {
    items: rows.map((row) => toItem(row as ConversationRow)),
    total,
    offset: query.offset,
    limit: query.limit,
  }
}

/**
 * **我**的全部会话列表（`GET /api/conversations`，跨智能体）。
 *
 * 「聊天为主页」的取数出口（产品改造 2026-10）：主页不再"先选智能体再进对话"，左栏直接列出
 * 本人所有会话。与 {@link listConversationsForAgent} 的口径**逐条相同**（不过滤
 * `agents.deleted_at`、带 `userId` 过滤、`nulls: 'first'` 排序、{@link toItem} 同一投影），
 * 唯一差别是**不按 `agentId` 收窄** —— 于是这里没有"智能体不存在"的 404：空列表就是
 * "你还没聊过"（与按智能体那条要 404 的判据不同，因为那条的入参是一个具体智能体 id）。
 */
export async function listMyConversations(
  query: ListConversationsQuery,
  viewer: ConversationViewer,
): Promise<ConversationListResult> {
  const db = getPrisma()

  const where = { userId: viewer.id } as const
  const [rows, total] = await db.$transaction([
    db.conversation.findMany({
      where,
      select: CONVERSATION_SELECT,
      orderBy: [{ lastMessageAt: { sort: 'desc', nulls: 'first' } }, { createdAt: 'desc' }, { id: 'desc' }],
      skip: query.offset,
      take: query.limit,
    }),
    db.conversation.count({ where }),
  ])

  return {
    items: rows.map((row) => toItem(row as ConversationRow)),
    total,
    offset: query.offset,
    limit: query.limit,
  }
}

// ═════════════════════════════════════════════════════════════════════
// 建
// ═════════════════════════════════════════════════════════════════════

/**
 * 建会话（`POST /api/conversations`，`02` §4.5：`{agentId}` → 新会话）。
 *
 * `userId` 取**会话里的用户**，不接受请求体传入：它直接决定"谁能看这条会话"（文件头 ①），
 * 让它可被构造等于把访问控制交给调用方（与 `createAgent` 的 `createdBy` 同款）。
 *
 * 校验**只有一条**：Agent 存在**且未软删**（软删的不能再开新会话 —— 那是给一个已作废的智能体
 * 开一个新的对话入口，而它的详情页本身就是 404）。
 * ⚠️ 刻意**不校验** Agent 绑定模型是否可用 / Provider 有没有配 Key：那些是"发消息"的前置
 * （P0-1-26/27 的 424 / 409），而"进对话页看历史、把标题改一下"是随时都该能做的事 ——
 * 顺手加校验会让"模型停用后连自己的历史都进不去"。
 *
 * `topic` / `lastMessageAt` 都留 `null`（契约定案：`02` §4.5 的 body 只有 `agentId`，
 * 且 `03` §4.1 的标题只可能来自"重命名"或后续批次 —— 本批**没有自动命名**）。
 *
 * @throws {AppError} `NOT_FOUND`(404) 智能体不存在或已软删
 */
export async function createConversation(
  input: CreateConversationBody,
  viewer: ConversationViewer,
): Promise<ConversationItem> {
  const db = getPrisma()
  const agent = await db.agent.findFirst({
    where: { id: input.agentId, deletedAt: null },
    select: { id: true, createdBy: true, visibility: true, type: true },
  })
  if (agent === null) throw AppError.notFound(appMsg('app.m000'))
  // P1-13：私有智能体对他人 **404**（不泄漏存在性）—— 与列表/详情同判据。
  // 路由层一般会带 `role`；不带（后台路径）时现查一次。
  const viewerRole =
    viewer.role ??
    (await db.user.findUnique({ where: { id: viewer.id }, select: { role: true } }))?.role ??
    'MEMBER'
  if (
    !canViewAsset(
      { ownerId: agent.createdBy, visibility: agent.visibility },
      { id: viewer.id, role: viewerRole },
    )
  ) {
    throw AppError.notFound(appMsg('app.m000'))
  }

  // P1-26c：绑定连续工作空间项目（"接着用这个环境"）。仅本人的、未软删的项目可绑；
  // 会话未显式给 runtime 时继承 `project.runtime`（绑定同一工作区必须同镜像）。
  let workspaceId: string | undefined
  let runtime = input.runtime
  if (input.projectId !== undefined) {
    // 工作空间只对任务型智能体有意义（ChatBot 无沙箱、无 `/work`、无已装环境）⇒ 拒绝 ChatBot + projectId。
    if (agent.type !== 'TASK_AGENT') throw AppError.validation(appMsg('app.m372'))
    const project = await db.project.findFirst({
      where: { id: input.projectId, ownerId: viewer.id, deletedAt: null },
      select: { id: true, runtime: true, agentId: true },
    })
    if (project === null) throw AppError.notFound(appMsg('app.m368'))
    // 工作空间绑定了某个智能体 ⇒ 只有该智能体的会话能用；留空（null）= 任意 TaskAgent 共享
    if (project.agentId !== null && project.agentId !== input.agentId) throw AppError.validation(appMsg('app.m373'))
    workspaceId = await ensureProjectWorkspace(project.id)
    if (project.runtime !== null && project.runtime !== '') {
      if (runtime === undefined) {
        runtime = project.runtime
      } else if (runtime !== project.runtime) {
        throw AppError.conflict(appMsg('app.m369', { p0: runtime, p1: project.runtime }))
      }
    }
  }

  const created = await db.conversation.create({
    // P1-17a：可选的运行时不传就走 Prisma 默认（**空串 = 空环境**）—— 显式展开避免把 `undefined` 写进去。
    data: {
      agentId: input.agentId,
      userId: viewer.id,
      ...(runtime === undefined ? {} : { runtime }),
      ...(workspaceId === undefined ? {} : { workspaceId }),
    },
    select: CONVERSATION_SELECT,
  })

  getLogger().info(
    { conversationId: created.id, agentId: input.agentId, userId: viewer.id },
    '已创建会话',
  )
  return toItem(created as ConversationRow)
}

// ═════════════════════════════════════════════════════════════════════
// 我的一条会话（改名 / 删除 / 活跃态共用的一段查询）
// ═════════════════════════════════════════════════════════════════════

/**
 * 取"我的一条会话"，取不到就 404。
 *
 * 刻意把 `userId` 放进 `where` 而不是"先查出来再判权限"：
 * 别人的会话与不存在的 id **返回完全一样的 404**（文件头 ①），从代码结构上就不存在
 * "忘了判权限"或"判了但顺序写错"的空间 —— 这也是本文件**没有** `canEditXxx` 这类判据函数的原因
 * （它只有"是不是你的"这一种答案，落在 `where` 里比落在一个布尔函数里更难写错）。
 */
async function findMyConversation(
  id: string,
  viewer: ConversationViewer,
): Promise<ConversationRow & { messageCount: number }> {
  const row = await getPrisma().conversation.findFirst({
    where: { id, userId: viewer.id },
    select: { ...CONVERSATION_SELECT, _count: { select: { messages: true } } },
  })
  if (row === null) throw AppError.notFound(appMsg('app.m001'))
  const { _count, ...rest } = row
  return { ...(rest as ConversationRow), messageCount: _count.messages }
}

// ═════════════════════════════════════════════════════════════════════
// 改名
// ═════════════════════════════════════════════════════════════════════

/**
 * 重命名（`PATCH /api/conversations/:id`；`02` §4.5、`03` §4.1 的行内编辑）。
 *
 * `topic` **不是三态**：契约只收非空字符串（`shared` 的 `renameConversationBodySchema` 有理由）。
 *
 * ⚠️ **不按 `status` 拦**（文件头 ⑤）：已结束（`FINISHED`）的会话照样能改名。
 *
 * @throws {AppError} `NOT_FOUND`(404) 不存在或不是我的
 */
export async function renameConversation(
  id: string,
  input: RenameConversationBody,
  viewer: ConversationViewer,
): Promise<ConversationItem> {
  const target = await findMyConversation(id, viewer)

  // `update` 而不是 `updateMany`：这里不需要 CAS（改名没有并发语义要求，后写覆盖先写就是期望行为）。
  // 用 `id` 定位是安全的 —— 上一行已经确认过它属于我。
  const updated = await getPrisma().conversation.update({
    where: { id },
    data: { topic: input.topic },
    select: CONVERSATION_SELECT,
  })

  getLogger().info({ conversationId: id, from: target.topic, to: input.topic }, '已重命名会话')
  return toItem(updated as ConversationRow)
}

// ═════════════════════════════════════════════════════════════════════
// 删
// ═════════════════════════════════════════════════════════════════════

/**
 * 删会话（`DELETE /api/conversations/:id`）。
 *
 * 顺序与"为什么要数消息"见文件头 ④。三步：
 *   ① 事务内**数消息 + 删会话行**（`messages` 由外键 `CASCADE` 连带清除）；
 *   ② 清掉这个会话的**活跃流锁**（`chat.active:{id}`，见 {@link chatActiveKey}）—— 只告警；
 *   ③ 清 S3 对象 —— P0-1 阶段恒为空，见文件头 ⑥（拿到空数组时**连桶都不探**）。
 *
 * ②③ 都放在"数据库已经删掉"之后、且**失败只告警**：与删库/删文档同一条铁律 ——
 * "行没了、文件还在"只是泄漏一点存储，"行还在、文件没了"才是查不出来的坏数据。
 *
 * ⚠️ **不按 `status` 拦**（文件头 ⑤）：已结束的会话照样能删（用户要能清理历史）。
 *
 * @throws {AppError} `NOT_FOUND`(404) 不存在或不是我的
 */
export async function removeConversation(
  id: string,
  viewer: ConversationViewer,
): Promise<RemoveConversationResult> {
  const target = await findMyConversation(id, viewer)
  const db = getPrisma()

  // P1-26c：删除语义**显式分支**（设计稿 §5.1 / P1-26c）——
  //   · 会话私有工作区（`project_id IS NULL`）⇒ 删会话行 + 工作区行 + 目录（同今天）；
  //   · 连续工作空间（`project_id IS NOT NULL`）⇒ **只删会话行**，项目目录与索引保留（删项目才收）。
  // `workspaceId` 为空（旧数据 / 尚未建工作区行）时按会话自身 id 解析（与 `workspaceIdOfConversation` 同口径）。
  const workspaceId = target.workspaceId ?? target.id
  const projectId = target.workspace?.projectId ?? null

  // ⓪ **先停容器**（在删会话行之前）：`sandboxes.conversation_id` 是 `onDelete: Cascade` ——
  //    会话行一删，账本里的 sandbox 行就没了，此后空闲回收 / 对账都再也定位不到这只容器
  //    ⇒ 容器会永远留在宿主上占名额，而工作区目录（私有）紧接着就被删、它还 bind 着那个目录。
  //    故必须先 `recycleSandbox`（host `remove` + 释放容量），再删会话行、再收私有工作区。
  //    失败只告警：host 离线时容器暂时留着；私有工作区清理同样会因 host 离线而保留行、等 reaper 重试。
  await recycleSandbox(id, 'conversation-deleted').catch((error: unknown) => {
    getLogger().warn({ err: error, conversationId: id }, '删除会话前停止容器失败（继续删会话；容器可能残留，见日志）')
  })

  // ① 数 + 删在同一个事务里（TOCTOU：并发落库的消息会让"数出来的"少于"实际删掉的"）
  const deletedMessages = await db.$transaction(async (tx) => {
    const counted = await tx.message.count({ where: { conversationId: id } })
    await tx.conversation.delete({ where: { id } })
    return counted
  })

  // ② 活跃流锁：不删它会留到 TTL 过期（无害，但 Redis 里会积一批指向已删会话的键，
  //    而 `/active` 对已删会话是 404 ⇒ 没人能发现它们是垃圾）。
  //    同时清掉自动审批开关键（同一批"指向已删会话的垃圾"；不删它虽会 12h 后自行过期，
  //    但会话都没了、开关留着没有任何意义）
  try {
    await getRedis().del(chatActiveKey(id), chatAutoApproveKey(id), sandboxCredentialPhaseKey(id))
  } catch (error) {
    getLogger().warn({ err: error, conversationId: id }, '活跃流锁/自动审批开关清理失败（会话已删除，键会自行过期）')
  }

  // ③ 私有工作区：连行 + 目录 + 历史字节 + 冷备一起收（失败只告警 —— 行已删，残留由 reaper 兜底）。
  //    连续工作空间**跳过**：项目目录不随会话删除而消失。
  if (projectId === null) {
    await purgeWorkspaceById(workspaceId).catch((error: unknown) => {
      getLogger().warn({ err: error, conversationId: id, workspaceId }, '私有工作区清理失败（会话已删，残留由 reaper 兜底）')
    })
  }

  // ⚠️ ④ 产物**不删**（文件头 ⑥）：`conversation_id` 由外键自动置空、产物归"会话产物"，
  //    S3 对象跟着保留。这里**刻意不碰 S3** —— 删产物对象的口子只有"撤回最新一轮"与
  //    用户在「会话产物」页主动删除（`DELETE /api/artifacts/:id`）。
  getLogger().info(
    { conversationId: id, agentId: target.agentId, deletedMessages, workspaceId, projectId },
    projectId === null ? '已删除会话（私有工作区一并回收）' : '已删除会话（项目工作区保留）',
  )
  return { id, agentId: target.agentId, topic: target.topic, deletedMessages }
}

/**
 * 清掉这些键。**失败只告警、不抛**（与 `kb.service.ts` 的 `removeDocumentObjects` 同款）。
 *
 * ⚠️ **自"删除会话保留产物"（`TaskAgent记忆与产物` 块 3）起只被撤回路径使用**：
 * `recallLastRound` 撤掉一整轮时会连产物行 + S3 对象一起删（撤回 = 撤销那一轮，
 * 与"删除会话"是两种操作）；而 `removeConversation` **不再调用本函数**。
 *
 * ⚠️ **空数组直接返回、连桶都不探**：`infra/s3.ts` 的探活注释说明了桶是"首次上传时按需创建"的，
 * 一个从没上传过任何东西的部署里桶根本不存在；探一次桶会白跑一个请求，而
 * "建库就删库"那条路上的 `NoSuchBucket` 还得单独分支。空输入 ⇒ 什么都不做，是唯一不需要分支的写法。
 */
async function removeConversationObjects(objectKeys: string[]): Promise<number> {
  if (objectKeys.length === 0) return 0
  const bucket = config.s3.bucket
  try {
    const s3 = getS3Client()
    if (!(await s3.bucketExists(bucket))) {
      getLogger().warn({ bucket, count: objectKeys.length }, 'S3 桶不存在，跳过会话产物清理（无对象可删）')
      return 0
    }
    // `Quiet: true` ⇒ 响应里**只回失败的条目**，故"总数 - 失败数"才是真实值
    const results = await s3.removeObjects(bucket, objectKeys)
    const failed = results.filter((item) => item != null && item.Error != null)
    if (failed.length > 0) {
      getLogger().warn(
        { bucket, failed: failed.length, sample: failed.slice(0, 3) },
        'S3 会话产物部分删除失败（数据库记录已删除，残留对象需人工清理）',
      )
    }
    return objectKeys.length - failed.length
  } catch (error) {
    getLogger().warn(
      { err: error, bucket, count: objectKeys.length },
      'S3 会话产物清理失败（数据库记录已删除，残留对象需人工清理）',
    )
    return 0
  }
}

// ═════════════════════════════════════════════════════════════════════
// 撤回最新一轮（产品优化 2026-09-29）
// ═════════════════════════════════════════════════════════════════════

/** 从助手消息的 `content.artifacts` 段里安全地取出产物 id（`content` 是 jsonb、形状由写入版本决定） */
function artifactIdsOfContent(raw: unknown): string[] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return []
  const artifacts = (raw as Record<string, unknown>)['artifacts']
  if (!Array.isArray(artifacts)) return []
  const ids: string[] = []
  for (const entry of artifacts) {
    if (typeof entry !== 'object' || entry === null) continue
    const id = (entry as { artifactId?: unknown }).artifactId
    if (typeof id === 'string' && id !== '') ids.push(id)
  }
  return ids
}

/**
 * 撤回**最新一轮**（`POST /api/conversations/:id/recall`）。
 *
 * 只允许"最新一轮"（而不是任意一轮）：多轮对话里模型看到的上下文依赖前面的消息，
 * 改中间任何一轮都会让后面的回答建立在被改写的历史上 —— 产品口径是"只能对最新的一轮
 * 撤回 / 修改重发"（产品反馈 2026-09-29）。
 *
 * 一轮 = 最后一条 `USER` 消息 + 它之后落库的全部消息（本仓一轮是 USER + ASSISTANT 两条、
 * 在**同一个事务**里写入；"之后"在正常路径上就是那一条 ASSISTANT）。
 *
 * 三处刻意：
 *   · **不按 `status` 拦**（与删除同族，文件头 ⑤）：用户要能撤回自己的历史，
 *     与 Agent 是否被软删无关；
 *   · **TaskAgent 那一轮的产物一并删**（行 + S3 对象）：产物面板与消息历史是同一条时间线，
 *     撤了轮却让产物留在面板上，会造出"这一轮不存在了、文件却还在"的半截状态。
 *     对象删除失败只告警（行已删，残留对象属可人工清理的泄漏，与 `removeConversation` 同款）；
 *   · **撤回后整轮删干净**（没有消息了）⇒ 把 `topic` / `lastMessageAt` 重置回 `null`：
 *     "标题由首条消息推导"（{@link deriveConversationTopic}）的前提是"有首条消息"，
 *     空会话回到"新会话"态。
 *
 * @throws {AppError} `NOT_FOUND`(404) 会话不存在或不是我的
 */
export async function recallLastRound(
  id: string,
  viewer: ConversationViewer,
): Promise<RecallConversationResult> {
  const target = await findMyConversation(id, viewer)
  const db = getPrisma()

  // 事务外要用的 S3 对象键：`$transaction` 的回闭里写入、事务提交后再删对象
  // （`const` 即可：只 `push`、从不整体重新赋值）
  const objectKeys: string[] = []

  const result = await db.$transaction(async (tx) => {
    // ① 最新一轮的起点 = 最后一条 USER 消息（`MESSAGE_CHRONO_ORDER` 是"新 → 旧"）
    const lastUser = await tx.message.findFirst({
      where: { conversationId: id, role: 'USER' },
      orderBy: [...MESSAGE_CHRONO_ORDER],
    })
    if (lastUser === null) {
      // 一个消息都没有的会话：撤回无可撤回（界面上也不该出现这个按钮，这里是兜底）
      return { id, agentId: target.agentId, deletedMessages: 0, deletedArtifacts: 0 }
    }

    // ② 该轮的全部消息 = 那条 USER + 它之后的一切（二元组字典序，与 `listMessages` 同款比较）
    const doomed = await tx.message.findMany({
      where: {
        conversationId: id,
        OR: [
          { id: lastUser.id },
          { createdAt: { gt: lastUser.createdAt } },
          { createdAt: lastUser.createdAt, id: { gt: lastUser.id } },
        ],
      },
      select: { id: true, role: true, content: true },
      orderBy: [...MESSAGE_CHRONO_ORDER],
    })

    // ③ 数 + 删消息（同一个事务：先数后删，跨语句数会出现"数了 2 条、删了 3 条"）
    const deletedMessages = await tx.message.deleteMany({
      where: { id: { in: doomed.map((row) => row.id) } },
    })

    // ④ TaskAgent 那一轮的产物：行与消息同一个事务删，S3 对象在事务外尽力删
    const artifactIds = doomed
      .filter((row) => row.role === 'ASSISTANT')
      .flatMap((row) => artifactIdsOfContent(row.content))
    let deletedArtifacts = 0
    if (artifactIds.length > 0) {
      const rows = await tx.artifact.findMany({
        where: { id: { in: artifactIds } },
        select: { id: true, fileKey: true },
      })
      objectKeys.push(...rows.map((row) => row.fileKey))
      if (rows.length > 0) {
        deletedArtifacts = (await tx.artifact.deleteMany({ where: { id: { in: rows.map((row) => row.id) } } })).count
      }
    }

    // ⑤ 重算活跃时间与标题：还有消息 ⇒ `lastMessageAt` 指到最后一条；没有 ⇒ 回到"新会话"态
    const remaining = await tx.message.findFirst({
      where: { conversationId: id },
      orderBy: [...MESSAGE_CHRONO_ORDER],
      select: { createdAt: true },
    })
    await tx.conversation.update({
      where: { id },
      data: {
        lastMessageAt: remaining === null ? null : remaining.createdAt,
        ...(remaining === null ? { topic: null } : {}),
      },
    })

    return { id, agentId: target.agentId, deletedMessages: deletedMessages.count, deletedArtifacts }
  })

  // S3 对象清理放在事务外（失败只告警，不把"删消息"这件事拖垮）
  if (objectKeys.length > 0) await removeConversationObjects(objectKeys)
  getLogger().info({ conversationId: id, ...result }, '已撤回最新一轮')
  return result
}

// ═════════════════════════════════════════════════════════════════════
// 活跃流状态（`GET /:id/active`）
// ═════════════════════════════════════════════════════════════════════

/**
 * 活跃流状态（`02` §4.5 / §5.2：断线重连先查它拿"在流/排队位次/当前工具"，再拉历史补齐）。
 *
 * 数据源 = Redis `chat.active:{id}`（见 `infra/redis.ts#chatActiveKey`）：
 *   · **键在 ⇒ `streaming: true`**（`streaming` 是**派生**的，不单独存 —— 见 `shared` 文件头 ⑤）；
 *   · 值里的细节走 `parseActiveSnapshot`（永不抛错），解析不出来只 warn。
 *
 * ③ 两处刻意：
 *   · **先查库再查 Redis**：不是我的会话/不存在的会话一律 **404**，而不是回一个"没有流"的
 *     `{streaming:false}` —— 后者会让前端把"会话被删了"当成"当前没在生成"（用户会盯着一个
 *     永远不会有回复的页面）。**写侧归 P0-1-26**，所以本批恒为 `{streaming:false}`（`06` 的验收原文）。
 *   · **不为 Redis 故障做特殊兜底**：`requireAuth` 已经保证这一刻 Redis 是通的
 *     （`02` §十：Redis 故障 → 500 不放行），在这里再包一层只会掩盖真实故障。
 *
 * @throws {AppError} `NOT_FOUND`(404) 不存在或不是我的
 */
export async function getConversationActive(
  id: string,
  viewer: ConversationViewer,
): Promise<ConversationActive> {
  await findMyConversation(id, viewer)

  // 两个键各读各的、互不相干：`chat.active:{id}` 决定 `streaming` 与进度快照，
  // `chat.autoapprove:{id}` 是本会话的自动审批开关（与"有没有流在跑"无关，见 redis.ts）。
  // ⚠️ P1-8 起同一次再读一行 `conversations.memory_excluded`（会话级「不记入记忆」）——
  //    与 `autoApprove` 同款：对话页只靠本端点就能拿到它的当前值，不必另开一个端点。
  const [raw, autoApproveRaw, conv] = await Promise.all([
    getRedis().get(chatActiveKey(id)),
    getRedis().get(chatAutoApproveKey(id)),
    getPrisma().conversation.findFirst({
      where: { id, userId: viewer.id },
      select: { memoryExcluded: true, codeMode: true, runtime: true },
    }),
  ])
  // 只认 `'1'`；读失败/键缺失都当"关"（安全默认，与 `sse.ts#readAutoApprove` 同口径）
  const autoApprove = autoApproveRaw === '1'
  const memoryExcluded = conv?.memoryExcluded ?? false
  const codeMode = conv?.codeMode ?? false
  // P1-17a：运行时是普通列，会话不存在时也该回一个合法值（`findMyConversation` 已先 404，
  // 这里取不到只可能是并发删除）⇒ 回默认**空串**（= 空环境，与 Prisma 默认一致）。
  const runtime = conv?.runtime ?? ''
  if (raw === null) {
    return { streaming: false, autoApprove, memoryExcluded, codeMode, runtime, ...EMPTY_ACTIVE_SNAPSHOT }
  }

  const snapshot = parseActiveSnapshot(raw)
  if (snapshot.currentTool === null && snapshot.queuedPosition === null && snapshot.startedAt === null) {
    // "键在、值坏" 是**写侧**出错的可观测痕迹（P0-1-26 的 bug），不该被静默吞掉；
    // 但对读侧不构成失败：锁确实在，只是细节丢了。
    getLogger().warn({ conversationId: id }, '活跃流快照无法解析，已降级为仅有 streaming=true')
  }
  return { streaming: true, autoApprove, memoryExcluded, codeMode, runtime, ...snapshot }
}

/**
 * 打开 / 关闭**会话级 Code 模式**（P1-9 · P3）—— 持久列 `conversations.code_mode`。
 *
 * ⚠️ 与 `setAutoApprove`（Redis）不同：这是**落库**的，因为派活创建沙箱时要读到它来决定
 * 是否注入 `DOUBULEA_WORKSPACE_MEDIATION=1`（`sandbox/manager.ts`），且要跨实例一致。
 * 归属判据落在 `where`（`id + userId`）：不是我的会话 ⇒ 404（与 `/active` 同款）。
 */
export async function setConversationCodeMode(
  id: string,
  viewer: ConversationViewer,
  enabled: boolean,
): Promise<boolean> {
  const updated = await getPrisma().conversation.updateMany({
    where: { id, userId: viewer.id },
    data: { codeMode: enabled },
  })
  if (updated.count === 0) throw AppError.notFound(appMsg('app.m001'))
  return enabled
}

/**
 * 设置**会话运行时**（P1-17a）—— 持久列 `conversations.runtime`。
 *
 * 与 {@link setConversationCodeMode} 同款（落库、归属判据 `id + userId`），只是取值是枚举。
 * ⚠️ 改运行时**不**主动回收容器：下次派活时 `ensureSandbox` 按 `doubulea.runtime` 标签比对，
 * 不一致就**回收重建**（与"改模型"同一条推理，见 `sandbox/manager.ts`）。
 */
export async function setConversationRuntime(
  id: string,
  viewer: ConversationViewer,
  runtime: string,
): Promise<string> {
  const updated = await getPrisma().conversation.updateMany({
    where: { id, userId: viewer.id },
    data: { runtime },
  })
  if (updated.count === 0) throw AppError.notFound(appMsg('app.m001'))
  return runtime
}

// ═════════════════════════════════════════════════════════════════════
// 消息历史（`GET /:id/messages`，P0-1-28）
// ═════════════════════════════════════════════════════════════════════

/**
 * 消息的**时间口径**（唯一实现）：**新 → 旧**，`id` 只做 tie-break。
 *
 * `id desc` 不是装饰：`messages.created_at` 是毫秒精度，而同一轮问答的两条消息在**同一个事务**
 * 里写入（`chatBot.ts#persistRoundQuietly`）⇒ PG 的 `now()` 是事务开始时刻 ⇒ 它们的
 * `created_at` **逐字相同**。没有第二排序键，这两条之间的顺序就是不确定的，
 * 而"不确定"在分页上等于"可能漏一条、又可能重复一条"—— 且只在长会话里偶发。
 *
 * ⚠️ **两个消费方共用它**（判据："同一条序列被两处分别排序，就一定会漂"）：
 *   · 本文件的 {@link listMessages}（历史分页）；
 *   · `orchestrator/chatBot.ts` 的"最近 N 轮"（上下文窗口）。
 * 漂了的症状很具体：**模型看到的最近几轮与界面上显示的最近几条不是同一批**
 * （用户说"你刚才明明说过"，而模型那边是另一段对话）。
 */
export const MESSAGE_CHRONO_ORDER = [{ createdAt: 'desc' }, { id: 'desc' }] as const

/**
 * {@link toMessagePage} 的入参行 —— 只要求它真正读的几列（少给一列是编译错误，多给无所谓）。
 */
export interface MessageRowForPage {
  id: string
  role: MessageItem['role']
  content: unknown
  createdAt: Date
  /** 助手消息的上报 token（可空；P1-7 起透出，让刷新后仍能看到每轮用量） */
  tokensIn: number | null
  tokensOut: number | null
}

/**
 * 原始行 → 一页（**纯函数**，`verify:app` 的无依赖档直接断言它）。
 *
 * 为什么把"取页"这件事从 DB 查询里拆出来："不重不漏"这条验收的**全部**正确性都在这几行里
 * （多取一条判断 `hasMore`、反转成正序、`nextCursor` 指向本页第一条），而它在真库上
 * 只表现为"某次翻页少/多一条"—— 一个 SQL 写对的实现配一个错的取页逻辑，照样能顺利跑完。
 *
 * 入参约定（调用方负责）：`rows` 已按 {@link MESSAGE_CHRONO_ORDER} 排好（**新 → 旧**），
 * 且**多取了 1 条**（`take: limit + 1`）—— 多出来的那条只用来说明"还有更早的"。
 *
 * ⚠️ `content` **原样透出**，**绝不**过 `messageContentSchema`：那个 schema 会把未声明的键
 * 静默剥掉（P0-2 的 `tool_calls` 会因此在"刷新后重放历史"时消失且不报错）。
 * 本函数是读取端唯一一处"能把它过滤掉"的机会，故把这条写在这里。
 */
export function toMessagePage(rows: MessageRowForPage[], limit: number): MessagePageResult {
  const size = Math.max(0, Math.trunc(limit))
  const page = rows.slice(0, size)
  // `page.length > 0` 是给退化输入（size = 0）兜底的：那种情况下"还有更多"没有意义，
  // 而且会让 `nextCursor` 与 `hasMore` 这对同真同假的字段自相矛盾。
  const hasMore = page.length > 0 && rows.length > page.length
  const items = page
    .slice()
    // 对外是**正序**（旧 → 新）：对话流"新消息追加在末尾"（`03` §五），历史与流式渲染必须
    // 落在同一个数据结构上（单一渲染路径）—— 把这一反转收在服务端，前端就不必在两处
    // 各写一次 reverse（"一处正一处反"的 bug 只在翻第二页时才显形）。
    .reverse()
    .map((row) => ({
      id: row.id,
      role: row.role,
      content: row.content,
      createdAt: row.createdAt.toISOString(),
      tokensIn: row.tokensIn,
      tokensOut: row.tokensOut,
    }))
  return {
    items,
    hasMore,
    // 本页**最旧**那条的 id（正序之后就是第一条）= "再往前一页"的游标。
    // 与 `hasMore` 同真同假：没有更多了就给 `null`，而不是给一个"用不上的游标"
    // （前端只能靠 `hasMore` 判断，多给一个值等于给它多一个可能写错的分支）。
    nextCursor: hasMore ? (items[0]?.id ?? null) : null,
  }
}

/**
 * 消息历史（`GET /api/conversations/:id/messages`；`02` §4.5 / §四 的游标分页）。
 *
 * 三条口径：
 *
 * ① **权限复用"取我的一条会话"**（{@link findMyConversation}）：别人的会话与不存在的 id
 *    一律 **404**（文件头 ①）。刻意**不**在这里另写一段 `where: { userId }` ——
 *    所有权判据一旦有第二个实现，就会漂（P0-1-21 的"同一份数据不许有第二种形状"同款）。
 *    ⚠️ 代价是它顺带多做一次 `_count(messages)`（P0-1-25 留下的、目前**没有消费方**的字段）。
 *    一次历史拉取多一条只读子查询，比"给所有权判据开第二个实现"划算得多；等它在
 *    `/active` 轮询路径上真的成为瓶颈，再把这一个字段摘掉即可（纯减法，不涉及契约）。
 *    也刻意**不查 `status`**：`FINISHED` 只表示"不能再产生消息"，**历史照样要看得见**
 *    （文件头 ⑤，`02` §4.4 的"只读保留"）。
 *
 * ② **游标必须属于这个会话**（`where` 里带 `conversationId`）。少了这一条，
 *    拿**别人会话**的消息 id 当游标就会命中，等于用一个可猜的 id 探出"另一条会话的某条消息
 *    发生在什么时刻"（以及分页会从那个位置开始 —— 虽然内容仍被本会话的过滤挡住）。
 *    游标查不到时回 **400**（而不是"当成没有游标"）：后者会让前端把**最新一页又拿一遍**，
 *    在界面上表现为消息**重复**，而用户只会觉得"翻页坏了"。
 *    会话本身不存在/不是我的仍是 **404**（先查库，见 ①）—— 两者的主语不同，
 *    与 §4.5 ⑧ 的"两类失败、两个出口"是同一条判断。
 *
 * ③ **`take: limit + 1`**：多取的那一条不返回，只用来判"还有没有更早的" ——
 *    这样不必为"还剩多少"再跑一次 `count`（在按月分区的表上就是再扫一遍）。
 *    分页单位是**消息行**，不是 `content` 里的段 ⇒ "单条消息的结构被截断"在形态上不可能发生
 *    （`06` P0-1-28 的坑预判，见落地要点）。
 *
 * 刻意**不打日志**：这是对话页每次进入/每次翻页都会打的只读请求，打一行 INFO 会让
 * 日志里真正的事件（TTFT、落库、失败）淹掉。
 *
 * @throws {AppError} `NOT_FOUND`(404) 会话不存在或不是我的；`VALIDATION`(400) beforeId 无效
 */
export async function listMessages(
  id: string,
  query: ListMessagesQuery,
  viewer: ConversationViewer,
): Promise<MessagePageResult> {
  const target = await findMyConversation(id, viewer)
  const db = getPrisma()

  let before: { id: string; createdAt: Date } | null = null
  if (query.beforeId !== undefined) {
    before = await db.message.findFirst({
      where: { id: query.beforeId, conversationId: target.id },
      select: { id: true, createdAt: true },
    })
    if (before === null) throw AppError.validation(appMsg('app.m135'))
  }

  /**
   * 游标的比较是**二元组的字典序**：`(created_at, id) < (游标)`，展开就是
   * `created_at < 游标时刻` **或** `created_at = 游标时刻 且 id < 游标 id`。
   * 少了后一半就正好丢掉"同一毫秒的另一条"（文件头 ⑦ 说的那两条）。
   *
   * ⚠️ 第一页（无游标）只按 `conversationId` 过滤 ⇒ PG 会扫到每个月的分区（分区键是
   * `created_at`，没有时间下界就裁不掉）。这是分区表的固有代价，不是写错了：
   * 每个分区上都有 `(conversation_id, created_at desc)` 索引，`LIMIT 21` 走的是
   * "各分区各取前 21 条再归并"，代价与分区数成正比、与表大小无关。
   * 验收里有一条墙钟断言盯着它，真变慢时会先在那里红（P0-1-20 的同款做法）。
   */
  const rows = await db.message.findMany({
    where:
      before === null
        ? { conversationId: target.id }
        : {
            conversationId: target.id,
            OR: [
              { createdAt: { lt: before.createdAt } },
              { createdAt: before.createdAt, id: { lt: before.id } },
            ],
          },
    select: { id: true, role: true, content: true, createdAt: true, tokensIn: true, tokensOut: true },
    orderBy: [...MESSAGE_CHRONO_ORDER],
    take: query.limit + 1,
  })

  return toMessagePage(rows, query.limit)
}

// ═════════════════════════════════════════════════════════════════════
// 发消息的闸门（P0-1-26）
// ═════════════════════════════════════════════════════════════════════

/**
 * 一次「可发送」的会话上下文：闸门通过后的产物，交给 SSE 出口层。
 *
 * `target` 里带**明文 API Key**（`resolveChatTarget` 解出来的）⇒ 与 `LlmTarget` 一条纪律：
 * 只许在进程内存里流转，进日志一律用 `describeTarget()`。
 */
export interface ChatSendContext {
  conversationId: string
  agentId: string
  target: LlmTarget
  /**
   * 智能体类型（**P0-3-6 起**）—— `routes/conversations.ts` 用它决定派哪个编排循环
   * （`orchestrator/index.ts#resolveChatProducer(agentType)`：`CHATBOT` 走后端 RAG 编排，
   * `TASK_AGENT` 走沙箱里的 pi 引擎）。
   *
   * ⚠️ **判据只能来自库里的 `agents.type`**，不能来自请求体 —— 请求体里根本没有这个字段
   * （`chatRequestBodySchema` 只有 `content` 与 `attachmentFileIds`），客户端无从指定
   * "我要走哪条链路"。它在本函数的 `select` 里顺带取出来（同一个 `agent` 关系），零额外往返。
   */
  agentType: AgentType
  /**
   * 本轮携带的附件（**P1-4**；已解析成"图片 base64 / 文本正文"两形态，见
   * `file.service.ts#ChatAttachmentContext`）。空数组 = 本轮没有附件。
   *
   * ⚠️ 它**不是**请求体里的 `attachmentFileIds`（那只是 id 列表）：这里是**已归属校验 + 已解析**
   * 的结果 ⇒ 编排层拿到的就是可以直接拼进报文的内容，不必再碰 S3 / 解析器。
   */
  attachments: ChatAttachmentContext[]
  /**
   * 本轮由**哪把开放平台 Key** 发起（**P1-22**）：`undefined` = 内部界面发起。
   *
   * ⚠️ 它**不是权限判据**（判据全是 `viewer.id`，见文件头 ①）：它只往下游透传两件事 ——
   * `usage_records.channel='OPEN_API' / open_key_id`（X1 的分内外与按 Key 归集），
   * 以及确认卡超时按 Key 覆盖（`docs/08` §4.1）。两条都由开放层在闸门之后补进来，
   * 内部路径不传 ⇒ 行为与从前逐字一致。
   */
  openKeyId?: string
  /** 本轮确认卡超时（秒）；仅开放层会传（Key 配了 `confirmTimeoutSec` 时），否则用全局默认 */
  confirmTimeoutSec?: number
  /**
   * 本轮请求的思考档位（P1-27b）：`undefined` = 走模型默认，`OFF` = 本轮关闭。
   *
   * 原样随请求透传进 `ChatProducerInput`（ChatBot 转成 `chatStream` 的 `reasoningEffort`）；
   * 闸门已按**本轮选中模型**校验过（`OFF` 或该模型支持的档位）。
   */
  reasoningEffort?: ReasoningChoice
  /**
   * 会话所在**共享（项目）工作区**（P1-26d）：有值 ⇒ 出口层还要抢 `workspace.run:{workspaceId}`
   * （前台会话与定时任务共用同一把锁，顺序固定：工作区锁 → 会话锁）。
   *
   * `undefined` = 会话私有工作区（`workspaceId == conversationId` 或旧会话）：只有它一个使用者，
   * 会话锁已经足够，不再多拿一把锁。
   */
  sharedWorkspaceId?: string
}

/** 只做归属校验（观察端点 `GET /:id/stream` 用：仅本人能看这条会话的帧流）；不是我的 / 不存在都 404 */
export async function assertConversationOwner(
  conversationId: string,
  viewer: ConversationViewer,
): Promise<void> {
  const row = await getPrisma().conversation.findFirst({
    where: { id: conversationId, userId: viewer.id },
    select: { id: true },
  })
  if (row === null) throw AppError.notFound(appMsg('app.m001'))
}

/**
 * 取会话的**运行时设置**（归属校验 + 只读两列），供"用户点名实例"这类需要先看 runtime 的端点用。
 *
 * 口径与其余会话端点一致：别人的会话与不存在的 id 回同一个 404（见文件头 ①）。
 */
export async function getConversationRuntimeForViewer(
  conversationId: string,
  viewer: ConversationViewer,
): Promise<{ id: string; runtime: string; codeMode: boolean }> {
  const row = await getPrisma().conversation.findFirst({
    where: { id: conversationId, userId: viewer.id },
    select: { id: true, runtime: true, codeMode: true },
  })
  if (row === null) throw AppError.notFound(appMsg('app.m001'))
  return { id: row.id, runtime: row.runtime, codeMode: row.codeMode }
}

/**
 * P1-27b：按**本轮选中的模型**校验思考档位。
 *
 * 口径（子方案 §3.2）：
 *   · `undefined` = 走模型默认，任何模型都接受；
 *   · `OFF` = 本轮关闭，任何模型都接受（`supportsReasoning=false` 时也只允许它与缺省）；
 *   · 具体档位：必须 `supportsReasoning=true` 且落在 `reasoningLevels` 里；
 *     `reasoningLevels=[]`（仅开/关，如 MiMo / DeepSeek 私有 thinking）⇒ 不接受具体档位。
 *
 * 不猜、不静默回落：前端在切换模型时会自己回落；绕过前端直接请求的客户端应当收到明确 400，
 * 而不是"看起来生效、其实发了一个上游不认的参数"。
 */
function assertReasoningEffortSupported(target: LlmTarget, requested: ReasoningChoice | undefined): void {
  if (requested === undefined || requested === 'OFF') return
  if (
    !target.supportsReasoning ||
    target.reasoningLevels.length === 0 ||
    !target.reasoningLevels.includes(requested)
  ) {
    throw AppError.validation(appMsg('app.m365', { p0: requested }))
  }
}

/**
 * 发消息的前置闸门（`POST /:id/chat` 的第一步，**在写出任何 SSE 帧之前**跑完）。
 *
 * 四道判据，**顺序即用户看到什么**：
 *   ① 会话存在**且是我的** → 否则 **404**（口径与其余会话端点完全一致：别人的会话与不存在的
 *      id 回同一个 404，见文件头 ①）；
 *   ② **不是只读** → 否则 **409**。「只读」= `FINISHED`，当前唯一的来源是"Agent 被软删"
 *      （`02` §4.4：会话转只读**保留**）—— 这正是 P0-1-24 门槛④ 里"写不进去"那一半的落点
 *      （读得到由会话列表端点取证、写不进去由本函数取证）；
 *   ③ 绑定模型**能用** → 404 模型不存在 / 409 已停用（模型或其 Provider）/ 424 缺 Key。
 *      **整段复用 `services/model.service.ts#resolveChatTarget()`**（唯一实现）：
 *      P0-1-22 建 Agent 时**刻意不复用它**（那个场景不该逼管理员先配 Key），而"发消息"正是
 *      它被设计出来的场景 —— 两边各自实现一遍必然漂移。
 *      ⚠️ 这些错误原样透出（含 `NOT_FOUND`）：与智能体换绑模型时同一套口径（那里也是 404），
 *      不在这里另立一套。
 *   ③′ **本轮指定模型**（模型池特性）：请求体给了 `modelId` 且不等于默认模型时，必须是该智能体
 *      **模型池的成员**（`agent_models`）→ 否则 **409**（防止绕过智能体的模型白名单）。
 *      成员校验通过后，用它替代默认模型解析上游目标；未指定则走默认模型（`agents.model_id`）。
 *   ④ **会话互斥**（活跃流锁）**不在这里**：它是 Redis 上的一个原子操作，属 SSE 出口层
 *      （`orchestrator/sse.ts#acquireConversationLock`），失败了走 **409 `CONFLICT`**。
 *      ⚠️ 那一处**不查库**：加锁必须是一次 `SET NX`，而"用户的"判据已经由 ①② 保证了。
 *
 * ⚠️ **刻意不做**：并发闸（`CHATBOT_CONCURRENCY`，满则 429 `BUSY`）。它是**进程级**的信号量，
 * 属 P0-1-27 的编排层 —— 放在这条路由上会让"打开一个流"与"占用一个编排名额"变成两件事
 * （本批的流不消耗编排资源，占名额反而会把名额表变成假的）。
 *
 * @param requestedModelId 本轮请求指定的模型（`chatRequestBodySchema.modelId`）。省略/undefined
 *   ⇒ 走该智能体的默认模型；给了则必须是模型池成员（见 ③′）。
 *
 * @throws {AppError} `NOT_FOUND`(404) 会话/模型不存在（或不是我的）/ `CONFLICT`(409) 会话只读/模型不可用/所选模型不在池中
 *                    / `NEED_CREDENTIAL`(424) Provider 未配 Key
 */
export async function assertConversationSendable(
  id: string,
  viewer: ConversationViewer,
  requestedModelId?: string,
  attachmentFileIds?: readonly string[],
  requestedReasoningEffort?: ReasoningChoice,
): Promise<ChatSendContext> {
  const db = getPrisma()
  const row = await db.conversation.findFirst({
    where: { id, userId: viewer.id },
    select: {
      id: true,
      agentId: true,
      status: true,
      workspaceId: true,
      agent: { select: { modelId: true, type: true } },
      // P1-26d：只有项目工作区会被多个会话共用 ⇒ 需要工作区运行锁
      workspace: { select: { projectId: true } },
    },
  })
  if (row === null) throw AppError.notFound(appMsg('app.m001'))

  if (isConversationReadOnly(row.status)) {
    throw AppError.conflict(appMsg('app.m021'))
  }

  // ③′ 解析"这一轮到底用哪个模型"：默认走 agent.model_id；请求指定了别的就必须是池成员。
  let chosenModelId = row.agent.modelId
  if (requestedModelId !== undefined && requestedModelId !== row.agent.modelId) {
    const member = await db.agentModel.findUnique({
      where: { agentId_modelId: { agentId: row.agentId, modelId: requestedModelId } },
      select: { modelId: true },
    })
    if (member === null) {
      throw AppError.conflict(appMsg('app.m136'))
    }
    chosenModelId = requestedModelId
  }

  // ⚠️ P1-13 修订（2026-10-16）：**不再有"模型对我可见"这道闸** —— Provider 已无可见性，
  // 模型只能通过 Agent 被使用 ⇒ "能否用到"由 **Agent 可见性**决定（本函数已保证请求的 modelId
  // 是该 Agent 池的成员）。公开 Agent 引用 SHARED Provider 等于所属人自愿共享 Key 额度（用户定案）。
  // P1-18：模型上游凭据的主语 = **会话发起者**（`PER_USER` 模式的 Provider 取他的 Key，缺 ⇒ 424）
  const target = await resolveChatTarget(chosenModelId, viewer.id)
  // P1-27b：本轮档位按**这个**模型校验（不是会话默认模型 —— 模型池允许本轮换模型）
  assertReasoningEffortSupported(target, requestedReasoningEffort)

  // ③″ 附件（P1-4）：整段解析（归属校验 + 取对象 + 图片 base64 / 文本解析）都在服务层完成，
  //     编排层只拿结果 —— 于是"附件能不能用"的失败走**前置信封**（在写出任何 SSE 帧之前）。
  //     两条自己独有的判据：TaskAgent 暂不支持（沙箱链路没有多模态注入的落点）；图片要求
  //     所选模型 `supportsVision`（否则上游收到图片 part 会 400，文案还听不懂）。
  //     TaskAgent 要拿到**所有附件的原始字节**：图片走 pi RPC `prompt.images` 发给引擎、原文件同时
  //     落盘到容器 /work/attachments/（供工具处理）；文本类正文拼进 prompt、原文件也落盘。
  //     唯一的自己判据：**带图片时模型必须支持图片输入**（两条链路都一样 —— 否则上游收到图片
  //     part 会 400，或引擎报一个听不懂的错）。
  const attachments = await resolveChatAttachments(attachmentFileIds ?? [], viewer.id, {
    documentBytes: row.agent.type === 'TASK_AGENT',
  })
  if (attachments.length > 0) {
    const hasImage = attachments.some((item) => item.kind === 'IMAGE')
    if (hasImage && !target.supportsVision) {
      throw AppError.conflict(appMsg('app.m137'))
    }
  }

  return {
    conversationId: row.id,
    agentId: row.agentId,
    target,
    agentType: row.agent.type,
    attachments,
    ...(requestedReasoningEffort === undefined ? {} : { reasoningEffort: requestedReasoningEffort }),
    ...(row.workspaceId !== null && row.workspace?.projectId !== null && row.workspace?.projectId !== undefined
      ? { sharedWorkspaceId: row.workspaceId }
      : {}),
  }
}

// ═════════════════════════════════════════════════════════════════════
// 重新生成（P1-3）
// ═════════════════════════════════════════════════════════════════════

/** 从一条消息的 `content`（jsonb）里安全地取出正文（与 `textOfHistoryRow` 同一条"坏行当空串"的口径） */
function textOfMessageContent(raw: unknown): string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ''
  const text = (raw as Record<string, unknown>)['text']
  return typeof text === 'string' ? text : ''
}

/**
 * 重新生成要用的上下文 = 一次"可发送"的上下文 + **被重跑的正文**。
 *
 * `content` 刻意由服务端从库里读（不是请求体传的，见 `regenerateConversationBodySchema`）——
 * 这是"重跑最后一轮用户消息"这句话的字面落地。
 */
export interface RegenerateContext extends ChatSendContext {
  /** 库里最后一条 `USER` 消息的正文（`POST /:id/regenerate` 会用它再跑一轮） */
  content: string
}

/**
 * 重新生成的前置闸门（`POST /api/conversations/:id/regenerate` 的第一步）。
 *
 * 三处判据，**顺序即用户看到什么**：
 *   ① 可发送 —— **整段复用 `assertConversationSendable`**（会话是我的 / 未只读 / 模型池成员 /
 *      Provider 有 Key）。重新生成与发消息对"这一轮能不能跑"的要求**逐条相同**，
 *      各写一遍必然漂移（P0-1-27 的 `resolveChatTarget` 复用就是同一条理由）。
 *   ② **有最后一条用户消息** → 否则 **409**。"没有可重跑的轮次"是一个真实终局
 *      （空会话），不是参数错误。
 *   ③ 那条消息**有正文** → 否则 **409**：空正文重跑不出任何东西，而它本不该存在
 *      （`chatRequestBodySchema` 的 `.min(1)` 拦过；这里是跨版本读 `content` 的兜底）。
 *
 * ⚠️ **刻意的 TOCTOU（与发消息同款）**：真正"撤掉上一轮"的动作在**拿到会话互斥锁之后**
 * 由路由传入的回调执行（`sse.ts#streamChatReply` 的 `onLockAcquired`）——
 * 在那里删才不会误删另一个正在跑的流的历史。本函数只负责"这一轮跑得起来吗"。
 *
 * @throws {AppError} `NOT_FOUND`(404) 会话/模型不存在 / `CONFLICT`(409) 只读 / 无用户消息 /
 *                   最后一条没有正文 / 模型不在池中或不可用 / `NEED_CREDENTIAL`(424)
 */
export async function assertConversationRegenerable(
  id: string,
  viewer: ConversationViewer,
  requestedModelId?: string,
  requestedReasoningEffort?: ReasoningChoice,
): Promise<RegenerateContext> {
  const sendable = await assertConversationSendable(
    id,
    viewer,
    requestedModelId,
    undefined,
    requestedReasoningEffort,
  )

  const lastUser = await getPrisma().message.findFirst({
    where: { conversationId: id, role: 'USER' },
    orderBy: [...MESSAGE_CHRONO_ORDER],
    select: { content: true },
  })
  if (lastUser === null) {
    throw AppError.conflict(appMsg('app.m138'))
  }

  const content = textOfMessageContent(lastUser.content)
  if (content === '') {
    throw AppError.conflict(appMsg('app.m139'))
  }

  return { ...sendable, content }
}

// ═════════════════════════════════════════════════════════════════════
// 给 P0-1-27 用：把会话标成"刚刚有消息"
// ═════════════════════════════════════════════════════════════════════

/**
 * 事务内可用的 Prisma 子集（`$transaction(async (tx) => …)` 的 `tx` 结构上满足它）。
 *
 * 只取 `conversation` 一个委托：本函数不该顺手写别的表，"能写整库"的入参只会诱使调用方
 * 在这里多塞几件事（而它是被**别人的**事务调用的）。
 */
export type ConversationTouchClient = Pick<PrismaClientInstance, 'conversation'>

/**
 * 把 `last_message_at` 推到 `at`（**只前进、不后退**）。P0-1-27 在"整条消息落库"那个事务里调它。
 *
 * 为什么单独抽出来给下一批用：`06` P0-1-25 的坑预判点名的就是这个时点（文件头 ②），
 * 而它**没有 HTTP 出口**能验 —— 本批没有写消息的端点，P0-1-27 之前唯一能证明它对的，
 * 就是把它做成一个可以单独调用的函数（验收脚本直接调，见 `verify-conversations.mjs` 的 G 组）。
 * 让下一批各自实现一遍，等于把同一条口径复制成两份。
 *
 * **"只前进不后退"用 CAS 表达**（`OR: [null, { lt: at }]`）而不是"先读再比"：
 * ① 先读再写在两处并发落库时会同时通过判断、后到的旧值把新值盖回去（时间倒流，
 *    会话在侧栏里"掉下去"）；② 单语句形式天然幂等 —— 重投同一个 job（P0-1-17 的可重放入口）
 * 不会把时间戳改坏。
 *
 * ⚠️ 刻意**不做**"顺手把 `status` 改回 `ACTIVE`"：`FINISHED` 是"Agent 被软删"留下的只读标记
 * （`02` §4.4），而"能不能再发消息"由 P0-1-26 的闸门判 —— 在这里复活状态会让"只读保留"
 * 悄悄失效。同理**也不碰 `updated_at` 之外的任何列**。
 *
 * @returns 真的被改了就是 `true`（时间戳没前进 / 会话已不存在都是 `false`）
 */
export async function touchConversation(
  db: ConversationTouchClient,
  conversationId: string,
  at: Date,
): Promise<boolean> {
  const result = await db.conversation.updateMany({
    where: {
      id: conversationId,
      OR: [{ lastMessageAt: null }, { lastMessageAt: { lt: at } }],
    },
    data: { lastMessageAt: at },
  })
  return result.count > 0
}

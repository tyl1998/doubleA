/**
 * 会话路由（P0-1-25 起；P0-1-26 加 SSE 出口与停止）
 *
 * 依据：`docs/02-后端设计.md` §4.5（`/api/conversations` 九端点 + `/api/agents/:id/conversations`）
 *      + §四 约定（信封 / offset-limit 分页）+ §五（SSE 协议全文）+ §5.2（互斥 / 心跳 / 停止 / 断线）
 *      + `01` §3.3 功能表第 9 条 + `03` §4.1（会话侧栏与输入区状态机）/ §七（会话删除是级联删除）。
 *
 * 九条已全部落地（P0-1-25 五条 + P0-1-26 两条 + **P0-1-28 的消息历史** +
 * **P0-2-10 的确认应答**）：Agent 会话列表 / 新建 / 重命名 / 删除 / `/active` /
 * **`/chat`（SSE）** / **`/stop`** / **`/messages`** / **`/confirm`**。
 * `02` §4.5 那张表的九条路由**至此无缺口** ⇒ 本文头部"仍缺一条"的旧注记已删除。
 * ⚠️ **P1-3 追加第十条 `/regenerate`（SSE）** —— 它是"撤掉上一轮 + 重跑同一段正文"的
 * 组合端点，跑的是**同一条 `/chat` 链路**（不新增 SSE 事件），故不改变上表九条的任何一条口径。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 权限：**只有本人**，且靠"查询条件里带 userId"实现，路由层没有任何判据
 * ─────────────────────────────────────────────────────────────────────
 * 与会话相关的一切都挂在 `requireAuth` 上、**没有一条 `requireAdmin`**，也**没有** `canEditXxx`
 * 这类判据函数 —— 判据就是"这一行是不是你的"，落在服务层的 `where` 里（见
 * `services/conversation.service.ts` 文件头 ①）。这样别人的会话与不存在的 id 返回**同一个 404**，
 * 不存在"忘了判权限"或"判了但顺序写错"的空间。
 *
 * 与三族邻居的差别再写一遍（照抄邻居必错）：模型池 = `requireAdmin`；知识库 = 登录即可
 * （无 owner 列）；智能体 = 创建者 + ADMIN 的**行级**判定（路由仍只用 `requireAuth`）；
 * **会话 = 仅本人**（`conversations.user_id`）。`01`/`02`/`03` 都没有一处给管理员开"看别人的
 * 聊天记录"的口子，故这里刻意不给 —— 那是隐私升级，不是便利。
 *
 * ⚠️ `GET /api/agents/:id/conversations` **注册在本文件而不是 `routes/agents.ts`**：
 * 它读的是 `conversations` 表（"这个智能体下**我**的会话"），索引也是 `(agent_id, last_message_at)`；
 * 而 `agents.ts` 的文件头从 P0-1-22 起就把这条列为"刻意未注册（属 P0-1-25）"，本批落地后
 * 已把它改标为"P0-1-25 已落地、注册在 `routes/conversations.ts`"。
 * 同一前缀下两个文件各注册自己的路径是安全的（Fastify 的静态/参数段按段匹配，路径不同就不会撞）——
 * 与 P0-1-11「同路径同方法注册两次会在**启动期**抛 `FST_ERR_DUPLICATED_ROUTE`」是两回事。
 *
 * 「每批手改一次」的标识在 `src/index.ts` 的启动信封 `step`，别忘了同步。
 */

import { appMsg,
  chatRequestBodySchema,
  skillDraftNoticeActionBodySchema,
  skillDraftNoticeParamsSchema,
  skillDraftNoticeActionResultSchema,
  skillExtractRequestSchema,
  createConversationSkillOverrideBodySchema,
  replaceConversationSkillOverrideBodySchema,
  rebaseConversationSkillOverrideBodySchema,
  conversationSkillOverrideParamsSchema,
  type SkillExtractBody,
  type SkillRevisionExtractBody,
  confirmRequestBodySchema,
  conversationIdParamsSchema,
  createConversationBodySchema,
  listConversationsQuerySchema,
  listMessagesQuerySchema,
  ok,
  regenerateConversationBodySchema,
  renameConversationBodySchema,
  setConversationAutoApproveBodySchema,
  setConversationCodeModeBodySchema,
  getConversationInstanceResultSchema,
  setConversationInstanceBodySchema,
  setConversationRuntimeBodySchema,
  SANDBOX_RUNTIME_NOT_READY,
  isSandboxHostRegistrationCurrent,
  steerCancelBodySchema,
  steerConversationBodySchema,
  agentIdParamsSchema,
  type AgentIdParams,
  type ChatRequestBody,
  type ConfirmRequestBody,
  type ConversationIdParams,
  type CreateConversationBody,
  type ListConversationsQuery,
  type ListMessagesQuery,
  type RegenerateConversationBody,
  type RenameConversationBody,
  type SetConversationAutoApproveBody,
  type SetConversationCodeModeBody,
  type SetConversationInstanceBody,
  type SetConversationRuntimeBody,
  type SteerCancelBody,
  type SteerConversationBody,
  type SseEvent,
  type SkillDraftNoticeActionBody,
  type CreateConversationSkillOverrideBody,
  type ReplaceConversationSkillOverrideBody,
  type RebaseConversationSkillOverrideBody,
} from '@doubulea/shared'
import type { FastifyInstance, FastifyRequest } from 'fastify'

import { config } from '../config.js'
import { subscribeFrames } from '../orchestrator/frameBus.js'
import { resolveChatProducer } from '../orchestrator/index.js'
import {
  answerConfirm,
  serializeSseFrame,
  setAutoApprove,
  signalSteer,
  signalSteerCancel,
  signalStop,
  SSE_RESPONSE_HEADERS,
  streamChatReply,
} from '../orchestrator/sse.js'
import { AppError } from '@doubulea/shared'
import { requireAuthContext } from '../plugins/session.js'
import { pinSandboxOwner, readSandboxOwner } from '../sandbox/owner.js'
import { sandboxRuntimeReadiness } from '../sandbox/manager.js'
import { listHostTargetsSafe } from '../sandbox/hostClient.js'
import {
  assertConversationOwner,
  assertConversationRegenerable,
  getConversationRuntimeForViewer,
  assertConversationSendable,
  createConversation,
  getConversationActive,
  listConversationsForAgent,
  listMessages,
  listMyConversations,
  recallLastRound,
  removeConversation,
  renameConversation,
  setConversationCodeMode,
  setConversationRuntime,
  type ConversationViewer,
} from '../services/conversation.service.js'
import { extractSkillFromConversation } from '../services/skillExtract.service.js'
import { listSkillRevisionTargets } from '../services/skillRevision.service.js'
import { consumeSkillDraftNotice, listSkillDraftNotices } from '../services/skillDraftNotice.service.js'
import {
  createConversationSkillOverride,
  deleteConversationSkillOverride,
  getConversationSkillOverride,
  listConversationSkillOverrides,
  rebaseConversationSkillOverride,
  replaceConversationSkillOverride,
} from '../services/skillOverride.service.js'
import { promoteConversationSkillOverride } from '../services/skillFork.service.js'
import { createProposalDraftFromOverride } from '../services/skillProposal.service.js'

/** 在线控制面的能力快照（P1-25e-3 起读 `cp:instance:*`，与网关自动发现同一份判据） */
interface OnlineInstance {
  instanceId: string
  advertiseAddr: string
  runtimes: string[] | undefined
  canBuild: boolean | undefined
  load: { slotsUsed: number; slotsTotal: number; queueDepth: number } | undefined
  /**
   * 节点自检是否通过：`false` = 明确未就绪（**不进自动落点候选**，与网关同一判据）；
   * `undefined` = 未上报（老版本 / 非 taskAgent 档位）⇒ 按"未知"照旧参与。
   */
  ready: boolean | undefined
}

async function readOnlineInstances(): Promise<OnlineInstance[]> {
  // v2 的"实例"= `sandbox:host`（值里的 runtimes 是**已安装**的变体集合）。
  // `canBuild` 由 builder 决定（阶段 c），控制面先按 false（不在前端伪造"能构建"）。
  const now = Date.now()
  const hosts = await listHostTargetsSafe()
  return hosts.flatMap((host) => {
    const registration = host.registration
    if (registration === undefined) return []
    const current = isSandboxHostRegistrationCurrent(registration, now, config.sandbox.instanceHeartbeatSec)
    return [
      {
        instanceId: host.hostId,
        advertiseAddr: host.hostApiUrl,
        runtimes: Object.keys(registration.runtimes),
        canBuild: false,
        ready: current ? registration.ready : false,
        load: {
          slotsUsed: registration.capacity.slotsUsed,
          slotsTotal: registration.capacity.slotsTotal,
          queueDepth: registration.capacity.queueDepth,
        },
      },
    ]
  })
}

/**
 * 自动落点的候选（P1-14 × P1-17a）：
 *   · 空环境（`''`）⇒ 所有在线实例；
 *   · 有该运行时 ⇒ 只留**已具备**它的实例；
 *   · 都没有、但有实例 `canBuild` ⇒ 留那些能构建的实例（前端随后会带着选中的实例去构建）；
 *   · 能力未知（老注册值）⇒ 保守**不算具备**，但也不排除（否则老实例永远不可选）。
 */
function pickInstancesForRuntime(items: readonly OnlineInstance[], runtime: string): OnlineInstance[] {
  // ★ 未就绪（节点自检失败）的实例不参与自动落点：它连容器/网络都还没就绪，派过去只会失败。
  //   ⚠️ 全都未就绪 ⇒ 退回原表（"自动"宁可挑一台也许刚好好了的，也不要直接拒绝用户）。
  const routable = items.filter((item) => item.ready !== false)
  const pool = routable.length > 0 ? routable : [...items]
  if (runtime === '') return pool
  const hasRuntime = pool.filter((item) => item.runtimes?.includes(runtime) === true)
  if (hasRuntime.length > 0) return hasRuntime
  const buildable = pool.filter((item) => item.canBuild === true)
  if (buildable.length > 0) return buildable
  return pool.filter((item) => item.runtimes === undefined)
}

/**
 * 从候选里挑**较空闲**的一台（与网关 P2C 的排序口径一致：占用率 → 队深，平手按 id 稳定）。
 *
 * ⚠️ 这里不是替代网关的 P2C（那是**请求路由**的选择），只是"用户点了自动、且需要重选 owner 时"
 *    这一次落点的判断；之后仍由网关按目录转发。
 */
function pickLeastBusy(items: readonly OnlineInstance[]): OnlineInstance {
  const score = (item: OnlineInstance): [number, number, string] => {
    const load = item.load
    if (load === undefined || load.slotsTotal <= 0) return [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, item.instanceId]
    return [load.slotsUsed / load.slotsTotal, load.queueDepth, item.instanceId]
  }
  return [...items].sort((left, right) => {
    const [la, qa, ia] = score(left)
    const [lb, qb, ib] = score(right)
    if (la !== lb) return la - lb
    if (qa !== qb) return qa - qb
    return ia.localeCompare(ib)
  })[0] as OnlineInstance
}

/**
 * 取调用者 —— **只取 `id`**（见服务层文件头 ①：本资源不按角色判权）。
 *
 * 用 `requireAuthContext` 而不是自己判 `request.auth === null`：每条路由都挂了 `app.requireAuth`，
 * 那个分支永远不会触发；而它同时兜住"有人忘了挂 preHandler"这种真实的接线错误
 * （那时会 401 而不是拿 null 崩）。
 */
function viewerOf(request: FastifyRequest): ConversationViewer {
  const { user } = requireAuthContext(request)
  // P1-13：带上 `role` —— 会话本身的查询仍只看 `userId`，`role` 只用于"所选模型对其是否可见"
  // （私有 Provider 的模型对非所属人/非 ADMIN 不可用）这一条资产可见性判据。
  return { id: user.id, role: user.role }
}

export function registerConversationRoutes(app: FastifyInstance): void {
  /**
   * 某智能体下**我**的会话列表（`03` §4.1 的会话侧栏）。
   *
   * ⚠️ **软删的智能体照样能查**（`02` §4.4：会话"只读保留"）—— 这是 P0-1-24 门槛④
   * "删除 Agent 后其会话仍在（只读）"在端点层的取证入口；只有"智能体不存在"才 404。
   * 排序与 `nulls` 口径见服务层文件头 ③。
   */
  app.get<{ Params: AgentIdParams; Querystring: ListConversationsQuery }>(
    '/api/agents/:id/conversations',
    {
      preHandler: app.requireAuth,
      schema: { params: agentIdParamsSchema, querystring: listConversationsQuerySchema },
    },
    async (request) =>
      ok(await listConversationsForAgent(request.params.id, request.query, viewerOf(request))),
  )

  /**
   * **我**的全部会话（跨智能体；「聊天为主页」左栏的取数出口，产品改造 2026-10）。
   *
   * 与上一条按智能体的列表**同口径、不同粒度**：不带 `agentId` 收窄 ⇒ 没有 404，
   * 空列表就是"还没聊过"。路径 `/api/conversations` 与 `/api/agents/:id/conversations`
   * 是不同前缀，Fastify 按段匹配，不冲突。
   */
  app.get<{ Querystring: ListConversationsQuery }>(
    '/api/conversations',
    {
      preHandler: app.requireAuth,
      schema: { querystring: listConversationsQuerySchema },
    },
    async (request) => ok(await listMyConversations(request.query, viewerOf(request))),
  )

  /**
   * 新建会话（`02` §4.5 的 body 只有 `agentId`）。
   *
   * 成功返回 `200`（信封 `code=0` 是唯一契约，与其余建接口同口径，**不引入 201**）。
   * ⚠️ `03` §4.1 的界面流程是"**首条消息发送时才创建会话**"（进入对话页只是展示开场白），
   * 所以这条端点是被"发第一条消息"调用的，不是被"打开对话页"调用的 —— 本批只提供端点，
   * 那个流程属 P0-1-26/27。
   */
  app.post<{ Body: CreateConversationBody }>(
    '/api/conversations',
    { preHandler: app.requireAuth, schema: { body: createConversationBodySchema } },
    async (request) => ok(await createConversation(request.body, viewerOf(request))),
  )

  /**
   * 重命名（`03` §4.1 的行内编辑）。**不按 `status` 拦**（服务层文件头 ⑤）。
   * 请求体只收非空 `topic`（**`null` 会被拒**，见 `shared` 的 schema 注释）。
   */
  app.patch<{ Params: ConversationIdParams; Body: RenameConversationBody }>(
    '/api/conversations/:id',
    {
      preHandler: app.requireAuth,
      schema: { params: conversationIdParamsSchema, body: renameConversationBodySchema },
    },
    async (request) => ok(await renameConversation(request.params.id, request.body, viewerOf(request))),
  )

  /**
   * 删除（**级联**：`messages` 由外键连带清除）。
   *
   * 响应带**删前在同一个事务里数出来的** `deletedMessages` —— `03` §七 的级联删除确认框
   * （"将同时删除 N 条消息"）要用它；只回 `ok` 的话界面给不出有信息量的提示。
   * 顺带清掉活跃流锁与（P0-1 阶段恒为空的）S3 对象，两者失败都只告警。
   */
  app.delete<{ Params: ConversationIdParams }>(
    '/api/conversations/:id',
    { preHandler: app.requireAuth, schema: { params: conversationIdParamsSchema } },
    async (request) => ok(await removeConversation(request.params.id, viewerOf(request))),
  )

  /**
   * 撤回最新一轮（产品优化 2026-09-29）。**只允许最新一轮**（产品口径，见服务层函数注释）。
   *
   * ⚠️ **不按 `status` 拦**（与服务层同族）：只读会话照样能撤回自己的历史。
   * 响应带 `deletedMessages` / `deletedArtifacts`（同一个事务里数出来）——
   * 界面的成功提示要说"删掉了什么"（TaskAgent 那一轮的产物也一并删）。
   */
  app.post<{ Params: ConversationIdParams }>(
    '/api/conversations/:id/recall',
    { preHandler: app.requireAuth, schema: { params: conversationIdParamsSchema } },
    async (request) => ok(await recallLastRound(request.params.id, viewerOf(request))),
  )

  /**
   * 活跃流状态（`02` §4.5 / §5.2，断线重连先查它）。**无流时恒为 `{streaming:false, …null}`**。
   *
   * ⚠️ 写侧（`chat.active:{id}` 的锁）在 **P0-1-26** 落地 ⇒ 本端点现在是**真的**能读到
   * "在流 / 排队位次 / 当前工具"：一条 SSE 流在跑时它就是 `streaming:true`。
   * 读侧的口径（派生 `streaming`、值坏逐字段降级、先查库再查 Redis）由 P0-1-25 定案并保持不变。
   */
  app.get<{ Params: ConversationIdParams }>(
    '/api/conversations/:id/active',
    { preHandler: app.requireAuth, schema: { params: conversationIdParamsSchema } },
    async (request) => ok(await getConversationActive(request.params.id, viewerOf(request))),
  )

  /**
   * **观察流**（`GET /api/conversations/:id/stream`，P1-6 方案 A）：只读 SSE，把这条会话
   * **此刻正在跑的那一轮**的帧实时转给订阅者。
   *
   * 为什么需要它：定时任务一轮是 headless 的（`scheduledRun.ts`），帧原本进空 sink，用户打开
   * 会话窗口看不到任何进展。写侧（`SseChannel#emit` 与 `scheduledRun`）现在把帧发进**帧总线**
   * （`orchestrator/frameBus.ts`），本端点订阅后转发 —— 于是"不是本页发起的那一轮"也能实时看。
   *
   * 三条约定：
   *   · **仅本人**（`assertConversationOwner`，别人的会话与不存在同 404）；
   *   · **只读**：不拿锁、不写库、不发命令，只是转发帧（+ ping 心跳）；
   *   · **迟到者补帧**：总线按会话缓冲本轮已发的帧，订阅时先回放 ⇒ 打开晚一点也能补齐开头。
   */
  app.get<{ Params: ConversationIdParams }>(
    '/api/conversations/:id/stream',
    { preHandler: app.requireAuth, schema: { params: conversationIdParamsSchema } },
    async (request, reply) => {
      await assertConversationOwner(request.params.id, viewerOf(request))
      const conversationId = request.params.id

      reply.hijack()
      reply.raw.writeHead(200, SSE_RESPONSE_HEADERS)
      reply.raw.flushHeaders()

      let closed = false
      const write = (event: SseEvent): void => {
        if (closed) return
        try {
          reply.raw.write(serializeSseFrame(event))
        } catch {
          closed = true
        }
      }
      const unsubscribe = subscribeFrames(conversationId, write)
      const ping = setInterval(() => {
        if (closed) return
        try {
          // 注释行心跳（与 `/chat` 的 SSE 同一手法）：不产生事件，只保活
          reply.raw.write(': ping\n\n')
        } catch {
          closed = true
        }
      }, config.limits.ssePingIntervalSec * 1000)
      ping.unref()

      const cleanup = (): void => {
        if (closed) return
        closed = true
        clearInterval(ping)
        unsubscribe()
      }
      reply.raw.once('close', cleanup)
      reply.raw.once('error', cleanup)
    },
  )

  /**
   * 消息历史（`GET /api/conversations/:id/messages`，P0-1-28）。
   *
   * 游标分页（`02` §四 的约定：**只有 messages 用游标**，其余列表是 offset/limit）：
   * `?beforeId=&limit=` —— 都不传就是"最新一页"。响应 `{ items, nextCursor, hasMore }`，
   * 其中 `items` 是**时间正序（旧 → 新）**、`nextCursor` 指向**更早**那一页
   * （= 本页第一条的 id）。⚠️ 这两句必须一起看，理由写在 `shared` 的
   * `messagePageResultSchema` 注释里（正序是为了与事件流的"追加"语义共用一套渲染）。
   * 断线重连的完整恢复流程是 `/active`（拿进度）→ 本端点（补齐消息），见 §5.2。
   *
   * 三处刻意：
   *   · **不返回进行中的消息**：`02` §5.2 明写"历史不含进行中消息，进行中状态由 `/active` 提供"
   *     —— 半条回答只存在于那条 SSE 连接上，落库发生在 `done` 时（`chatBot.ts` 的收尾）。
   *   · **`content` 原样透出**（不过 `messageContentSchema`）：`tool_calls`（P0-2）与
   *     `attachments`（P1）将来要能随历史一起还原（`01` §3.4「完整还原」），
   *     用写入端的 schema 过滤会把它们**静默**剥掉。
   *   · **不查 `status`**：`FINISHED`（Agent 被软删 ⇒ 会话转只读**保留**）的历史照样看得见。
   */
  app.get<{ Params: ConversationIdParams; Querystring: ListMessagesQuery }>(
    '/api/conversations/:id/messages',
    {
      preHandler: app.requireAuth,
      schema: { params: conversationIdParamsSchema, querystring: listMessagesQuerySchema },
    },
    async (request) => ok(await listMessages(request.params.id, request.query, viewerOf(request))),
  )

  /**
   * 从会话抽取 Skill 草稿（`POST /api/conversations/:id/skills/extract`，P1-24c-2）。
   *
   * 判据全在服务层（`skillExtract.service.ts` 文件头 ①）：**只有会话所有者**能抽
   * （`userId` 在 where 里 ⇒ ADMIN 也没有"导出他人会话"的口子）；不是你的 / 不存在 ⇒ 同一个 404。
   * 本版只做 SUMMARY 管线；返回的是**草稿**，落库仍走 `POST /api/skills/from-draft`。
   */
  app.post<{ Params: ConversationIdParams; Body: SkillExtractBody | SkillRevisionExtractBody }>(
    '/api/conversations/:id/skills/extract',
    {
      preHandler: app.requireAuth,
      schema: { params: conversationIdParamsSchema, body: skillExtractRequestSchema },
    },
    async (request) => {
      const { user } = requireAuthContext(request)
      // 抽取的归属判据只看 `userId`（`role` 不参与：ADMIN 也不能抽别人的会话）
      return ok(await extractSkillFromConversation(request.params.id, request.body, { id: user.id, role: user.role }))
    },
  )

  /**
   * 「更新到哪个 Skill」的候选（`GET /api/conversations/:id/skill-targets`，P1-24c-4）。
   *
   * 判据与抽取**同一条**（只有会话所有者；不是你的 / 不存在 ⇒ 同一个 404）。响应给前端三件事：
   * 最近加载优先的候选、每个候选的影响范围（跟随最新 / 固定版本的 Agent 数）、以及**我能不能直接更新**
   * （`canUpdate=false` 的用户只能 fork 或只改本会话的 Skill —— 真正拒绝发生在发起 REVISION 抽取时）。
   */
  app.get<{ Params: ConversationIdParams }>(
    '/api/conversations/:id/skill-targets',
    { preHandler: app.requireAuth, schema: { params: conversationIdParamsSchema } },
    async (request) => {
      const { user } = requireAuthContext(request)
      return ok(await listSkillRevisionTargets(request.params.id, { id: user.id, role: user.role }))
    },
  )

  /**
   * Skill 草稿提示卡（P1-24c-4c）：`GET /api/conversations/:id/skill-notices` 拉取、
   * `POST /:noticeId` 消费（`OPEN` / `DISMISS`）。
   *
   * 判据与抽取**同一条**（只有会话所有者；不是你的 / 不存在 ⇒ 同一个 404）。`GET` **不消费**
   * —— 前端按 `id` 去重（打开页面 / 重连会重复拉到）；只有 `POST` 移除。
   */
  app.get<{ Params: ConversationIdParams }>(
    '/api/conversations/:id/skill-notices',
    { preHandler: app.requireAuth, schema: { params: conversationIdParamsSchema } },
    async (request) => {
      const { user } = requireAuthContext(request)
      return ok({ items: await listSkillDraftNotices(request.params.id, { id: user.id }) })
    },
  )

  app.post<{ Params: { id: string; noticeId: string }; Body: SkillDraftNoticeActionBody }>(
    '/api/conversations/:id/skill-notices/:noticeId',
    {
      preHandler: app.requireAuth,
      schema: { params: skillDraftNoticeParamsSchema, body: skillDraftNoticeActionBodySchema },
    },
    async (request) => {
      const { user } = requireAuthContext(request)
      return ok(
        skillDraftNoticeActionResultSchema.parse(
          await consumeSkillDraftNotice({
            conversationId: request.params.id,
            noticeId: request.params.noticeId,
            action: request.body.action,
            viewer: { id: user.id },
          }),
        ),
      )
    },
  )

  /**
   * 会话级 Skill 覆写（P1-24c-4b；`子方案/Skill能力.md` §5.16.7）。
   *
   * 全部端点只有**会话发起者**能访问（`conversation.userId === viewer.id`，ADMIN 也 404）；
   * 目标 Skill 必须在本会话 Agent 的绑定集合内；`storageKey` 只由服务端生成。
   *
   * · `POST   /api/conversations/:id/skill-overrides`        —— 保存草稿（只收 `draftId`）
   * · `GET    /api/conversations/:id/skill-overrides`        —— 列表（会话设置面板）
   * · `GET    /api/conversations/:id/skill-overrides/:id`    —— 详情（含文件清单）
   * · `PUT    /api/conversations/:id/skill-overrides/:id`    —— 替换（`expectedRevision` CAS）
   * · `DELETE /api/conversations/:id/skill-overrides/:id`    —— 放弃（回退上游）
   * · `POST   /api/conversations/:id/skill-overrides/:id/rebased` —— 按当前上游重建草稿
 * · `POST   /api/conversations/:id/skill-overrides/:id/promote` —— 另存为我的 Skill（P1-24c-5）
 * · `POST   /api/conversations/:id/skill-overrides/:id/proposal-draft` —— 直接提交更新建议（不 fork）
   *
   * ⚠️ `promote` 是覆写的**唯一出口**：服务端先 fork、再删覆写；删失败保留覆写（回 `overrideDeleted=false`），
   *    不会出现"两边都没有"（`子方案/Skill能力.md` §5.16.7）。
   */
  app.post<{ Params: ConversationIdParams; Body: CreateConversationSkillOverrideBody }>(
    '/api/conversations/:id/skill-overrides',
    {
      preHandler: app.requireAuth,
      schema: { params: conversationIdParamsSchema, body: createConversationSkillOverrideBodySchema },
    },
    async (request) => {
      const { user } = requireAuthContext(request)
      return ok(await createConversationSkillOverride(request.params.id, request.body.draftId, { id: user.id, role: user.role }))
    },
  )

  app.get<{ Params: ConversationIdParams }>(
    '/api/conversations/:id/skill-overrides',
    { preHandler: app.requireAuth, schema: { params: conversationIdParamsSchema } },
    async (request) => {
      const { user } = requireAuthContext(request)
      return ok(await listConversationSkillOverrides(request.params.id, { id: user.id, role: user.role }))
    },
  )

  app.get<{ Params: { id: string; overrideId: string } }>(
    '/api/conversations/:id/skill-overrides/:overrideId',
    { preHandler: app.requireAuth, schema: { params: conversationSkillOverrideParamsSchema } },
    async (request) => {
      const { user } = requireAuthContext(request)
      return ok(
        await getConversationSkillOverride(request.params.id, request.params.overrideId, { id: user.id, role: user.role }),
      )
    },
  )

  app.put<{ Params: { id: string; overrideId: string }; Body: ReplaceConversationSkillOverrideBody }>(
    '/api/conversations/:id/skill-overrides/:overrideId',
    {
      preHandler: app.requireAuth,
      schema: { params: conversationSkillOverrideParamsSchema, body: replaceConversationSkillOverrideBodySchema },
    },
    async (request) => {
      const { user } = requireAuthContext(request)
      return ok(
        await replaceConversationSkillOverride(
          request.params.id,
          request.params.overrideId,
          { draftId: request.body.draftId, expectedRevision: request.body.expectedRevision },
          { id: user.id, role: user.role },
        ),
      )
    },
  )

  app.delete<{ Params: { id: string; overrideId: string } }>(
    '/api/conversations/:id/skill-overrides/:overrideId',
    { preHandler: app.requireAuth, schema: { params: conversationSkillOverrideParamsSchema } },
    async (request) => {
      const { user } = requireAuthContext(request)
      return ok(await deleteConversationSkillOverride(request.params.id, request.params.overrideId, { id: user.id, role: user.role }))
    },
  )

  app.post<{ Params: { id: string; overrideId: string }; Body: RebaseConversationSkillOverrideBody }>(
    '/api/conversations/:id/skill-overrides/:overrideId/rebased',
    {
      preHandler: app.requireAuth,
      schema: { params: conversationSkillOverrideParamsSchema, body: rebaseConversationSkillOverrideBodySchema },
    },
    async (request) => {
      const { user } = requireAuthContext(request)
      return ok(
        await rebaseConversationSkillOverride(
          request.params.id,
          request.params.overrideId,
          { expectedRevision: request.body.expectedRevision },
          { id: user.id, role: user.role },
        ),
      )
    },
  )

  /**
   * 另存为我的 Skill（`POST .../promote`，P1-24c-5）。
   *
   * 把当前覆写落成自己的独立 Skill（`parentSkillId` 指向上游、`parentVersion=basedOnVersion`），
   * **先 fork 成功、再删覆写**；删除失败只回 `overrideDeleted=false`（覆写仍在，可稍后放弃）。
   */
  app.post<{ Params: { id: string; overrideId: string } }>(
    '/api/conversations/:id/skill-overrides/:overrideId/promote',
    { preHandler: app.requireAuth, schema: { params: conversationSkillOverrideParamsSchema } },
    async (request) => {
      const { user } = requireAuthContext(request)
      return ok(
        await promoteConversationSkillOverride(request.params.id, request.params.overrideId, {
          id: user.id,
          role: user.role,
        }),
      )
    },
  )

  /**
   * 从覆写直接建更新建议草稿（`POST .../proposal-draft`）。
   *
   * 非所属人不 fork 也能提建议：内容就是这条覆写（已确认过脱敏），`baseVersion = basedOnVersion`。
   */
  app.post<{ Params: { id: string; overrideId: string } }>(
    '/api/conversations/:id/skill-overrides/:overrideId/proposal-draft',
    { preHandler: app.requireAuth, schema: { params: conversationSkillOverrideParamsSchema } },
    async (request) => {
      const { user } = requireAuthContext(request)
      return ok(
        await createProposalDraftFromOverride(request.params.id, request.params.overrideId, {
          id: user.id,
          role: user.role,
        }),
      )
    },
  )

  /**
   * 发起对话（SSE；`02` §五 全文 + §5.2）。**本仓第二个不返回 JSON 信封的端点**（第一个是文档下载）。
   *
   * ── 两类失败、两个出口（`shared/src/sse.ts` 文件头 ③ 的完整理由）──
   * **前置失败走统一 JSON 信封** —— 它们的**主语是"这个请求/目标"**，与"这一轮流"无关：
   *   ① 未登录 401 / body 非法 400 —— `preHandler` 与路由级 schema 拦下；
   *   ② 会话不存在或不是我的 → 404；
   *   ③ 会话只读（Agent 被软删）→ 409、绑定模型不可用 → 409 / 424。
   * ⚠️ **会话互斥冲突（同会话已有流在跑）走 `error{code:CONFLICT}` 事件**，不是信封 ——
   *    它的**主语是"这一轮生成"**：客户端已经发起了对话，被拒的是这一次生成。`02` §4.5/§5.2、
   *    `03` §五（配了"消息流内错误卡"）、`06` 的验收原文**四处**都写的是流内 `error`
   *    ⇒ 前端按单一渲染路径在对话区收口。实现落在 `orchestrator/sse.ts#writeSseErrorReply`。
   * 成功则 `200 text/event-stream`：之后的一切（含流内故障）都走事件（`done` / `error`）。
   *
   * ⚠️ **handler 里不能 `await` 完之后再 `return` 任何值**：`streamChatReply` 内部已 `hijack`，
   * 响应归它管（Fastify 的 `reply.sent` 因此恒为 true，不会再碰这个响应）。
   *
   * ⚠️ 本段原有一句"本批的流是空流（编排循环属 P0-1-27）"—— **P0-1-27 已兑现**（真编排循环），
   * 且 **P0-3-6 起按 `agent.type` 分流**：`CHATBOT` 走后端 RAG 编排（`chatBot.ts`），
   * `TASK_AGENT` 走沙箱里的 pi 引擎（`taskAgent.ts`）。分流点**只在**
   * `orchestrator/index.ts#resolveChatProducer(agentType)`，本 handler 连"有几种链路"都不需要知道。
   */
  app.post<{ Params: ConversationIdParams; Body: ChatRequestBody }>(
    '/api/conversations/:id/chat',
    {
      preHandler: app.requireAuth,
      schema: { params: conversationIdParamsSchema, body: chatRequestBodySchema },
    },
    async (request, reply) => {
      // 前置闸门（404 / 只读 409 / 424）在加锁与 hijack **之前**跑完，它们走 JSON 信封；
      // 会话互斥的 CONFLICT 由 `streamChatReply` 内部以 `error` 事件收尾（见上面的分界说明）
      // 本轮指定模型（模型池特性）由请求体透传：省略则走该会话智能体的默认模型
      const sendable = await assertConversationSendable(
        request.params.id,
        viewerOf(request),
        request.body.modelId,
        // 附件（P1-4）：闸门内完成归属校验 + 取对象 + 图片 base64 / 文本解析；
        // 失败走前置信封（404/409/400），在写出任何 SSE 帧之前
        request.body.attachmentFileIds,
        // P1-27b：本轮思考档位（聊天框控件）；闸门按本轮选中模型校验 "OFF 或支持档位"
        request.body.reasoningEffort,
      )
      await streamChatReply({
        reply,
        conversationId: sendable.conversationId,
        agentId: sendable.agentId,
        // `content` 已由路由级 schema（`chatRequestBodySchema`）trim 过；它**同时**是
        // 检索的 query 与落库时用户消息的正文（P0-1-27 的编排循环两处都要用）
        content: request.body.content,
        // 已解析的附件（P1-4）——转交编排层拼报文 + 随用户消息落库
        attachments: sendable.attachments,
        target: sendable.target,
        // P1-27b：把本轮档位带进流（ChatBot 转成上游协议参数）
        ...(sendable.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: sendable.reasoningEffort }),
        // ⚠️ 判据来自闸门（= 库里的 `agents.type`），**不是请求体** —— 见 `ChatSendContext#agentType`
        producer: resolveChatProducer(sendable.agentType),
        // P1-26d：共享（项目）工作区要先抢 `workspace.run:{workspaceId}`（顺序：工作区锁 → 会话锁）
        ...(sendable.sharedWorkspaceId === undefined
          ? {}
          : { workspaceRun: { workspaceId: sendable.sharedWorkspaceId } }),
      })
    },
  )

  /**
   * 重新生成（`01` §3.4 / 决策 27；**P1-3**）。**SSE**，与 `/chat` 同族。
   *
   * 需求："重跑最后一轮用户消息，替换原回答，原回答丢弃，不产生重复消息"。
   * 落地形态 = **撤掉上一轮 + 重跑同一段正文**，两件事在**同一次请求里**完成：
   *   ① 闸门 `assertConversationRegenerable` 解出这一轮该用的模型与**被重跑的正文**
   *      （正文取自库里最后一条 USER 消息，不收请求体）；
   *   ② 走**同一条 SSE 出口** `streamChatReply`，只是在拿到会话互斥锁之后、开流之前多一步
   *      `onLockAcquired`：调用**既有的** `recallLastRound` 撤掉上一轮（消息 + 产物）。
   *
   * 三处刻意：
   *   · **复用 `recallLastRound`**（2026-09-29 的"撤回/修改重发"地基）：产物行 + S3 对象一并删、
   *     空会话时把标题/活跃时间重置回 `null` —— 这些口径**已经在一处**，重新生成不该有第二份；
   *   · **撤回动作在锁之后**（`onLockAcquired`）：不拿锁就删，会删掉另一条正在跑的流的历史；
   *   · **不新增 SSE 事件**：重新生成跑的是同一条 `/chat` 链路，前端读到的仍是那 11 个事件，
   *     故"单一渲染路径"不受影响（需求要的"替换"由前端把上一轮暂时收起呈现，见 `03`）。
   *
   * ⚠️ 与 `/chat` 一样，**并发冲突走流内 `error{code:CONFLICT}`**（闸门在加锁之前，占位失败的
   * 420/409/424 走 JSON 信封）—— 分界线仍是"主语"（`shared/src/sse.ts` 文件头 ③）。
   */
  app.post<{ Params: ConversationIdParams; Body: RegenerateConversationBody }>(
    '/api/conversations/:id/regenerate',
    {
      preHandler: app.requireAuth,
      schema: { params: conversationIdParamsSchema, body: regenerateConversationBodySchema },
    },
    async (request, reply) => {
      const viewer = viewerOf(request)
      const regenerable = await assertConversationRegenerable(
        request.params.id,
        viewer,
        request.body.modelId,
        request.body.reasoningEffort,
      )
      await streamChatReply({
        reply,
        conversationId: regenerable.conversationId,
        agentId: regenerable.agentId,
        // 正文来自库里最后一条用户消息（闸门读出来的），**不是请求体** —— 见 `RegenerateContext`
        content: regenerable.content,
        target: regenerable.target,
        ...(regenerable.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: regenerable.reasoningEffort }),
        producer: resolveChatProducer(regenerable.agentType),
        // P1-26d：共享（项目）工作区要先抢 `workspace.run:{workspaceId}`（顺序：工作区锁 → 会话锁）
        ...(regenerable.sharedWorkspaceId === undefined
          ? {}
          : { workspaceRun: { workspaceId: regenerable.sharedWorkspaceId } }),
        // ★ 锁已就绪 ⇒ 撤掉上一轮（在锁之后删才安全，见 `StreamChatReplyInput#onLockAcquired`）
        onLockAcquired: async () => {
          await recallLastRound(regenerable.conversationId, viewer)
        },
      })
    },
  )

  /**
   * 停止生成（`02` §5.2：写 `chat.stop:{id}`，TTL 60s，编排循环在可中断点检查）。
   *
   * **幂等**，两种结果都是 200：`signaled:true` = 有一个正在跑的流收到了信号；
   * `signaled:false` = 当前没有在生成的回答（`03` §4.1 的停止按钮只在流中出现，
   * 但"流刚好结束"的竞态必然存在 —— 把它做成 4xx 只会让用户看到一个没有信息量的报错）。
   *
   * 判据复用 P0-1-25 的 `/active` 读侧（**顺带完成"这不是我的会话就 404"**）：
   * 先看 `streaming`，真的有流才写键。顺序反了（先写再判）会在"流刚结束"时留下一个
   * **没人消费的停止键**，它会在 60s 内让用户的下一条消息**秒停**（见 `infra/redis.ts` 的
   * `CHAT_STOP_TTL_SEC`）。
   *
   * 刻意**不按会话类型分流**（`02` §4.5 的表里写着"停流 / 停流+回收沙箱"，P0-3-8 已定案
   * **分流点不在本路由**）：本端点只负责**写那一个信号键**，被停止的那条流怎么收尾是它
   * 自己的事 —— TaskAgent 一侧由 `bridge.ts#runTurn` 的 abort 监听把信号翻成引擎的
   * `abort` 命令（+ 15s 宽限等 `agent_settled`），随后在 `taskAgent.ts` 收尾里、
   * **产物收集与落库之后**，回收容器与具名卷。若在这里直接回收，杀掉的是一个还没收完
   * 产物的容器（顺序即正确性）—— 所以"分流"落在编排层收尾，路由对两种会话类型同形。
   */
  app.post<{ Params: ConversationIdParams }>(
    '/api/conversations/:id/stop',
    { preHandler: app.requireAuth, schema: { params: conversationIdParamsSchema } },
    async (request) => {
      const active = await getConversationActive(request.params.id, viewerOf(request))
      if (!active.streaming) return ok({ id: request.params.id, signaled: false })
      return ok({ id: request.params.id, signaled: await signalStop(request.params.id) })
    },
  )

  /**
   * 中途插话（`POST /api/conversations/:id/steer`，**P1-9 · P4 · R1**）。
   *
   * 向**运行中**的 agent 插一句话（典型："用户改了 X，请重读"）—— 用户侧是输入区的「边跑边插话」，
   * 服务端把它写进 `chat.steer:{id}`（列表），由那条流轮询取出、投给引擎的 `steer` 命令
   * （**助手 turn 边界**投递，见 `子方案` §十五 pin `0.87.1` 复核）。
   *
   * 判据与 `/stop` **同款**（先读 `/active`，顺带完成"这不是我的会话就 404"；再写信号）：
   *   · `accepted:false` = 当前没有在跑的流 —— **不是错误**（"流刚好结束"的竞态必然存在，
   *     做成 4xx 只会让用户看到一条没有信息量的报错）；
   *   · `accepted:true` = 这条插话确实写给了一个正在跑的流。
   *
   * ★ **P1-20 起两种会话都消费插话**：TaskAgent 投给沙箱 pi 引擎（bridge `steer` 命令）；
   * ChatBot 由 producer 注册 steer 监听器，在**下一次上游调用前**注入（见 `chatBot.ts`）。
   * 出口层还会回发一帧 `steer` ⇒ 界面看得到这条插话（用户反馈："看不到，像丢消息"）。
   */
  app.post<{ Params: ConversationIdParams; Body: SteerConversationBody }>(
    '/api/conversations/:id/steer',
    {
      preHandler: app.requireAuth,
      schema: { params: conversationIdParamsSchema, body: steerConversationBodySchema },
    },
    async (request) => {
      const active = await getConversationActive(request.params.id, viewerOf(request))
      if (!active.streaming) return ok({ id: request.params.id, accepted: false, steerId: null })
      const result = await signalSteer(request.params.id, request.body.message)
      return ok({ id: request.params.id, accepted: result.accepted, steerId: result.steerId })
    },
  )

  /**
   * 撤回一条中途插话（`POST /api/conversations/:id/steer/cancel`，**2026-10-21**）。
   *
   * 用户侧是插话气泡上的「取回编辑」：只在**还没被模型读走**时提供（前端据 `steer_queue`
   * 快照判断）。服务端尽力撤回：
   *   · 还没被通道取走 ⇒ 从 Redis 列表里精确删掉这一条（`scope:'one'`）；
   *   · 已交给引擎、还在队列里 ⇒ 清空引擎插话队列（`scope:'all'`，同轮其他未投递插话一并作废）；
   *   · 流已结束 / 已被模型读走 ⇒ `cancelled:false`（**不是错误**，与 `/steer` 的幂等口径一致）。
   *
   * ⚠️ 与 `/steer` 同样的判据顺序（先读 `/active`，顺带完成"这不是我的会话就 404"）。
   */
  app.post<{ Params: ConversationIdParams; Body: SteerCancelBody }>(
    '/api/conversations/:id/steer/cancel',
    {
      preHandler: app.requireAuth,
      schema: { params: conversationIdParamsSchema, body: steerCancelBodySchema },
    },
    async (request) => {
      const active = await getConversationActive(request.params.id, viewerOf(request))
      if (!active.streaming) {
        return ok({ id: request.params.id, cancelled: false, scope: 'one' as const })
      }
      const scope = await signalSteerCancel(request.params.id, request.body.id)
      if (scope === null) {
        return ok({ id: request.params.id, cancelled: false, scope: 'one' as const })
      }
      return ok({ id: request.params.id, cancelled: true, scope })
    },
  )

  /**
   * 确认 / 取消一次挂起中的确认（`02` §4.5 的第九条路由；P0-2-10，`docs/02` §9.10）。
   *
   * 它是 `confirm` 事件的**唯一应答口**：流在"危险工具 / 服务端 elicitation"处挂起
   * （`orchestrator/sse.ts#awaitConfirm`）等待本端点的答案，上限 `MCP_CONFIRM_TIMEOUT_SEC`
   * （默认 120s），超时按取消处理（`02` §5.2）。
   *
   * ── 判据只有一条：**有没有人在等这个 `confirmId`** ──
   * 与 `/stop` 同款：先读 `/active`（**顺带完成"这不是我的会话就 404"**，判据是
   * `services/conversation.service.ts` 文件头 ① 那一条，本处**不另起一套**），
   * 再把 `pendingConfirmId` 原样交给 `answerConfirm` 按 id 匹配。
   *
   * 刻意**不**在这里分"会话只读（Agent 被软删）"那一支（`06` P0-2-10 门槛 4 的原文写了 409）：
   * 只读会话**必定**没有活跃流 ⇒ `pendingConfirmId === null` ⇒ 走"幂等忽略"、结论一模一样；
   * 而单开那一支会让"Agent 在流中途被软删、用户正在看确认卡"这一路误报 409
   * （那时流还在跑、这次确认**是**有效的）。完整推理见 `orchestrator/sse.ts#answerConfirm`。
   *
   * ⚠️ **顺序：先读 `/active`、再写信号**（与 `/stop` 同一条纪律）。反了会在"确认刚好超时"
   * 时往一个没人消费的槽位写一条应答；它虽然会被下一次 `awaitConfirm` 的清理点抹掉，
   * 但那 60s 里 Redis 里躺着一个查不明白的键。
   *
   * 三种结局都是 200（**幂等**）：`applied:true` = 有一个等待中的流收到了这个答案；
   * `applied:false` = 没有人在等（已超时/已取消/这一轮早结束了/`confirmId` 是上一轮的迟到点击
   * —— 见 `shared#confirmConversationResultSchema`）。做成 4xx 只会让用户看到一个
   * 没有信息量的报错，而**重复点击**必然发生（用户看到卡片没消失就会再点一次）。
   */
  app.post<{ Params: ConversationIdParams; Body: ConfirmRequestBody }>(
    '/api/conversations/:id/confirm',
    {
      preHandler: app.requireAuth,
      schema: { params: conversationIdParamsSchema, body: confirmRequestBodySchema },
    },
    async (request) => {
      const active = await getConversationActive(request.params.id, viewerOf(request))
      return ok(
        await answerConfirm(request.params.id, request.body, active.pendingConfirmId),
      )
    },
  )

  /**
   * 打开 / 关闭**会话级自动审批**。
   *
   * 打开后本会话内所有危险工具（以及服务端 elicitation）都不再弹确认卡，由
   * `orchestrator/sse.ts#awaitConfirm` 直接按"确认"放行 —— 面向"一个场景里要连续调很多次
   * MCP、不想逐次点确认"的用法。
   *
   * 判据复用 `/active` 读侧（**顺带完成"这不是我的会话就 404"**，与 `/stop` / `/confirm` 同款，
   * 不另起一套所有权判定）。写失败**向上抛**（500）：用户点了"打开"，我们却回"已打开"而键没写进去
   * 是不可接受的（一次会放行破坏性操作的模式被静默地认为生效了）。
   *
   * ⚠️ 开关是**运行时、会话级**的（Redis，不落库、不参与 `/active` 快照），
   * 当前值随 `/active` 一并回带（`conversationActiveSchema.autoApprove`）。
   */
  app.post<{ Params: ConversationIdParams; Body: SetConversationAutoApproveBody }>(
    '/api/conversations/:id/auto-approve',
    {
      preHandler: app.requireAuth,
      schema: { params: conversationIdParamsSchema, body: setConversationAutoApproveBodySchema },
    },
    async (request) => {
      // 先过所有权（不是我的会话 ⇒ 404），再写开关 —— 顺序与 `/confirm` 一致
      await getConversationActive(request.params.id, viewerOf(request))
      await setAutoApprove(request.params.id, request.body.enabled)
      return ok({ id: request.params.id, autoApprove: request.body.enabled })
    },
  )

  /**
   * 打开 / 关闭**会话级 Code 模式**（P1-9 · P3）。
   *
   * 打开后本会话的工作区走"人机共享可编辑"形态：派活创建沙箱时给容器注入
   * `DOUBULEA_WORKSPACE_MEDIATION=1`（`sandbox/manager.ts`），pi 的 `read`/`write`/`edit`
   * 走版本中介（P2）；人与 agent 编辑同一批字节（P0 的 bind mount）。
   *
   * ⚠️ 与 `auto-approve` 的差别：本开关是**持久列**（`conversations.code_mode`），不是 Redis ——
   * 沙箱创建时要读到它。归属判据在服务层 `where`（不是我的会话 ⇒ 404）。
   */
  app.post<{ Params: ConversationIdParams; Body: SetConversationCodeModeBody }>(
    '/api/conversations/:id/code-mode',
    {
      preHandler: app.requireAuth,
      schema: { params: conversationIdParamsSchema, body: setConversationCodeModeBodySchema },
    },
    async (request) => {
      const codeMode = await setConversationCodeMode(request.params.id, viewerOf(request), request.body.enabled)
      // v2 的工作区钉机值是 hostId —— 由首次 `/workspace` 触达（`ensureWorkspace`）钉到具体 host；
      // 这里不再写控制面 id（那会让读 / 删找不到 host）。
      return ok({ id: request.params.id, codeMode })
    },
  )

  /**
   * `POST /api/conversations/:id/runtime` —— 设置**会话运行时**（P1-17a；`子方案` §五之二 2 · 方案 B）。
   *
   * 运行时是一个**持久列**（`conversations.runtime`）：派活建容器时按它选运行时镜像
   * （后端从本机镜像**探测**得到，见 `sandbox/runtimeImages.ts` 与 `GET /api/sandbox/runtimes`）。
   * ★ P1-25c-3：**落库前先判就绪** —— 该变体没有可用 digest / 镜像 ⇒ `409` +
   *   `data.code=RUNTIME_NOT_READY`，**不把未构建的运行时写进会话**（否则错误会推迟到首轮 `/chat`，
   *   且旧代码会静默回退 `SANDBOX_IMAGE`）。前端（c-4）应先走 `POST /runtimes/build`。
   * ⚠️ 本端点**不主动回收容器** —— 下次派活时 `ensureSandbox` 按 `doubulea.runtime` 标签比对，
   * 不一致就回收重建（改运行时不必停机，也不会有一个"半新半旧"的容器）。
   */
  app.post<{ Params: ConversationIdParams; Body: SetConversationRuntimeBody }>(
    '/api/conversations/:id/runtime',
    {
      preHandler: app.requireAuth,
      schema: { params: conversationIdParamsSchema, body: setConversationRuntimeBodySchema },
    },
    async (request) => {
      const viewer = viewerOf(request)
      // 归属先于就绪判据：不是我的会话仍回 404，不因为"运行时未就绪"暴露它的存在。
      await assertConversationOwner(request.params.id, viewer)
      const readiness = await sandboxRuntimeReadiness(request.body.runtime)
      if (!readiness.ok) {
        throw AppError.conflict(appMsg('app.m357', { p0: readiness.variant }), { code: SANDBOX_RUNTIME_NOT_READY })
      }
      const runtime = await setConversationRuntime(request.params.id, viewer, request.body.runtime)
      return ok({ id: request.params.id, runtime })
    },
  )

  /**
   * `POST /api/conversations/:id/instance` —— **用户点名**会话跑在哪台实例（P1-14 多机 · 落点控制）。
   *
   * 三条刻意规则：
   *   ① **只点名、不迁移**：目录（`sandbox:owner:*`）已指向别的实例时**拒绝**（409），因为容器与
   *      Code 工作区字节都在原机上；换机要原实例回收后再来（自动迁移不在本批）。
   *   ② **校验在线 + 能力**：目标实例必须在在线注册表里；会话当前 `runtime` 必须在那台的
   *      `runtimes` 里，或那台 `canBuild=true`（可以先构建）。**能力未知**（老注册值没上报）按"未知"
   *      处理 —— 不拦（否则老实例永远选不了），但要由前端提示。
   *   ③ `instanceId: null` = 交还自动落点：按 `runtime`（缺省 = 会话当前运行时）挑一台具备它的实例；
   *      **原 owner 仍满足 ⇒ 不动目录**（`auto`），不满足 ⇒ 覆盖 owner 重选（`auto-reselected`，B 方案）。
   *      ⚠️ 覆盖只换目录，**不跨机清理**原实例的容器/工作区（那是原机自己的回收职责）。
   *
   * 网关不需要改：粘性命中永远优先，用户点名的实例就是目录里的 owner。
   */
  /**
   * `GET /api/conversations/:id/instance` —— 这条会话**此刻**落在哪台实例（P1-14 · 落点对齐）。
   *
   * 只读目录（`sandbox:owner:*`）+ 一次注册表查询：前端用它把选择器对齐到**实际落点**，
   * 而不是"我点过谁"。新会话的首轮落点是网关选的，没有这个端点就只能靠猜。
   * ⚠️ 不写目录、不挑实例：`instanceId: null` 如实表示"还没钉机"。
   */
  app.get<{ Params: ConversationIdParams }>(
    '/api/conversations/:id/instance',
    { preHandler: app.requireAuth, schema: { params: conversationIdParamsSchema } },
    async (request) => {
      // 先按 viewer 校验会话归属（不存在 ⇒ 404，与其它端点一致）
      await getConversationRuntimeForViewer(request.params.id, viewerOf(request))
      // 目录不可读（Redis 抖动）⇒ 与网关同一口径：当作"没有 owner"（`gateway.ts#resolveOwnerSafely`），
      // 不能因为这层只读探测把页面打成 5xx。
      const owner = await readSandboxOwner(request.params.id).catch(() => undefined)
      let ready: boolean | null = null
      if (owner !== undefined) {
        const found = (await readOnlineInstances()).find((item) => item.instanceId === owner)
        ready = found?.ready ?? null
      }
      return ok(getConversationInstanceResultSchema.parse({ id: request.params.id, instanceId: owner ?? null, ready }))
    },
  )

  app.post<{ Params: ConversationIdParams; Body: SetConversationInstanceBody }>(
    '/api/conversations/:id/instance',
    {
      preHandler: app.requireAuth,
      schema: { params: conversationIdParamsSchema, body: setConversationInstanceBodySchema },
    },
    async (request) => {
      const conversation = await getConversationRuntimeForViewer(request.params.id, viewerOf(request))
      // ① 交还自动（P1-14 × P1-17a）：按 `runtime` 挑一台**具备该环境（否则能构建）**的实例；
      //    原 owner 仍满足 ⇒ 不动目录（`auto`）；不满足 ⇒ 重选并覆盖（`auto-reselected`，B 方案）。
      if (request.body.instanceId === null) {
        const wanted = request.body.runtime === undefined ? conversation.runtime : request.body.runtime
        const online = await readOnlineInstances()
        const current = await readSandboxOwner(request.params.id)
        const candidates = pickInstancesForRuntime(online, wanted)
        if (candidates.length === 0) {
          throw AppError.conflict(
            wanted === ''
              ? appMsg('app.m281')
              : appMsg('app.m282', { p0: wanted }),
          )
        }
        // 原 owner 仍满足 ⇒ 不动（"自动"不代表"每次重挑"）
        if (current !== undefined && candidates.some((item) => item.instanceId === current)) {
          return ok({ id: request.params.id, instanceId: current, action: 'auto', hint: null })
        }
        // 按 P2C 挑较空闲的一台（与网关同一套判据；单台/无负载 ⇒ 就是它）
        const picked = pickLeastBusy(candidates)
        const pinned = await pinSandboxOwner(request.params.id, picked.instanceId, {
          allowReselect: current !== undefined,
        })
        if (pinned.status === 'conflict') {
          throw AppError.conflict(appMsg('app.m092', { p0: pinned.current }))
        }
        return ok({
          id: request.params.id,
          instanceId: picked.instanceId,
          action: pinned.status === 'reselected' ? 'auto-reselected' : 'auto',
          hint:
            pinned.status === 'reselected'
              ? `原实例 ${current ?? ''} 不具备「${wanted === '' ? '空环境' : wanted}」⇒ 已自动改到实例 ${picked.instanceId}`
              : null,
        })
      }
      const target = request.body.instanceId

      // ② 目标必须在线（读的是**此刻**的注册表，与网关自动发现同一份判据）
      const online = await readOnlineInstances()
      const found = online.find((item) => item.instanceId === target)
      if (found === undefined) {
        throw AppError.conflict(appMsg('app.m093', { p0: target }))
      }
      // ★ 明确的未就绪（节点自检没过）⇒ 现在就拒绝：选它在选择器里本就不该出现，
      //   网关也不给它派活（`router/gateway.ts`），先写目录只会在首轮派活时失败。
      if (found.ready === false) {
        throw AppError.conflict(appMsg('app.m094', { p0: target }))
      }
      // ③ 能力校验：有该运行时镜像，或那台可以构建；能力未知（未上报）不拦截，交给前端提示
      const runtime = conversation.runtime
      if (runtime !== '' && found.runtimes !== undefined && !found.runtimes.includes(runtime) && found.canBuild !== true) {
        throw AppError.conflict(appMsg('app.m095', { p0: target, p1: runtime }),
        )
      }

      const pinned = await pinSandboxOwner(request.params.id, target)
      if (pinned.status === 'conflict') {
        throw AppError.conflict(appMsg('app.m096', { p0: pinned.current, p1: target }),
        )
      }
      return ok({
        id: request.params.id,
        instanceId: target,
        action: pinned.status === 'written' ? 'pinned' : 'already',
      })
    },
  )
}

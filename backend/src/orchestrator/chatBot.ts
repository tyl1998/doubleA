/**
 * ChatBot 编排循环（P0-1-27；`docs/02-后端设计.md` §六）
 *
 * ```
 * 入口：POST /chat（已建会话，type=CHATBOT）
 *  1. 并发闸：信号量（上限 50），满则 error{code: BUSY}
 *  2. 组装上下文：system = agent.system_prompt +（绑库时）能力说明 + 引用规则 + 可用知识库清单；
 *     history = 最近 20 轮；user = content（⚠️ **无前置检索**：知识库走工具式，见 `knowledge_search`）
 *  3. LLM 流式调用 → delta / thinking 透传
 *  4. 工具循环（MCP）→ 已落地（P0-2-8 起；危险工具先过确认 ⇒ P0-2-10）
 *  5. 收尾：按**回答里真正引用的文档**发 `citations`（产品反馈 2026-09-30）→ `done` + 落库 + usage 透传
 * ```
 *
 * ─────────────────────────────────────────────────────────────────────
 * 本文件在整条链路里的位置
 * ─────────────────────────────────────────────────────────────────────
 * `routes/conversations.ts` →（前置闸门 `assertConversationSendable`）→ `orchestrator/sse.ts`
 * （通道：帧 / 互斥锁 / 停止 / 心跳）→ **本文件**（生产帧）→ `llm/client.ts`（传输层）。
 * 它由 `orchestrator/index.ts#resolveChatProducer()` 单点接回 —— 路由一行都不用改（P0-1-26 的接回点）。
 * 纯逻辑（system prompt / 检索块拼装 / 历史截断 / 落库形态）在 `chatContext.ts`（可进无依赖档），
 * 并发闸在 `semaphore.ts`（同上），本文件只留"必须碰 DB / 上游 / 日志"的那一半。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 三条本批的契约判断（都不是"顺手这么写"）
 * ─────────────────────────────────────────────────────────────────────
 * ① **中断（用户停止）也要落库**：`01` 决策 15「停止即中断，**已生成内容保留**」——
 *    保留的前提是"落库"，否则用户看到的是"我停了一下，问题没了"。
 *    **2026-12-10 起客户端刷新/关页不再中断本轮**（sse.ts 只 `detachClient`、后台继续跑），
 *    所以"半条回答只存在于旧连接上"的那种断线路径不再发生；真断线（网络瞬断）的恢复仍是
 *    `/active` 拿进度 + 拉历史。
 *    ⚠️ **唯一的例外是锁丢了（`lock-lost`）**：那时这个会话可能已经有**另一个流**在写历史，
 *    我们再写一次就是两边往同一份历史里插消息（sse.ts 文件头 ③ 的最后一条）。
 *
 * ② **前置失败（智能体没了 / 会话没了 / 模型池不合法）不落库**：落库的单位是"**一轮问答**"，
 *    而这一轮根本没发生（一个字的回答都没有、用户看到的是流内错误卡）。
 *    留一条"只有问题、永远没有答案"的记录，会让下次刷新时用户以为自己问过但被丢了。
 *    ⚠️ 2026-09-30 起**知识库检索不再是前置步骤**（改成工具式，见 `KNOWLEDGE_USAGE_RULES`），
 *    所以"检索失败"也不再是前置失败 —— 它发生在工具循环里，按"单条工具失败"回填给模型
 *    （整轮不因此失败，见下面的内置工具分支）。
 *
 * ③ **`usage_records` 表 P1-7 起 ChatBot 也写**：
 *    表本身在 **P0-3-12** 就落地了（`schema.prisma#UsageRecord`，按月分区）—— 当时 `子方案③` §十
 *    要求 **TaskAgent** 写它（`01` 决策 20），而 ChatBot 侧的口径是 **"首版只打日志"**
 *    （`01` 决策 20「用量统计 P1 基础版」、`02` §6.2 ⑦）。**P1-7** 兑现了 P0-3-12 留的接回点：
 *    收尾时把 `usageRecord` 一起交给 `persistRoundQuietly`（与消息**同一个事务**）⇒
 *    "一行 = 一轮对话"从此对**两个编排器**都成立（报表不再只有任务型那一半数据）。
 *    本批同时保留"计量**透传**"：`done.usage` 事件给前端（前端据此在收尾行显示每轮 token）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * ④ 工具循环（P0-2-8）的三条判据
 * ─────────────────────────────────────────────────────────────────────
 * ① **"还允不允许要工具"的判据是"已执行了几轮"，不是"请求了几次"**（`06` 门槛 3 的口径）：
 *    到 `TOOL_LOOP_LIMIT` 后**当轮就把 `tools` 撤掉**，而不是等模型再多要一次工具才拒。
 *    两者的可观测结果一致（门槛 3 取证的是"假 MCP 的调用计数恰好 **10** + `done{COMPLETE}`"），
 *    但撤掉省一次明知不会执行的上游往返；而且**只有"请求里没有 `tools` 字段"才是真的禁工具**
 *    —— 只在提示里写"不许调"，模型仍可能吐一个工具名出来（那时只能收尾，见循环里那个分支）。
 * ② **工具失败 ≠ 这一轮失败**（门槛 2）：`isError` / 缺凭据 / 传输故障**全部**变成
 *    `tool_call{ERROR}` 卡 + 把错误文本回填给模型，让模型自己决定怎么说 ——
 *    这才是 `01` §3.6"失败错误可见"的正确形态（整轮失败会让用户只看到一张错误卡、
 *    拿不到任何解释）。**唯一的例外是中断**（`McpAbortError`）—— 那要真的停下来。
 * ③ **凭据的主语来自"当前会话"**（`02` §9.3 不变式）：`viewer.userId` 从 `conversations` 行
 *    **现查**（懒加载，只有真要执行工具时才查一次），不从请求体、不从路径、不顺着调用链传
 *    —— 传一次就多一个"传错人"的机会，而现查的代价只有一次主键查询。
 *
 * ─────────────────────────────────────────────────────────────────────
 * ⑤ 确认闸门（P0-2-10）的两条判据
 * ─────────────────────────────────────────────────────────────────────
 * ① **"要不要问"读 `route.dangerous`，本层不再判一次**：判定是 `mcp/risk.ts` 的纯函数，
 *    结果由 `toolSchema.ts` 算进路由表（真值表见 `02` §9.9）—— 两处判 = 迟早有一处先腐烂。
 *    挂起点**排在取凭据 / 发 `RUNNING` 卡之前**：确认的全部意义就是"发出去之前问一句"。
 * ② **"问了之后"不是二选一，是三选一**（`ConfirmDecision` = 确认 / 取消 / 超时），
 *    而**三条里的两条都通向"不执行但这一轮继续"**：取消与超时都回填一条"未执行"的工具结果
 *    （文案刻意分开，见 `chatContext.ts` 的两个常量），让模型自己解释 —— 这与 ④② 同一条形态
 *    （`01` §3.6「取消后流程可继续」）。⚠️ **中断（用户点停止）不走这条路**：那不是"确认的结局"，
 *    而是"这一轮结束了"，由 `awaitConfirm` 抛出 `ChatStoppedError` 交给收尾（见文件头 ①）。
 */

import { appMsg,
  AppError,
  DEFAULT_MESSAGE_BY_ERROR_CODE,
  MCP_CALL_TOOL_TOOL_NAME,
  MCP_LIST_TOOLS_TOOL_NAME,
  MEMORY_TOOL_SERVER_NAME,
  RECALL_MEMORY_TOOL_NAME,
  REMEMBER_TOOL_NAME,
  SEND_NOTIFICATION_TOOL_NAME,
  SKILL_CHATBOT_REQUEST_TOOL_NAMES,
  SKILL_TOOL_SERVER_NAME,
  buildSkillOpenAiTools,
  pinnedMcpToolNamesFromConfig,
  skillVersionFromConfig,
  sseStatusPayload,
  type CitationItem,
  type ErrorCode,
  type RetrievalHit,
  type SseEvent,
  type SseToolCallPayload,
  type SteerRecord,
  type ToolCallRecord,
  type ToolCallStatus,
} from '@doubulea/shared'

import { config } from '../config.js'
import { getLogger } from '../infra/logger.js'
import { getPrisma } from '../infra/prisma.js'
import { readSkillLastLoaded, writeSkillLastLoaded } from '../infra/redis.js'
import {
  LlmAbortError,
  chatStream,
  parseToolArguments,
  sumUsages,
  type ChatMessage,
  type ChatStreamSummary,
  type ChatUsage,
} from '../llm/client.js'
import {
  McpAbortError,
  type McpElicitReply,
  type McpElicitRequest,
} from '../mcp/client.js'
import { executeMcpToolCall, resolveMcpToolCatalog } from '../services/mcpCall.service.js'
import { MESSAGE_CHRONO_ORDER } from '../services/conversation.service.js'
import { buildMemoryToc, buildUserProfileBlock, getMemorySettings } from '../services/memory.service.js'
import { executeSendNotification, getNotifyTarget, notifyOpenAiTool, NOTIFY_TOOL_SERVER_NAME } from '../notify/index.js'
import {
  KNOWLEDGE_CATALOG_MAX_DOCS_PER_KB,
  KNOWLEDGE_TOOL_SERVER_NAME,
  TOOL_CONFIRM_REJECTED_OUTPUT,
  TOOL_CONFIRM_TIMEOUT_OUTPUT,
  TOOL_LOOP_LIMIT_NOTICE,
  attachmentItemsOf,
  buildAssistantToolCallsMessage,
  buildSystemPrompt,
  buildToolResultMessages,
  buildUserChatMessage,
  createToolCallTextFilter,
  failedToolNamesOf,
  failedToolNotice,
  knowledgeListTool,
  knowledgeSearchTool,
  readDocumentTool,
  selectHistoryMessages,
  stripToolCallMarkup,
  summarizeToolInput,
  toUsedCitationItems,
  toolLoopLimitUnexecutedOutput,
  toolLoopLimitUserNotice,
  truncateToolResult,
  type HistoryRow,
  type ToolOutcome,
} from './chatContext.js'
import { executeKnowledgeTool, isKnowledgeToolName, loadKnowledgeCatalog } from './knowledgeTools.js'
import {
  availableSkillEntries,
  executeSkillTool,
  isSkillTool,
  loadSkillSnapshot,
} from './skillTools.js'
import { executeSkillDraftTool, isSkillRequestTool } from './skillDraftTools.js'
import {
  detectSkillVersionChanges,
  formatSkillVersionNotice,
  skillLastLoadedUpdate,
} from './skillVersionNotice.js'
import {
  MCP_GATEWAY_TOOL_SERVER_NAME,
  callMcpToolTool,
  executeListMcpTools,
  indexCatalogSchemas,
  listMcpToolsTool,
  resolveMcpGatewayCall,
} from './mcpGatewayTools.js'
import { runMemoryExtraction } from './memoryExtract.js'
import { executeMemoryTool, executeRecallMemoryTool, recallMemoryTool, rememberTool } from './memoryTools.js'
import { chatBotSlots } from './load.js'
import { persistRoundQuietly } from './persist.js'
import {
  attachThinkingPosition,
  createToolTextOffsetTracker,
  type ToolTextOffsetTracker,
} from './toolTextOffset.js'
import {
  ChatStoppedError,
  abortReasonOf,
  readAutoApprove,
  type ChatProducer,
  type ConfirmDecision,
} from './sse.js'

// 进程级并发闸（`02` §六 第 1 步）的**唯一实例**在 `orchestrator/load.ts`：名额是"这个进程同时在跑
// 几轮生成"，每轮各造一个信号量等于没有闸门；心跳采样（P1-14 · R3）也要读同一个闸门。

/**
 * ⚠️ `abortReasonOf(signal)` 自 **P0-3-6** 起搬到了 `sse.ts`（它有了第二个调用方 ——
 * `taskAgent.ts` 的编排循环要同一个判据，而"同一口径只留一处"是硬要求）。
 * 行为逐字未变；`user` / `client` / `lock-lost` 的区别在本文件里只用得到一处：
 * **`lock-lost` 不能落库**（见文件头 ①）。
 */

/**
 * ChatBot 的编排循环（`orchestrator/index.ts` 的返回值）。
 *
 * @throws {AppError} `BUSY`(429) 并发闸满 / `NOT_FOUND`(404) 智能体已不存在
 *   （⚠️ 知识库检索自 2026-09-30 起在工具循环内完成，它的失败**不会**从这里抛出，见文件头 ②）
 * @throws {LlmAbortError} 只有"没接住的中断"才会漏出去（正常路径下中断被本函数接住并转成 `STOPPED`）
 */
/**
 * `skill:last-loaded` 的 TTL（秒）—— **与会话有效期同口径**（`子方案` §4.2："TTL 与会话保留期一致"）。
 *
 * 仓库里没有"会话保留期"这个配置（会话行不自动删除）；离它最近的是**会话有效期**
 * （`SESSION_TTL_HOURS`，默认 12h）：一个连登录态都过期了的会话，它的"上次加载版本"也没有意义了。
 * 活跃会话每写一次就续一次期，所以真实寿命由"用户最后一次读到 Skill 的时间"决定。
 */
function skillLastLoadedTtlSec(): number {
  return config.session.ttlSeconds
}

export const chatBotProducer: ChatProducer = async (input) => {
  const logger = getLogger()
  const { conversationId, agentId, content, signal } = input

  // ── ① 并发闸（不排队，见 `semaphore.ts` 文件头）──
  const release = chatBotSlots.tryAcquire()
  if (release === null) {
    logger.warn(
      { conversationId, agentId, inFlight: chatBotSlots.inFlight, limit: chatBotSlots.limit },
      'ChatBot 并发闸已满，本轮被拒（BUSY）',
    )
    throw AppError.busy(appMsg('app.m064', { p0: chatBotSlots.limit }))
  }

  /**
   * ⚠️ 注意这里**没有**"是否落库"的开关：能走到收尾分支的，都是"这一轮真的发生了"的行
   * （前置失败会把异常直接抛出去，见文件头 ②）。于是落库的判据就是控制流本身，而不是一个标志位
   * —— 标志位与"到底哪条路走到了哪里"容易对不上，而控制流不会。
   */
  let assistantText = ''
  /**
   * 本轮思考**分段**（2026-10-21）：一段 = 一次上游调用里的推理。
   * 「工具循环之后的下一次上游调用」的推理是**新的一段**（不追加到旧段）。
   */
  const thinkingSegments: { text: string; textOffset: number; seq: number }[] = []
  /**
   * 思考段号计数器（2026-10-21）：**不能**用 `thinkingSegments.length` 当段 key ——
   * 段号与 push 时机耦合时，"首段"与"新段"可能算出同一个 key，导致后一段复用前一段的内联位置
   * （前端表现为「重新推理」与工具卡换位，与 TaskAgent 的 `nextThinkingSegmentKey` 同一修法）。
   */
  let thinkingSegmentNo = 0
  /**
   * 本轮引用卡条目。
   *
   * ⚠️ **故意不在这里初始化**：它在回答结束后由 {@link toUsedCitationItems} 一次性算出
   * （判据是"回答里真的引用了哪几篇"，见 ⑤′），早于那里读它都是错的；不给初值能让
   * "在算出来之前被读到"变成编译期错误，而不是一个静默的空数组。
   */
  let citations: CitationItem[]
  /**
   * 本轮的**工具调用记录**（P0-2-8）。
   *
   * 放在外层（而不是循环里）是因为它要活到收尾：落库时它是助手消息的 `content.tool_calls`
   * —— **工具调用也是"这一轮发生的事"**，中断/故障照样落库（同下面那条 `assistantText`）。
   */
  const toolRecords: ToolCallRecord[] = []

  /**
   * 中途插话（steer，P1-9 · P4 · R1；**P1-20 起 ChatBot 也消费**）的退订句柄。
   *
   * 声明在 `try` **之外**：`unsubscribe()` 只在收尾的 `finally` 里调，而 `const` 在 `try` 块里
   * 声明的话 `finally` 够不着（块作用域）。注册放在 `try` 内、退订放 `finally` —— 与 TaskAgent
   * 对 bridge/通道订阅同一条纪律（通道活得比一轮久，不退就是漏监听器）。
   */
  let unsubscribeSteer: (() => void) | null = null
  /** 撤回插话的退订句柄（2026-10-21；同款"注册在 try 内、退订在 finally"） */
  let unsubscribeSteerCancel: (() => void) | null = null
  /**
   * 本轮已经**真的注入上下文**的插话（2026-10-21；落进助手消息的 `content.steers`）。
   * ChatBot 的"投递"= 塞进 `messages` —— 攒在 `steerInbox` 里只是"待投递"，不算数
   * （撤回的就是这一批，见取消钩子）。
   */
  const steers: SteerRecord[] = []

  try {
    const db = getPrisma()

    /**
     * 中途插话（steer，P1-9 · P4 · R1；**P1-20 起 ChatBot 也消费**）—— 用户在一轮**运行中**
     * 插的一句话（`POST /:id/steer` → `chat.steer:{id}` → 通道轮询 → 这里）。
     *
     * ChatBot 没有 pi 的 `steer` 命令，投递语义用**同一句口径**兑现：**在助手 turn 边界、
     * 下一次 LLM 调用前**注入（`docs/子方案/Code模式工作区.md` §十五 对 `steer` 的定义）。
     * 实现 = 攒进 `steerInbox`，在工具循环**每轮开头**（= 下一次 `chatStream` 之前）作为一条
     * `user` 消息推进 `messages`。⚠️ 若这一轮本就没有下一次上游调用（首轮即最终回答 / 无工具），
     * 就没有"下一步"可注入 —— 与 pi 的 steer 一致（没有下个 turn 就不投）；界面那一帧 `steer`
     * 已经由通道发出（用户仍看得到自己插的话）。
     */
    const steerInbox: { id: string; message: string; at: string }[] = []
    unsubscribeSteer = input.onSteer((entry) => {
      steerInbox.push(entry)
    })
    /**
     * 撤回插话（2026-10-21）：ChatBot 的"引擎队列"就是 `steerInbox` —— 还没注入上下文的
     * 全部作废即可（已注入的不回收：模型可能已经读过，回滚上下文会与后续回答对不上）。
     */
    unsubscribeSteerCancel = input.onSteerCancel(() => {
      steerInbox.length = 0
    })

    // ── ②″ 会话行（owner + 会话级「不记入记忆」；长期记忆注入与收尾提取都要用）──
    const conversationRow = await db.conversation.findUnique({
      where: { id: conversationId },
      // `user.role` 供 P1-13 的运行时可见性过滤（ADMIN 见全部组件）
      select: { userId: true, memoryExcluded: true, user: { select: { role: true } } },
    })
    if (conversationRow === null) throw AppError.notFound(appMsg('app.m001'))
    // 长期记忆 v2（P1-8a）：② USER 画像**常驻** + ③ AGENT 记忆**极简目录 TOC**（不含正文）；
    //    AGENT 记忆细节由 agent 按需调 `recall_memory`（见 `memoryTools.ts`）。两段在总开关关掉时为空。
    const memorySettings = await getMemorySettings(conversationRow.userId)
    const userProfile = await buildUserProfileBlock({ userId: conversationRow.userId })
    const memoryToc = await buildMemoryToc({ userId: conversationRow.userId, agentId })

    // ── ② 智能体与它绑定的知识库 / MCP server ──
    const agent = await db.agent.findFirst({
      where: { id: agentId, deletedAt: null },
      select: {
        systemPrompt: true,
        // ⚠️ 一次取全部组件再在内存里分流（`componentType` 是判别列）：Prisma 不允许在同一次
        //    查询里对同一个关系写两个 `select` 分支，而分两次查会多一次往返。
        //    `orderBy: refId asc` 与 P0-1-23 起的历史口径相同 —— 两个列表都按它排序。
        components: { orderBy: { refId: 'asc' }, select: { componentType: true, refId: true, config: true } },
      },
    })
    // 走到这里还查不到 = 软删与发消息的竞态（`assertConversationSendable` 已用 409 挡过一次）
    if (agent === null) throw AppError.notFound(appMsg('app.m000'))
    const kbIdsRaw = agent.components
      .filter((component) => component.componentType === 'KNOWLEDGE')
      .map((component) => component.refId)
    const mcpServerIdsRaw = agent.components
      .filter((component) => component.componentType === 'MCP')
      .map((component) => component.refId)
    /**
     * P1-24a-3：绑定的 Skill（`componentType = 'SKILL'`，`config.skillVersion` 可固定版本）。
     *
     * ⚠️ ChatBot **不可能**绑到 `SANDBOX` Skill（绑定期 409，`agent.service.ts` 已拦），所以这里
     * 不需要再按 runtime 过滤 —— 但**读侧也不假设**：快照项带着 runtime，执行体只做只读加载，
     * 与 runtime 无关（脚本执行只在 TaskAgent 容器里，本批不实现）。
     */
    const skillBindings = agent.components.filter((component) => component.componentType === 'SKILL')

    // ── ②·bis P1-18：**不再按可见范围过滤组件** ──
    // 组件通过 Agent 被使用时，授权来自 **Agent 的受众**（"谁能用这个 Agent 就能用它的组件"）；
    // 组件自身的可见范围只表达"愿不愿意被别人独立发现并复用"，不参与这里的装配。
    // 想收回某个组件 = 从 Agent 解绑（`filterVisibleAssetIds` 已随 P1-18 删除）。
    const kbIds = kbIdsRaw
    const mcpServerIds = mcpServerIdsRaw

    // P1-19：**常驻工具**（`agent_components.config.pinnedMcpTools`，按 server 分组）——
    // 工具总数超过 `MCP_INLINE_TOOL_LIMIT` 时，只有这些工具直接下发，其余走网关
    // （策略与翻译在 `mcpCall.service.ts#resolveMcpToolCatalog`）。
    const pinnedByServer = new Map<string, ReadonlySet<string>>()
    for (const component of agent.components) {
      if (component.componentType !== 'MCP') continue
      const pinned = pinnedMcpToolNamesFromConfig(component.config)
      if (pinned.length > 0) pinnedByServer.set(component.refId, new Set(pinned))
    }

    // ── ②′ 可用知识库清单（库名 + 文档名）──
    /**
     * "Agent 绑了哪几个库、每个库里有哪些文档" —— **prompt 概览**与「知识库目录」工具**共用**这一份读取。
     *
     * 为什么要它：模型是"看不见"知识库的，只有我们告诉它才可能答"我有哪些知识/文档"。
     * 文档名本身就是需求/主题的大类（"NGPOS星礼包对接需求"…），所以这份清单既是**给模型的概况**，
     * 也是 `list_knowledge` 工具要回的**目录本体**。
     *
     * ⚠️ 文档名**按库限量取**（`maxDocsPerKb`）：库里可能有上千篇，全量塞进 prompt 会撑爆上下文。
     *    prompt 概览只取 {@link KNOWLEDGE_CATALOG_MAX_DOCS_PER_KB}（30）篇；目录工具另取
     *    {@link KNOWLEDGE_LIST_MAX_DOCS}（200）篇 —— 因为"列全"正是它的职责。两者都**不静默省略**：
     *    超出时清单里写「其余 N 篇未列出」。
     * ⚠️ 排序与文档列表端点一致（`createdAt desc, id desc`）—— 让"清单里看到的头几篇"与用户在
     *    知识库页面上看到的头几篇是同一批。
     */
    // ⚠️ 执行体与"目录读取"同源：`knowledgeTools.ts`（TaskAgent 的沙箱代理路径也用它）
    const knowledgeCatalog = await loadKnowledgeCatalog(kbIds, KNOWLEDGE_CATALOG_MAX_DOCS_PER_KB)

    /**
     * P1-24a-3：本轮 **skillSnapshot**（元数据查询；**不读正文、不碰 S3**，见 `skillTools.ts`）。
     *
     * ⚠️ 在**进入工具循环前**解析一次、整轮复用：`load_skill` 与随后的 `read_skill_file` 必须落在
     * 同一个版本上（§5.9）—— 每调一次工具就重查一次版本，就会造出"v1 的说明 + v2 的文件"。
     * `availableSkills` 同时也是 system prompt 目录段的来源（顺序 `slug asc`，逐字稳定）。
     */
    const skillSnapshot = await loadSkillSnapshot(
      skillBindings.map((component) => ({ refId: component.refId, skillVersion: skillVersionFromConfig(component.config) ?? null })),
      conversationId,
    )
    const availableSkills = availableSkillEntries(skillSnapshot)
    /**
     * P1-24a-4：**版本变化提示**（不落库）。
     *
     * 只在**绑了可用的 Skill** 时才读 `skill:last-loaded:{conversationId}`（没绑 Skill 的 Agent
     * 连这一次 Redis 读取都不做，与 a-3 之前的路径逐字一致），再逐条比较版本：
     * 只有**本会话真的加载过**且版本变了的 Skill 才提示（`skillVersionNotice.ts` 的三条判据）。
     * 首次使用 / Redis 丢失 ⇒ 读到 `undefined` ⇒ 不提示。
     *
     * ⚠️ **不做"目录指纹相同就跳过"的优化**：哈希里只有 `skillId → version`（§4.2 的形态），
     *    没有指纹可比；而一次 `HGETALL` 本来就只有一次往返。指纹是 b-1 的 manifest 判据
     *    （`skillCatalogFingerprintOf`），本批不把它塞进这个哈希 —— 那会让"上次加载版本"这个
     *    语义多出一个与版本无关的键，c-4b 的覆写判据（"覆写生效期间不写"）会跟着变复杂。
     * ⚠️ 读失败 = 不提示（`readSkillLastLoaded` 恒不抛）；绝不让版本提示拖垮一轮对话。
     */
    let skillVersionNotice = ''
    if (skillSnapshot.hasUsable) {
      const lastLoaded = await readSkillLastLoaded(conversationId)
      skillVersionNotice = formatSkillVersionNotice(
        detectSkillVersionChanges(
          availableSkills
            // 覆写生效期间不参与"上游版本变化提示"（§5.16.8）：它记录的是上游版本，不是覆写
            .filter((entry) => entry.overrideRevision === null)
            .map((entry) => ({
              skillId: entry.skillId,
              slug: entry.slug,
              name: entry.name,
              version: entry.version,
            })),
          lastLoaded,
        ),
      )
    }

    /**
     * 命中累积：**只来自模型的主动检索**（内置「知识库检索」工具，2026-09-30）。
     *
     * ⚠️ 这里**不再有**"开场自动检索"：默认前置检索（Static RAG）已按产品反馈去掉 —— 无关问题
     * 也先查一次是纯浪费，且与"工具式（Agentic RAG）"相悖。检索现在发生在工具循环里（见下面的
     * 内置工具分支），命中的文档同样要进引用卡（否则模型据工具结果回答、卡片却指不出来源）。
     */
    const searchHits: RetrievalHit[] = []
    // ⚠️ `citations` 的**发送**推迟到回答结束后（见 ⑥ 收尾）：判据是"模型真的引用了哪几篇"
    //    而不是"检索命中了几条"。何时发、发哪几条都由 {@link toUsedCitationItems} 定，见其注释。

    // ── ③ 本轮可用的工具（内置检索 + MCP，P0-2-8）──
    /**
     * 读 `tool_cache` 列组装工具表：**不联网、不碰凭据**（见 `mcpCall.service.ts` 文件头 ⑤）。
     *
     * ⚠️ 凭据不在这里判 —— "没配凭据"要到**真的点这个工具**时才以
     * `tool_call{ERROR, NEED_CREDENTIAL}` 的形式出现（`02` §9.3）。反过来做的代价：
     * 用户一进对话页就会看到一堆"缺凭据"，而他可能压根没打算用那台 server。
     */
    const catalog = await resolveMcpToolCatalog(mcpServerIds, { pinnedByServer })
    /** `serverId → 展示名`：工具卡片要显示"工具来自哪个系统"，**失败时也要显示** */
    const serverNameById = new Map(catalog.servers.map((server) => [server.id, server.name]))
    // ⚠️ 判据是**目录总数**（`totalToolCount`）而不是"直接下发的条数"（P1-19）：走网关时
    //    `catalog.tools` 可以一个都没有（只下发网关工具），而 `entries` 里其实有几十个工具 ——
    //    拿 `tools.length` 判会打出"工具缓存为空"的**假警告**。
    if (mcpServerIds.length > 0 && catalog.totalToolCount === 0) {
      // 绑了 server 却一个工具都没有：最可能的原因是"从没成功拉过工具列表"
      // （每台这样的 server 在 `resolveMcpToolCatalog` 里已各有一条 warn，这里只记本轮）
      logger.warn(
        { conversationId, agentId, mcpServerCount: mcpServerIds.length },
        '本轮绑定了 MCP server，但一个工具都没有（工具缓存为空）',
      )
    }

    /**
     * 内置工具：**绑了知识库才有**「知识库目录 + 检索 + 整篇阅读」（`list_knowledge` /
     * `knowledge_search` / `read_document`）。
     *
     * 它们与 MCP 工具**同表下发**（一个数组），但执行时按名字分流（见循环里的 `isKnowledgeToolName`）——
     * 不进 `catalog.routes`：那不是 MCP 工具，没有 server / 凭据 / 危险确认，硬塞进 `McpToolRoute`
     * 只会让那条"名字 → 哪台 server 的哪个工具"的映射表多出一种它描述不了的形状。
     * 排在 MCP 工具**前面**：让模型先看到它们，与系统提示里"知识库优先"的顺序一致。
     */
    const builtinTools = kbIds.length === 0 ? [] : [knowledgeListTool(), knowledgeSearchTool(), readDocumentTool()]
    /**
     * P1-24a-3：Skill 三个工具（`list_skills` / `load_skill` / `read_skill_file`），**绑了可用的 Skill 才下发**。
     *
     * 与知识库一族同款：与 MCP 工具同表下发，执行时按名字分流（`skillTools.ts#isSkillTool`）。
     * 定义来自 `shared#buildSkillOpenAiTools`（**与 manifest 共用同一份参数 schema**，不在编排层手写第二份）。
     * 排在知识库工具**之后、网关之前**：目录（system prompt）里已经给了 Skill 清单，工具是第二步。
     */
    if (skillSnapshot.hasUsable) builtinTools.push(...buildSkillOpenAiTools())
    /**
     * P1-24c-4c：草稿入口三工具（**始终下发** —— 没绑 Skill 也能"把这段流程存成 Skill"）。
     * 与只读工具同一份定义源；执行体在 `orchestrator/skillDraftTools.ts`（只产草稿或权限结果）。
     */
    builtinTools.push(...buildSkillOpenAiTools([...SKILL_CHATBOT_REQUEST_TOOL_NAMES]))
    /**
     * 工具网关（P1-19）：**只在工具多、走了网关时**下发（`catalog.gatewayActive`）。
     * 走网关时 `catalog.tools` 里只有常驻工具，其余工具需要模型用 `mcp_list_tools` 发现、
     * 再 `mcp_call_tool` 调用；工具少时（全量下发）不加，行为与旧版逐字一致。
     */
    if (catalog.gatewayActive) builtinTools.push(listMcpToolsTool(), callMcpToolTool())

    // 「记住」+「按需检索记忆」内置工具（P1-8/P1-8a）：与知识库无关、**始终下发** —— 记忆是平台级能力
    builtinTools.push(rememberTool(), recallMemoryTool())
    // 通知工具（P1-6，场景 1）：只在该会话属于一个**配了通知渠道**的定时任务运行（含"立即执行"）时下发
    if (getNotifyTarget(conversationId) !== undefined) builtinTools.push(notifyOpenAiTool())
    const tools = [...builtinTools, ...catalog.tools]

    // ── ④ 历史（最近 N 轮）+ system + 本轮用户消息 ──
    const rounds = config.limits.contextRounds
    const historyRows = await db.message.findMany({
      where: { conversationId },
      // ⚠️ 排序口径**与 `GET /:id/messages`（P0-1-28）共用同一个常量** ——
      //    "模型看到的最近几轮"与"界面上显示的最近几条"必须是同一批。
      //    这里原来手写过一遍 `[{ createdAt: 'desc' }, { id: 'desc' }]`（P0-1-27），
      //    两处各写一份就会有"改了一处忘了另一处"的漂移，故 P0-1-28 收成一个常量。
      //    `id desc` 是**确定性**的兜底：`created_at` 是毫秒精度，同一事务里写的两条可能同值
      //    （messages 的主键是 `(id, created_at)`，`id` 是 uuid(7) ⇒ 时间有序）
      orderBy: [...MESSAGE_CHRONO_ORDER],
      take: rounds * 2,
      select: { role: true, content: true },
    })
    historyRows.reverse() // 上面是倒序取的（要"最近的 N 条"），还原成时间正序再组装
    const messages: ChatMessage[] = [
      {
        role: 'system',
        content: buildSystemPrompt(agent.systemPrompt, knowledgeCatalog, {
          userProfileBlock: userProfile.block,
          memoryTocBlock: memoryToc.block,
          memoryRules: memorySettings.enabled,
          skills: availableSkills,
        }),
      },
      ...selectHistoryMessages(historyRows as HistoryRow[], rounds),
      /**
       * P1-24a-4：**版本变化提示**（不落库）—— 位置在本轮用户消息**之前**：
       * 模型读到用户这次的要求时，已经知道"上下文里的 Skill 正文是旧版"。
       * 空串时**一个字节都不多**（没版本变化 / 没绑 Skill 的轮次与 a-3 之前逐字一致）。
       * ⚠️ 它只对**出现它的这一轮**成立：下一轮重建 `messages` 时这整份数组会被重新组装，
       *    提示自然不再出现（`persist.ts` 落库的是 `toolRecords` 与正文，不含这条 user 消息）。
       */
      ...(skillVersionNotice === '' ? [] : [{ role: 'user' as const, content: skillVersionNotice }]),
      // 本轮用户消息 + 附件（P1-4）：图片→多模态 part、文本类→拼进正文（见 `buildUserChatMessage`）
      buildUserChatMessage(content, input.attachments),
    ]

    // ── ⑤ LLM 流式调用 + 工具循环（`delta` / `thinking` 透传；P0-2-8 起含 MCP 工具）──
    /**
     * 帧的**串行队列**。
     *
     * 为什么要队列：`chatStream` 的回调是**同步**的（`onDelta: (text) => void`），而
     * `emit` 是异步的（它要过 schema 校验、还要在背压时等 `drain`）。`void emit(...)` 有两个
     * 真实后果：① 帧的**顺序**不再有保证（前一个在等 drain 时后一个已经写出去了）；
     * ② emit 抛错（schema 不合法）会变成**没人接的 promise rejection** —— 而它本该让这一轮
     * 以 `error` 收尾（出口层的 `fail`）。队列把这两件事一起解决：串行 + 把首个错误记下来。
     */
    let emitChain: Promise<void> = Promise.resolve()
    let emitFailure: unknown
    const enqueue = (event: SseEvent): void => {
      emitChain = emitChain.then(() => input.emit(event)).catch((error: unknown) => {
        emitFailure ??= error
      })
    }

    /** 发一张工具卡（同一 `callId` 多次推送 = 状态机流转；前端按 `callId` upsert） */
    // 内联定位追踪器与**思考段共用**（2026-10-21）：`seq` 在同一条序列上递增 ⇒
    // 前端能把「思考 A → 工具卡 → 思考 B」按发生顺序排（同偏移时序号定先后）。
    const toolTextOffsets: ToolTextOffsetTracker = createToolTextOffsetTracker(() => assistantText.length)
    const withToolTextOffset = <T extends { callId: string }>(
      payload: T,
    ): T & { textOffset: number; seq: number } => {
      const { textOffset, seq } = toolTextOffsets.positionFor(payload.callId)
      return { ...payload, textOffset, seq }
    }
    const emitToolCard = (payload: SseToolCallPayload): void => {
      enqueue({ name: 'tool_call', data: withToolTextOffset(payload) })
    }

    /** TTFT（`02` §十三：阶段一"首字 < 3s"验收的**唯一**测量依据，不能事后补） */
    const requestedAtMs = Date.parse(input.startedAt)
    let ttftLogged = false

    let summary: ChatStreamSummary | null = null
    let failure: unknown = null
    /**
     * 本轮的**总**用量：工具循环里每一轮上游各给一份 ⇒ 相加（`sumUsages`，
     * **不是** `mergeUsage` —— 那个合的是"同一次调用的两半"，见 `protocol.ts`）。
     */
    let totalUsage: ChatUsage | null = null
    /** 本轮累计收到多少个非空增量（跨多轮之和，日志用） */
    let totalDeltas = 0
    /** 已经**执行**过几轮工具（判据是"执行了几轮"，见文件头 ④①） */
    let toolRounds = 0
    /** "已达上限"那条提示**只注入一次**（否则每次都要多一轮上游往返） */
    let limitNoticeSent = false
    /**
     * 本轮**是否触发过工具轮数上限**（= 上面对模型注入过 {@link TOOL_LOOP_LIMIT_NOTICE}）。
     * 收尾时据此决定要不要给用户追加一句"已达上限"的说明（见 {@link toolLoopLimitUserNotice}）。
     */
    let limitReached = false
    /** 上限值（收尾文案要用；循环里每轮重读 config，这里缓存触发时的那份） */
    let limitRounds = 0
    /**
     * 流式出口的脏文本过滤器（见 `chatContext.ts#createToolCallTextFilter`）：把模型**回吐进
     * 正文**的工具调用标记（`<tool_call><function=…>`，mimo 实测）扣下并丢弃，别让它上流/落库。
     */
    const toolTextFilter = createToolCallTextFilter()
    /** 实际流过的上游轮数（= 1 + 工具轮数；日志与排查用） */
    let upstreamRounds = 0

    /**
     * 调用者（会话的 owner）—— **懒加载**（见文件头 ④③）。
     *
     * 只有"真的要执行一个工具"时才查：绝大多数轮次根本不碰 MCP，为一次不存在的需求
     * 每轮多查一次 `conversations` 是白花钱。查到就缓存（同一轮里多个工具共用一个）。
     */
    let viewerUserId: string | null = null
    const resolveViewer = async (): Promise<{ userId: string }> => {
      if (viewerUserId === null) {
        const row = await db.conversation.findUnique({
          where: { id: conversationId },
          select: { userId: true },
        })
        // 会话在流中途消失基本不可能（进门前 `assertConversationSendable` 已查过）
        if (row === null) throw AppError.notFound(appMsg('app.m001'))
        viewerUserId = row.userId
      }
      return { userId: viewerUserId }
    }

    /**
     * 本轮（这一条用户消息）里**已被用户取消 / 等待超时**过的危险工具名。
     *
     * 🔧 修复"反复弹卡"：`TOOL_CONFIRM_REJECTED_OUTPUT` 已经明说"请不要重试"，但模型并不总是
     * 听话 —— 它把同一个工具再报一次，就会**又弹一张确认卡**，一轮一轮直到工具轮数上限。
     * 用户的观感是"取消了却一直在弹同一张卡 / 卡住"。这里按**工具名**记住"本轮已经拒过它"，
     * 之后模型再请求同名工具时**不再弹卡**，直接按取消回填 —— 用户对同一个工具只需拒一次。
     * 作用域是"这一轮用户消息"（放在 `for(;;)` 之外），下一条消息重新开始。
     */
    const blockedToolNames = new Set<string>()

    /**
     * 本轮（这一条用户消息）里**已经成功执行过**的危险工具名 → 执行过的入参指纹集合。
     *
     * 🔧 修复"同一动作重复执行 / 重复弹卡"：模型在同一条回复里连报同一个危险工具
     * （2026-10-22 实测：`upsert_environment` 一次回复里连着 3 次），或拿到结果后又要一遍。
     * 不管的话，用户每见一次就得多点一次确认，而 `delete_*` 这类工具**第二次确认就是第二次
     * 真的执行**。判据是 **工具名 + 规范化入参**：同一工具换了参数是另一件事（照常弹卡），
     * 只有"同名同参且已经成功过"才走二次确认（措辞写明"重复执行"，由用户裁决）。
     * 作用域同样是"这一轮用户消息"。
     */
    const executedDangerousCalls = new Map<string, Set<string>>()
    /** 目录 schema 查表（懒建一次，判据见 `mcpGatewayTools.ts#indexCatalogSchemas`） */
    let gatewaySchemas: Readonly<Record<string, unknown>> | undefined
    /** 入参的规范化序列化（键排序，使 `{a,b}` 与 `{b,a}` 视为同一份），失败时退回原文 */
    const fingerprintArguments = (arguments_: string): string => {
      const parsed = parseToolArguments(arguments_)
      if (!parsed.ok) return arguments_
      const stable = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(stable)
        if (typeof value !== 'object' || value === null) return value
        const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
        return Object.fromEntries(entries.map(([key, item]) => [key, stable(item)]))
      }
      try {
        return JSON.stringify(stable(parsed.value))
      } catch {
        return arguments_
      }
    }

    /**
     * 会话级自动审批（读一次缓存）——只用于决定"危险工具要不要**提前**落 RUNNING 卡"。
     * 开了自动审批 ⇒ 不会弹确认卡，提前落 RUNNING 不矛盾；没开 ⇒ 危险工具仍等确认卡（见下）。
     * 中途切换开关的极短竞态可接受（下一轮才生效）。
     */
    const autoApprove = await readAutoApprove(conversationId)

    try {
      for (;;) {
        const limit = config.limits.toolLoopLimit
        /**
         * 本次上游调用不是本轮第一次（前面跑过工具循环）⇒ 它的思考是**新的一段**。
         * 惰性（见 `onThinking`）：这一轮没有思考就没有新段，不会凭空造出空折叠块。
         */
        let pendingThinkingSegment = upstreamRounds > 0
        // 中途插话（P1-20）：把这一轮以来收到的插话在**下一次 LLM 调用前**注入（= 助手 turn 边界）。
        // ⚠️ 排在拼本轮 `messages` 之后、`chatStream` 之前 —— 顺序即"模型看得到"。
        // 注入即"投递"：记进本轮落库清单（`content.steers`），并告诉界面队列已清空
        // （`steer_queue` 快照 —— 前端据此把「待接收」翻成「已投递」、收起「取回编辑」）。
        if (steerInbox.length > 0) {
          for (const entry of steerInbox.splice(0)) {
            messages.push({ role: 'user', content: entry.message })
            // `textOffset` = 注入这一刻正文的长度 ⇒ 之后的正文都是"对插话的回应"，
            // 历史渲染时插话气泡插在这里（见 `shared#steerRecordSchema`）
            steers.push({
              id: entry.id,
              message: entry.message,
              at: entry.at,
              textOffset: assistantText.length,
            })
          }
          enqueue({ name: 'steer_queue', data: { messages: [] } })
        }
        /**
         * "还允不允许要工具"（见文件头 ④①）：到上限后就**当轮撤掉 `tools`** + 注入提示。
         * 撤掉比"等它要了再拒"少一次上游往返，而且**只有请求里没有 `tools` 才是真的禁工具**。
         */
        const atToolLimit = toolRounds >= limit
        const withTools = tools.length > 0 && !atToolLimit
        if (atToolLimit && !limitNoticeSent) {
          limitNoticeSent = true
          limitReached = true
          limitRounds = limit
          messages.push({ role: 'user', content: TOOL_LOOP_LIMIT_NOTICE })
        }

        // 进度提示（ChatBot 现在也发 `status`，与 TaskAgent 同款口径）：上游还没吐字时，
        // 让占位/进度行有话说，而不是干等一个转圈。
        enqueue({
          name: 'status',
          data: sseStatusPayload(
            toolRounds === 0 ? 'assistant.statusThinking' : 'assistant.statusContinuing',
          ),
        })
        upstreamRounds += 1
        const round = await chatStream(
          input.target,
          messages,
          {
            onDelta: (text) => {
              if (!ttftLogged) {
                ttftLogged = true
                logger.info(
                  {
                    conversationId,
                    agentId,
                    modelId: input.target.modelId,
                    ttftMs: Date.now() - requestedAtMs,
                    historyMessages: messages.length - 2, // 去掉 system 与本轮用户消息
                    tools: tools.length,
                  },
                  '本轮首字延迟（TTFT）',
                )
              }
              /**
               * ⚠️ 过滤**在累加与上流之前**（不是落库前）：模型回吐的工具调用标记（如
               * `<tool_call><function=…>`）不该出现在用户眼前，也不该进 `assistantText`
               * （否则会进引用筛选 / 落库 / 回填历史）。过滤器按流扣住跨分片的半截标记，见
               * `chatContext.ts#createToolCallTextFilter`。
               */
              const clean = toolTextFilter.push(text)
              if (clean === '') return
              assistantText += clean
              enqueue({ name: 'delta', data: { text: clean } })
            },
            onThinking: (text) => {
              // 分段（2026-10-21）：这一轮不是首次上游调用 ⇒ 本次的第一帧标 `newSegment` 并带
              // **内联位置**（与工具卡共用追踪器），前端另起一个折叠块、插在正文/卡片之间，
              // 不追加到上一次推理（与 TaskAgent 的 `map.ts` 同一口径）。
              const startsSegment = pendingThinkingSegment || thinkingSegments.length === 0
              if (pendingThinkingSegment) pendingThinkingSegment = false
              if (startsSegment) {
                const positioned = attachThinkingPosition(
                  { text, newSegment: true },
                  `think-${thinkingSegmentNo}`,
                  toolTextOffsets,
                )
                thinkingSegmentNo += 1
                thinkingSegments.push(positioned)
                enqueue({ name: 'thinking', data: positioned })
                return
              }
              const last = thinkingSegments[thinkingSegments.length - 1]!
              last.text += text
              enqueue({ name: 'thinking', data: { text } })
            },
            /**
             * 提前落"待调用"卡（体验修复）：模型先把**工具名**报出来、参数再一段段吐，而参数可能
             * 流很久（实测一轮 9 个调用花了 20+ 秒）。这里一知道"要调哪个工具"就先发一张 RUNNING 卡，
             * 别让那段时间界面一条事件都没有（看起来像卡死）。
             *   · 只对**目录里认得、且不需要确认**的 MCP 调用提前发：内置工具通常秒回；
             *     危险工具要先弹确认卡 —— 只有开了自动审批才不矛盾（用上面缓存的 `autoApprove` 兜住）。
             *   · `callId` 唯一 ⇒ 前端按 `callId` upsert，后面同一 `callId` 的真 RUNNING / 终态会覆盖它。
             */
            onToolCallStart: (call) => {
              const route = catalog.routes[call.name]
              if (route === undefined) return
              if (route.dangerous && !autoApprove) return
              emitToolCard({
                callId: call.id,
                toolName: call.name,
                serverName: serverNameById.get(route.serverId) ?? '',
                serverId: route.serverId,
                kind: 'MCP',
                status: 'RUNNING',
                inputSummary: '',
              })
            },
            // ⚠️ **不写 `onUsage`**：用量从每一轮返回的 `round.usage` 里取（那是外壳合并好的
            //    完整值）。两者同时算会把同一轮的用量记两遍（`onUsage` 回的就是 `round.usage`）。
          },
          {
            abortSignal: signal,
            ...(withTools ? { tools } : {}),
            // P1-27b：本轮思考档位（`OFF` = 关闭；缺省 = 模型默认 → 平台归一默认）
            ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
          },
        )
        summary = round
        totalUsage = sumUsages(totalUsage, round.usage)
        totalDeltas += round.deltaCount

        // 没有工具请求 ⇒ 这一轮就是最终回答
        if (round.toolCalls.length === 0) break

        if (atToolLimit) {
          /**
           * 已经撤掉 `tools` 并且提示过"不能再调工具"，模型**仍然**报了一个工具调用 ——
           * 模型侧的行为不可控 ⇒ 只能收尾：不能执行（那就是突破上限），也不能再追加一次提示
           * （那会变成无限循环）。
           *
           * ⚠️ 但**不能静默丢弃**（旧行为就是直接 `break`）：这里给每个未执行的调用补一张
           * `tool_call{status:ERROR}` 卡（上流 + 落库），让用户与排查都能看到"为什么这些调用没跑"，
           * 而不是让模型那一段被过滤掉的脏文本成为唯一的线索。
           */
          for (const call of round.toolCalls) {
            const route = catalog.routes[call.name]
            const parsed = parseToolArguments(call.arguments)
            const inputSummary = parsed.ok
              ? summarizeToolInput(parsed.value)
              : summarizeToolInput({ raw: call.arguments })
            const finished = {
              callId: call.id,
              toolName: call.name,
              serverName: route === undefined ? '' : (serverNameById.get(route.serverId) ?? ''),
              ...(route === undefined ? {} : { serverId: route.serverId }),
              kind: 'MCP' as const,
              status: 'ERROR' as const,
              inputSummary,
              output: toolLoopLimitUnexecutedOutput(limit),
            }
            emitToolCard(finished)
            toolRecords.push({ ...withToolTextOffset(finished), arguments: call.arguments })
          }
          logger.warn(
            {
              conversationId,
              agentId,
              limit,
              toolCalls: round.toolCalls.map((call) => call.name),
            },
            '已禁用工具并提示达上限，模型仍要求调用工具 ⇒ 不再执行，直接收尾（已补 ERROR 卡留痕）',
          )
          break
        }

        // 助手这一轮"我要调这些工具"的消息 —— **必须排在结果之前**（三协议都要求成对）
        // ⚠️ `round.text` 过一遍 `stripToolCallMarkup`：模型可能把工具调用**回吐进正文**，
        //    那半截脏文本回填给模型会强化"用文本模仿调用"的行为（见 `chatContext.ts`）。
        messages.push(buildAssistantToolCallsMessage(stripToolCallMarkup(round.text), round.toolCalls))

        const outcomes: ToolOutcome[] = []
        /**
         * 本轮助手回复内**已经裁决过**的危险调用（工具名 + 入参指纹 → 裁决结论）。
         *
         * 🔧 修复"一条回复连弹 N 张卡"（2026-10-22 实测：模型在同一条回复里连报 3 次
         * `upsert_environment`，用户被要求点了 3 次，其中 1 次点了取消）。
         * 模型把"想调一个工具"写成多条 `tool_calls` 时，它们**是同一个意图**：
         *   · 用户已经确认/取消过这个（名 + 参）⇒ 后续相同的调用**不再问**，直接沿用结论；
         *   · 参数不同（例如补了不同变量）⇒ 是另一件事，仍会单独问。
         * ⚠️ 它与 `executedDangerousCalls`（跨工具**轮次**、只管"已成功过"）分工不同：
         *    这张表管"同一条回复内的重复意图"，且包含**取消**的结论（取消就是取消，不该再问）。
         */
        const decidedInThisRound = new Map<string, { decision: ConfirmDecision; callId: string }>()
        for (const rawCall of round.toolCalls) {
          /**
           * ── P1-19 工具网关分流（排在最前，先于知识库/通知/记忆/MCP 的既有分流）──
           *
           * ① `mcp_list_tools`：**纯内置**（把这一轮的全部 MCP 工具列成目录），没有 server/凭据/
           *    危险确认，与知识库一族同款处置（发卡 + 执行 + 回填）。
           * ② `mcp_call_tool`：把入参**改写成一次真实工具调用**，改写后**逐字复用**下面的 MCP 分支
           *    —— 危险确认 / 凭据注入 / 工具卡 / 错误回填全部照旧，网关因此**不引入第二条执行语义**。
           *    改写失败（参数非法 / 名字不在目录里）就看不成 MCP 调用 ⇒ 在这里补一张 ERROR 卡收尾。
           */
          if (rawCall.name === MCP_LIST_TOOLS_TOOL_NAME) {
            const parsed = parseToolArguments(rawCall.arguments)
            const inputSummary = parsed.ok
              ? summarizeToolInput(parsed.value)
              : summarizeToolInput({ raw: rawCall.arguments })
            const base = {
              callId: rawCall.id,
              toolName: MCP_LIST_TOOLS_TOOL_NAME,
              serverName: MCP_GATEWAY_TOOL_SERVER_NAME,
              kind: 'BUILTIN' as const,
            }
            emitToolCard({ ...base, status: 'RUNNING', inputSummary })
            await input.updateSnapshot({ currentTool: MCP_LIST_TOOLS_TOOL_NAME })
            const outcome = executeListMcpTools({ entries: catalog.entries, arguments: rawCall.arguments })
            const status: ToolCallStatus = outcome.isError ? 'ERROR' : 'SUCCESS'
            const finished = { ...base, status, inputSummary, output: outcome.output }
            emitToolCard(finished)
            toolRecords.push({ ...withToolTextOffset(finished), arguments: rawCall.arguments })
            outcomes.push({ callId: rawCall.id, text: outcome.output, isError: outcome.isError })
            continue
          }

          let call = rawCall
          if (rawCall.name === MCP_CALL_TOOL_TOOL_NAME) {
            /**
             * ⚠️ 第 3 参给的是**目录里的 schema 查表**（懒建一次）：网关模式下模型看不到工具定义，
             * 这里先做一次"必填 / 顶层类型"体检，把 `variables` 传成字符串这类**明显必错**的调用
             * 在弹确认卡之前挡掉 —— 代价是一张 ERROR 卡，而不是"上游往返 + 一张危险确认卡"。
             */
            const resolved = resolveMcpGatewayCall(
              catalog.routes,
              rawCall.arguments,
              gatewaySchemas ?? (gatewaySchemas = indexCatalogSchemas(catalog.entries)),
            )
            if (!resolved.ok) {
              const parsed = parseToolArguments(rawCall.arguments)
              const inputSummary = parsed.ok
                ? summarizeToolInput(parsed.value)
                : summarizeToolInput({ raw: rawCall.arguments })
              const base = {
                callId: rawCall.id,
                toolName: MCP_CALL_TOOL_TOOL_NAME,
                serverName: MCP_GATEWAY_TOOL_SERVER_NAME,
                kind: 'BUILTIN' as const,
              }
              emitToolCard({ ...base, status: 'RUNNING', inputSummary })
              await input.updateSnapshot({ currentTool: MCP_CALL_TOOL_TOOL_NAME })
              const finished = { ...base, status: 'ERROR' as const, inputSummary, output: resolved.output }
              emitToolCard(finished)
              toolRecords.push({ ...withToolTextOffset(finished), arguments: rawCall.arguments })
              outcomes.push({ callId: rawCall.id, text: resolved.output, isError: true })
              continue
            }
            // 改写成真实调用：`id` 保持不变（协议要求 assistant 那条的工具调用与结果成对）
            call = { id: rawCall.id, name: resolved.name, arguments: resolved.arguments }
          }
          // ── 内置知识库工具（检索 / 目录 / 整篇阅读）：在**第一行**与 MCP 调用分流 ──
          //
          // 它们没有 MCP server / 凭据 / 危险确认，走不了下面那套（`route` 查不到、`McpToolRoute`
          // 也描述不了）。检索命中累积进 `searchHits`，供回答结束后的引用卡筛选。
          // 白名单判据收在 `isKnowledgeToolName`（唯一实现）—— 增删内置工具时不必回来改这里。
          const isBuiltinKnowledgeTool = kbIds.length > 0 && isKnowledgeToolName(call.name)
          if (isBuiltinKnowledgeTool) {
            const parsed = parseToolArguments(call.arguments)
            const inputSummary = parsed.ok
              ? summarizeToolInput(parsed.value)
              : summarizeToolInput({ raw: call.arguments })
            const base = {
              callId: call.id,
              toolName: call.name,
              serverName: KNOWLEDGE_TOOL_SERVER_NAME,
              kind: 'BUILTIN' as const,
            }
            emitToolCard({ ...base, status: 'RUNNING', inputSummary })
            await input.updateSnapshot({ currentTool: call.name })

            /**
             * ★ 执行体在 `orchestrator/knowledgeTools.ts`（**唯一实现**）：TaskAgent 经沙箱代理
             *   调用的是同一个函数。这里只负责发卡 + 攒引用命中（`searchHits`）。
             */
            const outcome = await executeKnowledgeTool({
              kbIds,
              name: call.name,
              arguments: call.arguments,
              log: { conversationId, agentId },
            })
            const status: ToolCallStatus = outcome.isError ? 'ERROR' : 'SUCCESS'
            const isError = outcome.isError
            const output = outcome.output
            searchHits.push(...outcome.hits)

            const finished = { ...base, status, inputSummary, output }
            emitToolCard(finished)
            toolRecords.push({ ...withToolTextOffset(finished), arguments: call.arguments })
            outcomes.push({ callId: call.id, text: output, isError })
            continue
          }

          // ── 内置 Skill 草稿入口工具（P1-24c-4c）：只产草稿或权限结果，不保存 ──
          //
          // 与只读工具分开一条分支：它们的执行体要调抽取 / 修订模型（见 `skillDraftTools.ts`），
          // 成败都以结构化结果回给模型（工具本身不抛整轮错误）。
          if (isSkillRequestTool(call.name)) {
            const parsed = parseToolArguments(call.arguments)
            const inputSummary = parsed.ok
              ? summarizeToolInput(parsed.value)
              : summarizeToolInput({ raw: call.arguments })
            const base = {
              callId: call.id,
              toolName: call.name,
              serverName: SKILL_TOOL_SERVER_NAME,
              kind: 'BUILTIN' as const,
            }
            emitToolCard({ ...base, status: 'RUNNING', inputSummary })
            await input.updateSnapshot({ currentTool: call.name })
            const outcome = await executeSkillDraftTool({
              conversationId,
              agentId,
              name: call.name,
              arguments: call.arguments,
              viewer: { id: conversationRow.userId, role: conversationRow.user.role },
              chatTarget: input.target,
              log: { conversationId, agentId },
            })
            const finished = {
              ...base,
              status: outcome.isError ? ('ERROR' as const) : ('SUCCESS' as const),
              inputSummary,
              output: outcome.output,
            }
            emitToolCard(finished)
            toolRecords.push({ ...withToolTextOffset(finished), arguments: call.arguments })
            outcomes.push({ callId: call.id, text: outcome.output, isError: outcome.isError })
            continue
          }

          // ── 内置 Skill 工具（P1-24a-3）：目录 / 正文 / 资源，与知识库同属内置族，按名字分流 ──
          //
          // 只有绑了**可用的** Skill 才会下发这三个工具（`skillSnapshot.hasUsable`），但执行侧仍校验
          // —— 模型可能在上一次绑定里见过这些名字，解绑后还继续调（那就该回一句"没有绑定 Skill"）。
          // 版本来自本轮 `skillSnapshot`（**不在这里重新解析**，见 `skillTools.ts`）。
          const isBuiltinSkillTool = skillSnapshot.hasUsable && isSkillTool(call.name)
          if (isBuiltinSkillTool) {
            const parsed = parseToolArguments(call.arguments)
            const inputSummary = parsed.ok
              ? summarizeToolInput(parsed.value)
              : summarizeToolInput({ raw: call.arguments })
            const base = {
              callId: call.id,
              toolName: call.name,
              serverName: SKILL_TOOL_SERVER_NAME,
              kind: 'BUILTIN' as const,
            }
            emitToolCard({ ...base, status: 'RUNNING', inputSummary })
            await input.updateSnapshot({ currentTool: call.name })

            // ★ 执行体在 `orchestrator/skillTools.ts`（唯一实现）：发卡与审计字段在这里，读取逻辑在那里
            const outcome = await executeSkillTool({
              snapshot: skillSnapshot,
              name: call.name,
              arguments: call.arguments,
              log: { conversationId, agentId },
            })
            const status: ToolCallStatus = outcome.isError ? 'ERROR' : 'SUCCESS'
            const finished = {
              ...base,
              status,
              inputSummary,
              output: outcome.output,
              // 审计字段（§5.9）：只有**真的读了**某个 Skill 的某个文件才写；失败不写"读了"
              ...(outcome.audit === undefined
                ? {}
                : {
                    skillSlug: outcome.audit.skillSlug,
                    skillVersion: outcome.audit.skillVersion,
                    skillPath: outcome.audit.skillPath,
                    ...(outcome.audit.overrideRevision === undefined
                      ? {}
                      : { overrideRevision: outcome.audit.overrideRevision }),
                  }),
            }
            /**
             * P1-24a-4：成功读到一个 Skill ⇒ 记进 `skill:last-loaded:{conversationId}`（`skillId → 版本`）。
             *
             * ⚠️ 三条口径（见 `infra/redis.ts` 那一节）：
             *   · **只在成功时写**（`outcome.audit === undefined` 就不写）—— 失败不该被记成"读过"；
             *   · **写上游版本**：C-4b 的会话级覆写生效期间**不写**（那版不是上游版本）；
             *   · **写失败只 warn**（`writeSkillLastLoaded` 恒不抛）—— 最多让下一轮漏一次提示。
             */
            if (outcome.audit !== undefined && outcome.audit.overrideRevision === undefined) {
              await writeSkillLastLoaded(
                conversationId,
                skillLastLoadedUpdate(outcome.audit),
                skillLastLoadedTtlSec(),
              )
            }
            emitToolCard(finished)
            toolRecords.push({ ...withToolTextOffset(finished), arguments: call.arguments })
            outcomes.push({ callId: call.id, text: outcome.output, isError: outcome.isError })
            continue
          }


          // ── 内置「发送通知」工具（P1-6，场景 1）：与知识库同属内置族，按名字分流 ──
          if (call.name === SEND_NOTIFICATION_TOOL_NAME && getNotifyTarget(conversationId) !== undefined) {
            const parsed = parseToolArguments(call.arguments)
            const inputSummary = parsed.ok
              ? summarizeToolInput(parsed.value)
              : summarizeToolInput({ raw: call.arguments })
            const base = {
              callId: call.id,
              toolName: call.name,
              serverName: NOTIFY_TOOL_SERVER_NAME,
              kind: 'BUILTIN' as const,
            }
            emitToolCard({ ...base, status: 'RUNNING', inputSummary })
            await input.updateSnapshot({ currentTool: call.name })
            // 执行体在 `notify/index.ts`（**唯一实现**）：TaskAgent 经沙箱代理调的是同一个函数
            const outcome = await executeSendNotification({ conversationId, arguments: call.arguments })
            const status: ToolCallStatus = outcome.isError ? 'ERROR' : 'SUCCESS'
            const finished = { ...base, status, inputSummary, output: outcome.output }
            emitToolCard(finished)
            toolRecords.push({ ...withToolTextOffset(finished), arguments: call.arguments })
            outcomes.push({ callId: call.id, text: outcome.output, isError: outcome.isError })
            continue
          }

          // ── 内置「记住」工具（P1-8）：与知识库同属内置族，按名字分流 ──
          if (call.name === REMEMBER_TOOL_NAME) {
            const parsed = parseToolArguments(call.arguments)
            const inputSummary = parsed.ok
              ? summarizeToolInput(parsed.value)
              : summarizeToolInput({ raw: call.arguments })
            const base = {
              callId: call.id,
              toolName: call.name,
              serverName: MEMORY_TOOL_SERVER_NAME,
              kind: 'BUILTIN' as const,
            }
            emitToolCard({ ...base, status: 'RUNNING', inputSummary })
            await input.updateSnapshot({ currentTool: call.name })
            // 主语（user_id）来自**会话行**（现查），不从模型参数取（见 `memoryTools.ts`）
            const outcome = await executeMemoryTool({
              userId: conversationRow.userId,
              agentId,
              conversationId,
              arguments: call.arguments,
            })
            const status: ToolCallStatus = outcome.isError ? 'ERROR' : 'SUCCESS'
            const finished = { ...base, status, inputSummary, output: outcome.output }
            emitToolCard(finished)
            toolRecords.push({ ...withToolTextOffset(finished), arguments: call.arguments })
            outcomes.push({ callId: call.id, text: outcome.output, isError: outcome.isError })
            continue
          }

          // ── 内置「按需检索记忆」工具（P1-8a）：与 remember 同族，按名字分流 ──
          if (call.name === RECALL_MEMORY_TOOL_NAME) {
            const parsed = parseToolArguments(call.arguments)
            const inputSummary = parsed.ok
              ? summarizeToolInput(parsed.value)
              : summarizeToolInput({ raw: call.arguments })
            const base = {
              callId: call.id,
              toolName: call.name,
              serverName: MEMORY_TOOL_SERVER_NAME,
              kind: 'BUILTIN' as const,
            }
            emitToolCard({ ...base, status: 'RUNNING', inputSummary })
            await input.updateSnapshot({ currentTool: call.name })
            const outcome = await executeRecallMemoryTool({
              userId: conversationRow.userId,
              agentId,
              arguments: call.arguments,
            })
            const status: ToolCallStatus = outcome.isError ? 'ERROR' : 'SUCCESS'
            const finished = { ...base, status, inputSummary, output: outcome.output }
            emitToolCard(finished)
            toolRecords.push({ ...withToolTextOffset(finished), arguments: call.arguments })
            outcomes.push({ callId: call.id, text: outcome.output, isError: outcome.isError })
            continue
          }

          const route = catalog.routes[call.name]
          // `serverName` 从目录取（**不依赖执行成功**：失败时卡片也要显示"来自哪台 server"）
          const serverName = route === undefined ? '' : (serverNameById.get(route.serverId) ?? '')
          /**
           * 卡片与落库记录共用的那几列（`status` / `output` / `errorCode` 逐条不同）。
           *
           * ⚠️ **刻意不含 `arguments`**：SSE 的 `tool_call` payload 由
           * `toolCallRecordSchema.omit({ arguments: true })` 派生（完整入参**只留档、不上线**，见
           * `shared/src/conversation.ts`），而 `emit()` **序列化的是原对象、不是 `parsed.data`**
           * （zod 的 strip 只在 `parsed.data` 上生效）⇒ 一旦把 `arguments` 混进 payload 对象，
           * 它就会**原样出现在流里**。所以完整入参只在**落库那一份**上补（见下面 `toolRecords.push`）。
           *
           * ⚠️ **`serverId` 是 P0-2-11 加的**（`shared#toolCallRecordSchema` 的注释写了理由）：
           * 前端工具卡的「去配置凭据」要跳到 `/settings/credentials?serverId=…`，而 `serverName` 只是展示名。
           * 它与 `serverName` **同源地**取自目录（`route.serverId`）⇒ 两者要么都在、要么都不在；
           * `route === undefined`（模型报了一个我们没下发的工具名，见下面那段收尾）时两个都缺 ——
           * 那时卡片本来就没有"哪台 server"可指，跳转按钮也不会出现。
           */
          const base = {
            callId: call.id,
            toolName: call.name,
            serverName,
            ...(route === undefined ? {} : { serverId: route.serverId }),
            kind: 'MCP' as const,
          }
          const parsed = parseToolArguments(call.arguments)
          // 摘要取**解析后**的参数（与真的要发出去的那份一致）；解析失败时退回原串（如实展示）
          const inputSummary = parsed.ok
            ? summarizeToolInput(parsed.value)
            : summarizeToolInput({ raw: call.arguments })

          /**
           * ⚠️⚠️ **P0-2-10 的挂起点（原"接回点"）—— 危险工具必须先拿到用户确认才执行。**
           *
           * 位置是刻意的：**在取凭据、发 `RUNNING` 卡之前**。晚一步的后果是"确认卡上已经写着
           * 『运行中』、工具也已经发出去了"，而确认的全部意义就是"发出去之前问一句"。
           *
           * 三条判据（每条都对应一种"问了或没问都不该发生"的情形）：
           *   · **要不要问**读的是 `route.dangerous` —— 判定本身**已在 P0-2-9 做好**
           *     （`mcp/risk.ts`，判定表见 `02` §9.9）⇒ 本处**不再判一次**（两处判 = 迟早有一处先腐烂）。
           *   · **只对"本来能执行"的调用发问**：`route === undefined`（模型编了个名字）与
           *     `!parsed.ok`（参数不是合法 JSON）两条路**无论如何都不会执行任何东西** ——
           *     让用户在那种时候点一次确认，是在为一个必然失败的调用付交互成本。
           *   · **答案不是"确认"就不执行**（三种结局见 `ConfirmDecision`），但**这一轮不失败**：
           *     回填一条"未执行"的结果给模型，让它自己决定怎么说 —— 与 P0-2-8 门槛 2 同一条形态
           *     （`01` §3.6 的"取消后流程可继续"）。
           */
          /**
           * 🔧 反复弹卡修复：只有"本轮还没拒过这个工具"时才真的弹卡。
           *   · 已经拒过（或超时过）⇒ 直接按 `REJECTED` 处理，**不再弹第二张卡**；
           *   · 第一次遇到 ⇒ 弹卡等应答；应答是"取消 / 超时"则把工具名记进 `blockedToolNames`，
           *     使模型的后续同名请求走上面那条"不弹卡"分支。
           */
          let blocked: ConfirmDecision | null = null
          /**
           * 本次调用是否**已经成功执行过同一件事**（工具名 + 规范化入参都相同，见
           * `executedDangerousCalls`）。命中时**仍然弹卡**，但换成"这是重复执行"的措辞 ——
           * 由用户决定要不要再执行一次（拒绝即不执行，且之后同名同参不再反复打扰）。
           *
           * ⚠️ 不设独立变量：重复与否只影响**那张卡怎么问**（`duplicate: true`），
           * 执行与否仍完全由 `blocked` 决定 —— 少一个状态就少一处"卡上说重复、实际又跑了一遍"。
           */
          if (route !== undefined && parsed.ok && route.dangerous) {
            const fingerprint = fingerprintArguments(call.arguments)
            const alreadyExecuted = executedDangerousCalls.get(call.name)?.has(fingerprint) === true
            const batchKey = `${call.name}\u0000${fingerprint}`
            const decided = decidedInThisRound.get(batchKey)
            if (decided !== undefined) {
              /**
               * 同一条回复里已经有**完全相同**的调用被裁决过 ⇒ 不再打扰用户，直接沿用结论。
               * `callId` 不同（每次调用是独立的），所以执行/回填各走各的，只是不重复问。
               */
              blocked = decided.decision
              logger.info(
                { conversationId, agentId, toolName: call.name, reusedFrom: decided.callId, decision: decided.decision },
                '同一条回复里已有相同参数的同名危险调用被裁决过 ⇒ 不再弹确认卡，沿用同一结论',
              )
            } else if (blockedToolNames.has(call.name)) {
              blocked = 'REJECTED'
              decidedInThisRound.set(batchKey, { decision: 'REJECTED', callId: call.id })
              logger.info(
                { conversationId, agentId, toolName: call.name },
                '该工具本轮已被用户取消/超时，模型再次请求 ⇒ 不再弹确认卡，直接按取消处理',
              )
            } else if (alreadyExecuted) {
              const decision = await input.awaitConfirm({
                source: 'PLATFORM',
                toolName: call.name,
                inputSummary,
                duplicate: true,
              })
              logger.info(
                { conversationId, agentId, toolName: call.name, decision },
                '模型要求重复执行本轮已成功的危险工具 ⇒ 已向用户二次确认（措辞为"重复执行"）',
              )
              if (decision === 'CONFIRMED') {
                blocked = 'CONFIRMED'
              } else {
                blocked = 'REJECTED'
                blockedToolNames.add(call.name)
              }
              decidedInThisRound.set(batchKey, { decision: blocked, callId: call.id })
            } else {
              blocked = await input.awaitConfirm({ source: 'PLATFORM', toolName: call.name, inputSummary })
              // 取消与超时都意味着"这一轮不该再为它弹卡"（见 `blockedToolNames` 的注释）
              if (blocked === 'REJECTED' || blocked === 'TIMEOUT') blockedToolNames.add(call.name)
              // 记住这次裁决：同一条回复里**同参同名**的后续调用不再重复问
              decidedInThisRound.set(batchKey, { decision: blocked, callId: call.id })
            }
          }
          const blockedOutput =
            blocked === null || blocked === 'CONFIRMED'
              ? null
              : blocked === 'TIMEOUT'
                ? TOOL_CONFIRM_TIMEOUT_OUTPUT
                : TOOL_CONFIRM_REJECTED_OUTPUT

          /**
           * 同一次调用的"二次确认去重"（`docs/08-…` §8）：本次调用已经过 PLATFORM 卡且用户确认了
           * （`route.dangerous` 为真且 `blocked === 'CONFIRMED'`）⇒ 同一调用途中的服务端
           * elicitation / `input_required` **自动 accept、不再弹第二张卡** —— 用户已经为
           * "执行这个危险工具"确认过一次。非危险工具（没弹过 PLATFORM 卡）不受影响，服务端卡照弹。
           */
          const platformConfirmed =
            route !== undefined && parsed.ok && route.dangerous && blocked === 'CONFIRMED'

          /**
           * 被用户拦下的调用**不发 `RUNNING` 卡**：那张卡的含义是"已经在跑"，而它其实没跑过。
           * 前端按 `callId` upsert（`shared#toolCallRecordSchema`）⇒ 只发那最后一张 ERROR 卡就够，
           * 不会出现"先运行中、再取消"的假状态流转。
           */
          if (blockedOutput === null) {
            emitToolCard({ ...base, status: 'RUNNING', inputSummary })
            await input.updateSnapshot({ currentTool: call.name })
          }

          let status: ToolCallStatus = 'SUCCESS'
          let output: string
          let errorCode: ErrorCode | undefined
          let isError = false

          if (blockedOutput !== null) {
            status = 'ERROR'
            isError = true
            output = blockedOutput
          } else if (route === undefined) {
            status = 'ERROR'
            isError = true
            output =
              `工具调用失败：本轮没有向模型提供名为「${call.name}」的工具` +
              '（可能是模型自己编的名字，或该工具所属的 MCP server 已被解绑）。'
          } else if (!parsed.ok) {
            status = 'ERROR'
            isError = true
            // 回填原参数（截断过）：模型据此改一次往往就成了 —— 这才是"失败可自愈"的形态
            output = `工具调用失败：${parsed.reason}。模型给出的原文：${truncateToolResult(call.arguments)}`
          } else {
            try {
              /**
               * server 反向 elicitation（`tools/call` 途中的 `elicitation/create`）⇒
               * **同一个挂起原语**（`06` P0-2-10 坑预判 1）：前端只有一种确认卡形态，
               * 所以两条来源都发 `confirm` 事件、都由 `POST /:id/confirm` 应答，
               * 差别只在 payload 的 `source`（决定前端那句话怎么写）。
               *
               * 三条映射口径（MCP 的 `ElicitResult.action` 只有这三个值）：
               *   · 用户确认 ⇒ `accept` —— P0 只有确认/取消二元语义（`02` §六 第 4 步明写
               *     "不做自由输入表单"）。⚠️ **v2 起（2026-07-28 的 `input_required`）：
               *     服务端的确认表单要求 accept 带表单值**（apitest 的 `mrtrGate` 读
               *     `acceptedContent(...,'confirm').confirm === true`），裸 accept 会被它
               *     当成 decline/cancel ⇒ 删除在服务端直接失败。P0 不做自由输入，只填
               *     "布尔 confirm"这一种表单（见 `confirmFormContent`）；对不上就仍不带 content；
               *   · 用户取消 ⇒ `decline`（MCP 的语义是"用户明确拒绝"）；
               *   · **超时 ⇒ `cancel`**（语义是"用户没给出答复就结束了"）——
               *     与 `decline` 分开，是因为服务端可能对这两种的处理不同。
               *
               * ⚠️ **与 `PLATFORM` 的挂起不同：拒答之后工具照常执行完** —— 那是服务端自己的
               * elicitation 流程（它拿到 `decline`/`cancel` 之后怎么做是它的事），
               * 我方不替它决定"这一条工具算不算没执行"（`isError` 由服务端回什么就是什么）。
               * ⚠️ 中断（用户点停止）在这里翻成 `cancel` 而不是抛出去：让上游收到一个**正常的**
               * 答复（它不会看到一个协议错误），而本轮的收尾由**信号**负责 —— 紧接着的下一次
               * 上游调用会以 `LlmAbortError` 结束，`chatBot` 据此按 `STOPPED` 收尾。
               */
              const onElicit = async (request: McpElicitRequest): Promise<McpElicitReply> => {
                // 同一次调用已过 PLATFORM 确认卡 ⇒ 服务端再问的那一次自动 accept（不弹第二张卡）。
                // 用户已经为"执行这个危险工具"确认过一次；服务端的 elicitation 只是它自己的确认回合
                // （`docs/08-…` §8 的去重）。应答形状与手动确认后的 accept 完全一致（含布尔 confirm 表单值）。
                if (platformConfirmed) {
                  logger.info(
                    {
                      conversationId,
                      agentId,
                      toolName: call.name,
                      serverName,
                      message: request.message,
                    },
                    '同一次调用已过 PLATFORM 确认卡 ⇒ 服务端 elicitation 自动 accept（不弹第二张卡）',
                  )
                  const content = confirmFormContent(request.requestedSchema)
                  return content === null ? { action: 'accept' } : { action: 'accept', content }
                }
                let decision: ConfirmDecision
                try {
                  decision = await input.awaitConfirm({
                    source: 'SERVER',
                    toolName: call.name,
                    // 服务端给的那句话原样给用户看（`02` §9.3：elicitation 请求 → confirm 事件挂起）
                    inputSummary: request.message,
                  })
                } catch (error) {
                  if (error instanceof ChatStoppedError) return { action: 'cancel' }
                  throw error
                }
                if (decision === 'CONFIRMED') {
                  const content = confirmFormContent(request.requestedSchema)
                  return content === null ? { action: 'accept' } : { action: 'accept', content }
                }
                return decision === 'TIMEOUT' ? { action: 'cancel' } : { action: 'decline' }
              }

              const execution = await executeMcpToolCall({
                serverId: route.serverId,
                viewer: await resolveViewer(),
                // ⚠️ MCP 侧的**原始**工具名（`routes` 里那个），不是下发给模型的 `call.name`
                toolName: route.toolName,
                args: parsed.value,
                signal,
                onElicit,
              })
              isError = execution.isError
              status = execution.isError ? 'ERROR' : 'SUCCESS'
              output = truncateToolResult(execution.text)
              /**
               * 只有**真成功**才记账（失败要允许模型改完再试，那是正常自愈）：
               * 记住"这个名字 + 这份参数已执行过"，供上面那次"重复执行"二次确认使用。
               */
              if (!execution.isError && route.dangerous) {
                const fingerprint = fingerprintArguments(call.arguments)
                const seen = executedDangerousCalls.get(call.name) ?? new Set<string>()
                seen.add(fingerprint)
                executedDangerousCalls.set(call.name, seen)
              }
            } catch (error) {
              // 用户的「停止」**不是**工具失败 —— 它要真的中断这一轮（见文件头 ④②）
              if (error instanceof McpAbortError) throw error
              /**
               * 其余全部（缺凭据 424 / server 没了 404 / 上游 502/504）都**只是这一条工具失败**：
               * 卡片报错 + 错误文本回填，让模型自己决定怎么说（`01` §3.6"失败错误可见"的形态）。
               * 整轮失败会让用户只看到一张错误卡、拿不到任何解释 —— 比"这一轮答得不好"更差。
               */
              status = 'ERROR'
              isError = true
              errorCode = error instanceof AppError ? error.code : 'INTERNAL'
              output = truncateToolResult(
                `工具调用失败：${
                  error instanceof AppError ? error.message : DEFAULT_MESSAGE_BY_ERROR_CODE.INTERNAL
                }`,
              )
              logger.warn(
                {
                  conversationId,
                  agentId,
                  toolName: call.name,
                  mcpServerId: route.serverId,
                  errorCode,
                  err: error,
                },
                'MCP 工具执行失败（已作为错误结果回填给模型，本轮不因此失败）',
              )
            }
          }

          const finished = {
            ...base,
            status,
            inputSummary,
            output,
            ...(errorCode === undefined ? {} : { errorCode }),
          }
          emitToolCard(finished)
          // ⚠️ 完整入参**只补在落库这一份**上（`base` 里刻意没有它，见上面那段注释）——
          //    卡片要的是 `inputSummary` 摘要，而"模型到底传了什么"只有完整入参能回答。
          toolRecords.push({ ...withToolTextOffset(finished), arguments: call.arguments })
          outcomes.push({ callId: call.id, text: output, isError })
        }

        messages.push(...buildToolResultMessages(outcomes))
        // 工具段结束：`/active` 的 `currentTool` 要清掉（否则重连的人会以为还在跑那个工具）
        await input.updateSnapshot({ currentTool: null })
        toolRounds += 1
      }
    } catch (error) {
      // 中断与故障在这里**都**只是"记下来"，统一的收尾在下面（见文件头 ①）：
      // 两条路都要落库（锁丢那一路除外），只是最终发出去的帧不同
      failure = error
    }

    // ── ⑤″ 流式过滤器的收尾 + "已达工具轮数上限"的用户可见提示 ──
    //
    // 1) `flush()`：放行过滤器 `carry` 里最后那段安全文本（若它其实以工具标记开头 ⇒ 判定为半截
    //    脏文本，丢弃）。不做这一步，流结束时扣住的尾巴会**凭空少一段正文**。
    // 2) 触发过工具轮数上限时，明确告诉用户"为什么停了"：模型回吐的脏文本已被滤掉，正文可能显得
    //    没头没尾，这一句是唯一的解释来源（见 `chatContext.ts#toolLoopLimitUserNotice`）。
    //    ⚠️ 只在**正常收尾**（无故障、未被中断）时补 —— 故障/中断下用户看到的是错误/停止卡，
    //    再叠一句"工具达上限"会让人误判这一轮到底是哪种结局。
    const trailing = toolTextFilter.flush()
    if (trailing !== '') {
      assistantText += trailing
      enqueue({ name: 'delta', data: { text: trailing } })
    }
    if (limitReached && failure === null && abortReasonOf(signal) === undefined) {
      const notice = toolLoopLimitUserNotice(limitRounds)
      assistantText += notice
      enqueue({ name: 'delta', data: { text: notice } })
    }
    /**
     * 3) **收尾一致性核对**（2026-10-22）：本轮有工具失败/被取消时，正文若仍写着"创建成功"
     *    就是事实错误（实测三个调用全失败，正文却给了"成功 ✅ + 一个早已被删的环境 ID"）。
     *    提示词挡不住这类复述（模型见过一次成功就会沿用），所以按**结构化事实**补一句更正。
     *    ⚠️ 只在正常收尾时加（故障/中断下用户看到的是错误/停止卡，再叠一句会混淆结局）。
     */
    if (failure === null && abortReasonOf(signal) === undefined) {
      const notice = failedToolNotice(failedToolNamesOf(toolRecords))
      if (notice !== '') {
        assistantText += notice
        enqueue({ name: 'delta', data: { text: notice } })
      }
    }

    // ── ⑤′ 引用卡：只在回答**真的引用了某篇文档**时才发（产品反馈 2026-09-30）──
    //
    // 判据与筛选在 `toUsedCitationItems`（纯函数）：回答里出现某个命中的文档名 ⇒ 算它被引用；
    // 按文档去重；回答为空则一条都不发。**不再**"检索到几条就发几条"。
    // ⚠️ 经**串行队列**发（不是直接 `await input.emit`）：此刻队列里可能还压着没写完的 `delta`，
    //    直接 emit 会插队、让引用卡跑到正文前面。`enqueue` 保证它排在正文之后、`done` 之前。
    citations = toUsedCitationItems(searchHits, assistantText)
    if (citations.length > 0) {
      enqueue({ name: 'citations', data: { items: citations } })
    }

    await emitChain

    // ── ⑥ 收尾 ──
    //
    // 三种情形的分流（**顺序即优先级**）：
    //   · 锁丢了 → 一个字都不写库 + 把异常交给出口层（下面第一支）
    //   · 故障（上游报错 / 非中断异常）→ **已生成的内容照样落库**，然后抛出去走 `error` 帧
    //   · 中断（用户停止 / 客户端断开）→ 落库 + 返回 `STOPPED`（`messageId` 因此能带上，
    //     而"让出口层兜底发 `done{STOPPED, messageId:null}`"会把已落库的那条丢掉）
    const stopReason = abortReasonOf(signal)
    if (stopReason === 'lock-lost') {
      logger.warn(
        { conversationId, agentId, generatedChars: assistantText.length },
        '活跃流锁已丢失，本轮不落库（避免与另一个流抢同一份历史）',
      )
      // ⚠️ **优先抛 `signal.reason`（那个 `ChatStoppedError`），而不是 `failure`**：
      //    锁丢时上游调用往往**正好也被中断**（出口层的 abort 会掐断在飞的那次 `fetch`），
      //    于是 `failure` 很可能是 `LlmAbortError` —— 一个**没有用户文案**的技术异常。
      //    抛错对象选错，用户看到的就从"会话状态异常，…请重新发送消息"（可行动的建议）
      //    退化成"服务内部错误"（`fail()` 只对 `AppError` / `ChatStoppedError` 放行 message）。
      //    📌 这条是**全量回归**抓到的：`verify:chat-stream` 的 E 组断言的是**文案**，不是状态码。
      throw signal.reason instanceof ChatStoppedError ? signal.reason : (failure ?? (signal.reason as Error))
    }

    /** 中断：信号里记了原因，或上游是以"调用方中断"结束的 */
    const interrupted = stopReason !== undefined || failure instanceof LlmAbortError
    /**
     * 故障：**不是**中止类错误。
     *
     * ⚠️ 两者可能同时成立（用户点停止的同一刻上游正好报错）⇒ 以故障为准：
     * 把"上游坏了"说成"你点了停止"会让用户去重试一个根本不通的链路（`01` 决策 15 的反面）。
     */
    const fatal = failure !== null && !(failure instanceof LlmAbortError)
    if (fatal) {
      logger.warn(
        { conversationId, agentId, err: failure, stopReason: stopReason ?? null, generatedChars: assistantText.length },
        '本轮生成失败（已生成的内容仍会落库，供刷新后查看）',
      )
    }

    // 本轮墙钟耗时：取**一次**、三处共用（落库到 content.durationMs / done.usage / 结束日志）
    const roundDurationMs = Date.now() - requestedAtMs
    const messageId = await persistRoundQuietly({
      conversationId,
      content,
      // 附件（P1-4）：随用户消息落库，刷新后用户气泡里仍能看到当时带过什么
      attachments: attachmentItemsOf(input.attachments),
      assistantText,
      thinkingSegments,
      citations,
      toolRecords,
      // 本轮真的注入过上下文的插话（2026-10-21；撤回的从未进这里）
      steers,
      // 产品优化 2026-09-29：把"本轮实际用的模型"记进助手消息的 content.model 段，
      // 重进会话时头部模型选择器据此回显（`input.target` 就是闸门解析出来的那个目标）。
      model: {
        modelId: input.target.modelId,
        modelName: input.target.modelName,
        modelLabel: input.target.label,
      },
      durationMs: roundDurationMs,
      usage: totalUsage,
      // ── 计量行（P1-7）：ChatBot 也写 `usage_records` ──
      // P0-3-12 留的接回点就是这里（见文件头 ③）。口径与 TaskAgent 一致：**这一轮真的发生过**
      // 才写（前置失败 / 锁丢都在本函数之前抛出去了）；token 取不到就 `null`，不编 0；
      // `rounds` = 本轮上游请求轮数（`upstreamRounds`，含工具循环）、`durationMs` = 本轮墙钟。
      usageRecord: {
        model: input.target.modelName,
        tokensIn: totalUsage?.tokensIn ?? null,
        tokensOut: totalUsage?.tokensOut ?? null,
        durationMs: roundDurationMs,
        rounds: upstreamRounds,
        createdAt: new Date(),
        // P1-22 · X1：开放平台发起的那一轮标 `OPEN_API` + Key id；内部本轮不传 ⇒ 库默认 INTERNAL/NULL
        ...(input.openKeyId === undefined
          ? {}
          : { channel: 'OPEN_API' as const, openKeyId: input.openKeyId }),
      },
      logger,
    })

    if (emitFailure !== undefined) throw emitFailure
    if (fatal) throw failure

    // ── 长期记忆提取（P1-8）：**落库之后**、与 bot 类型无关（见 `memoryExtract.ts`）──
    // 只对正常/被停止的一轮做（`fatal` 已抛出去）：显式"记住"、偏好建议、显式"忘掉"都在这里发生。
    await runMemoryExtraction({
      conversationId,
      userId: conversationRow.userId,
      agentId,
      userText: content,
      assistantText,
      enabled: memorySettings.enabled,
      autoExtract: memorySettings.autoExtract,
      fullAuto: memorySettings.fullAuto,
      conversationExcluded: conversationRow.memoryExcluded,
      // 画像模型归一用它解析上游目标（与本轮对话同一个模型）
      modelId: input.target.modelId,
    })

    const finishReason = interrupted ? 'STOPPED' : 'COMPLETE'
    if (!interrupted && summary !== null && summary.rawFinishReason !== null && summary.rawFinishReason !== 'stop') {
      // `length`（被 max_tokens 截断）/ `content_filter` 之类：契约里没有对应的 finishReason
      // （SSE 契约只有 COMPLETE|STOPPED|ERROR）⇒ 如实按 COMPLETE 收尾，但**必须留痕**，
      // 否则"回答被腰斩"在服务端没有任何线索（`02` §6.1：归一化会丢掉这个决策信息）
      logger.warn(
        { conversationId, rawFinishReason: summary.rawFinishReason, deltaCount: totalDeltas },
        '上游的结束原因不是 stop（回答可能被截断），契约里按 COMPLETE 收尾',
      )
    }
    if (interrupted) {
      logger.info(
        { conversationId, agentId, stopReason: stopReason ?? null, messageId },
        '本轮被中断收尾（已生成内容已落库）',
      )
    }

    logger.info(
      {
        conversationId,
        agentId,
        modelId: input.target.modelId,
        finishReason,
        messageId,
        citations: citations.length,
        // 工具循环的三条实况：调过几次工具 / 下发了几个工具 / 上游共流了几轮
        toolCalls: toolRecords.length,
        tools: catalog.tools.length,
        upstreamRounds,
        deltaCount: totalDeltas,
        durationMs: roundDurationMs,
        // ⚠️ 多轮的**总**用量（`sumUsages`）；某次上游没给 usage ⇒ 该字段为 `null`（不知道就不编）
        tokensIn: totalUsage?.tokensIn ?? null,
        tokensOut: totalUsage?.tokensOut ?? null,
      },
      'ChatBot 本轮结束',
    )

    return {
      messageId,
      finishReason,
      // ⚠️ 始终给对象（token 各自可空）：这样"总耗时"在流式与刷新后历史**两条来源一致**。
      //   `totalUsage === null`（上游没报 usage）不等于"没有上游调用"—— ChatBot 走到 done 必然调过上游，
      //   所以这里不能回 null（回 null 会让流式侧不显示耗时、历史侧却显示，两处长相不一致）。
      usage: {
        tokensIn: totalUsage?.tokensIn ?? null,
        tokensOut: totalUsage?.tokensOut ?? null,
        durationMs: roundDurationMs,
      },
    }
  } finally {
    // 中途插话（P1-20）：通道活得比一轮久 ⇒ 本轮收尾必须退订（与 TaskAgent 退订 bridge 订阅同款）。
    unsubscribeSteer?.()
    unsubscribeSteerCancel?.()
    release()
  }
}

/**
 * ⚠️ `persistRoundQuietly()` 与它的入参类型自 **P0-3-6** 起搬到了 `persist.ts`。
 *
 * 理由：**两个编排器**（本文件的 ChatBot、`taskAgent.ts` 的 TaskAgent）收尾时要落同一件事，
 * 而"助手消息什么时候该写"这类判据在两处各写一份必然有一处先腐烂（`06` §六 第 ⑰ 条）。
 * 行为**逐字未变**（只搬位置 + 把 `usage` 的入参收窄成 `RoundUsage`）——
 * 想核对时看 `git log -p -- backend/src/orchestrator/chatBot.ts` 里删除的那一段。
 */

/**
 * 二进制确认表单 → accept 时要回填的 `content`。
 *
 * 现代协议（2026-07-28 的 `input_required`）下，服务端（如 apitest 的 MRTR）用**表单式**
 * elicitation 请求确认，`requestedSchema` 是 `{type:'object', properties:{confirm:{type:'boolean'}},
 * required:['confirm']}`，其 `mrtrGate` 读的是 `acceptedContent(...,'confirm').confirm === true`。
 * P0 不做自由输入，只认这一种"布尔 confirm"表单；schema 形状对不上就返回 `null`
 * （保持裸 accept，legacy 反向通道的旧行为不变）。
 */
function confirmFormContent(schema: unknown): Record<string, boolean> | null {
  const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
  if (!isPlainObject(schema)) return null
  if (schema.type !== 'object') return null
  const properties = schema.properties
  if (!isPlainObject(properties)) return null
  const confirm = properties.confirm
  if (!isPlainObject(confirm) || confirm.type !== 'boolean') return null
  return { confirm: true }
}

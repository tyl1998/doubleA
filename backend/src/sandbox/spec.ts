/**
 * 沙箱的「名字 · 标签 · 创建规格」（P0-3-2）
 *
 * 依据：`docs/子方案/沙箱与引擎集成.md` §四 1（会话即容器 / label 契约）、§四 2（资源与文件系统）、
 *      §九 1（具名卷，`docker rm` 必须带 `-v`）、§二（数值常量总表）
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么单独一个文件：**这里全是纯函数**
 * ─────────────────────────────────────────────────────────────────────
 * 本文件**不 import `dockerode`、不 import `config`、不碰 Redis**（只用 `import type` 拿它的类型，
 * 编译后被抹掉）—— 于是"标签怎么拼、容器名怎么算、孤儿怎么判、该给容器哪些环境变量"这些
 * **唯一判据**可以在不连 Docker、不连库的情况下逐条比对（同一手法见 `orchestrator/semaphore.ts`
 * 与 `pipeline/chunk/`）。带副作用的动作（真建容器 / 真删卷 / 解密 Key）在 `docker.ts`、
 * `manager.ts`、`llm.ts`。
 *
 * ⚠️ P0-3-4 起本文件有了**唯一一个值 import**（`@doubulea/shared` 的 `DEFAULT_UPSTREAM_PROTOCOL`，
 * 用于 LLM 协议 → pi api 名的回落）。它仍然是纯函数文件（无 IO、不读配置），但"零 import"
 * 这句话不再逐字成立 —— 记在这里免得下一个人以为这里忽然允许引业务模块了。
 *
 * ─────────────────────────────────────────────────────────────────────
 * ★ label 是"这东西是不是我们的"的**唯一判据**（`子方案③` §四 1 原文）
 * ─────────────────────────────────────────────────────────────────────
 * `sandboxes` 表**不是**归属判据：后端崩在「容器已建、行还没写」之间时，表里没有它、而 label 在。
 * 于是：
 *   · **label 回答"是不是我们的"** ⇒ 对账器（`reaper.ts`）列容器/卷**只按这组 label 列**；
 *   · **表回答"该不该活着"**（`RUNNING` / 宽限期内的 `CREATING`）⇒ 对账器再拿它做第二问。
 * 两个问题都要问，但**不能互相替代** —— 漏打一个 label 就等于清道夫看不见它（§四 1 原话）。
 */

import {
  DEFAULT_UPSTREAM_PROTOCOL,
  SANDBOX_SPEC_AGENT_TOOLS_DIR,
  SANDBOX_SPEC_SKILLS_DIR,
  SANDBOX_SPEC_TOOLBOX_DIR,
  SANDBOX_SPEC_WORK_DIR,
  sandboxEnvContinuation,
  sandboxEnvPathPrefix,
  type ReasoningChoice,
  type ReasoningLevel,
  type SandboxAgentRef,
  type SandboxSpec,
  type UpstreamProtocol,
} from '@doubulea/shared'

/** 沙箱专用 internal bridge 的名字（由 host 负责创建 / 校验；控制面只把它写进 `SandboxSpec`） */
export const SANDBOX_NETWORK_NAME = 'doubulea-sandbox'

/** 角色标签的键：值恒为 {@link SANDBOX_ROLE}（`doubulea.role=sandbox`） */
export const SANDBOX_LABEL_ROLE = 'doubulea.role'
/** 会话标签的键：值 = `conversations.id`（UUID）。**对账器按它把容器/卷归到会话上** */
export const SANDBOX_LABEL_CONVERSATION = 'doubulea.conversation'
/**
 * 模型标签的键：值 = `agents.model_id`（UUID）。
 *
 * ★ P0-3-4 新增，用途只有一个：**复用容器前判"里面那份 Key/端点还是不是这一轮的"**。
 * 同一会话的多轮消息复用同一个容器（§四 1），而 Agent 的模型**可以被改**
 * （`PATCH /api/agents/:id`）—— 模型一改，容器环境里的 Key、baseUrl、模型名就全是旧的，
 * 而 `sandboxes` 表与 Docker 都不会报任何错（症状：改了模型，下一轮还在用旧的调，账单与
 * 回答都不是你以为的那家）。
 *
 * ⚠️ 与 {@link SANDBOX_LABEL_STARTED_AT} 一样，它**不参与对账判据**（"该不该活着"仍只看
 * {@link keepSandboxObject}）；缺这个标签的容器**不算孤儿**，但要**重建**（见 `manager.ts`）——
 * 判据读不出来时"重建"是唯一安全的选择，与对账器"标签读不出来也删"同一条推理。
 */
export const SANDBOX_LABEL_MODEL = 'doubulea.model'
/**
 * 会话**运行时**标签的键：值 = `conversations.runtime`（P1-17a）。
 *
 * 用途与 {@link SANDBOX_LABEL_MODEL} 同族：**复用容器前判"里面那套运行时还是不是这一轮的"**。
 * 用户改了会话运行时（`POST /api/conversations/:id/runtime`）后，旧容器里是上一个运行时的镜像
 * （可能没有 node / python / go …），而 Docker 与账本都不报错 ⇒ 必须按标签**回收重建**。
 * ⚠️ 它**不参与对账判据**（"该不该活着"仍只看 {@link keepSandboxObject}）；缺标签的旧容器
 * 只按"标签读不出来 ⇒ 重建"处理。
 */
export const SANDBOX_LABEL_RUNTIME = 'doubulea.runtime'
/**
 * **镜像 tag**标签的键：值 = 建容器时用的具体镜像 ref（如 `doubulea/sandbox-runtime:python-1`）。
 *
 * 用途：**复用容器前判"这个容器用的还是不是当前部署的那份镜像"**（P1-17a 的收紧）。
 * 为什么需要它：`doubulea.runtime` 只记**栈枚举**；同一栈换了 digest（`release.json` 重建）而栈名
 * 没变 ⇒ 只比栈会让**已在跑的容器继续用旧镜像**（改了没生效，本仓最怕的静默无操作）。
 * 比实际镜像 ref（`{repo}@{digest}`）就会把这种情况判成"不一致 ⇒ 回收重建"。
 * ⚠️ 同样**不参与对账判据**（"该不该活着"仍只看 {@link keepSandboxObject}）。
 */
export const SANDBOX_LABEL_IMAGE = 'doubulea.image'
/**
 * 启动时刻标签的键：值 = ISO 字符串。
 * ⚠️ 它**不是**空闲回收的判据 —— 判据是库里的 `sandboxes.last_active_at`（"最后一次**引擎事件**"，
 * 见 `schema.prisma` 的 Sandbox 注释）。这个标签只用于排障（`docker inspect` 时人眼能看出
 * "这个容器是哪一轮起的"），写在这里是为了避免下一个人误以为它参与判定。
 */
export const SANDBOX_LABEL_STARTED_AT = 'doubulea.startedAt'

/** 角色标签的值 */
export const SANDBOX_ROLE = 'sandbox'

/** 容器内工作目录 = 工作区 bind 的挂载点（`子方案③` §四 2：产物唯一落点） */
export const SANDBOX_WORK_DIR = '/work'

/**
 * 非 root 用户的 HOME（镜像里 `useradd --create-home` 建的）。
 *
 * ⚠️ P0-3-3 为什么要给它挂一个 tmpfs：rootfs 只读（`ReadonlyRootfs: true`）⇒ `/home/agent`
 * 变得不可写，而 python / node 工具链都会往 HOME 里写东西（缓存、`~/.config`）。镜像里
 * `--create-home` 的注释早就写明"rootfs 只读时靠 tmpfs，见 P0-3-3"，这里就是那一步。
 * ⚠️ **挂 tmpfs 会盖住镜像目录的属主** ⇒ 必须显式给 `uid`/`gid`，否则新目录是 `root:root`，
 * 以 `agent` 身份跑起来的容器**写自己的 HOME 会 EACCES**（P0-3-3 实测到的第一版形态）。
 */
export const SANDBOX_AGENT_HOME = '/home/agent'

/**
 * 容器内 Skill 目录的挂载点（P1-24b-1）—— `$HOME/.skills`，只读。
 *
 * ⚠️ **跨边界契约**：b-2 的容器 `skills` 扩展与 b-3 的脚本约定（`$SKILL_DIR/scripts/...`）
 * 都逐字用它（`current/<slug>` → 那一版目录）。宿主侧对应 `{SKILL_RUNTIME_ROOT}/{conversationId}`。
 * ⚠️ 它在 `$HOME` 之下：`$HOME` 已被 tmpfs 覆盖（见 `buildSandboxContainerSpec` 的 `Tmpfs`），
 * 再叠一条 bind 进同一个目录是**允许的**（bind 挂在 tmpfs 之上），但**目录必须先由后端建好**
 * （见 `manager.ts#ensureSkillRuntimeDir`），否则 Docker 静默建一个 root:root 的 0600 空目录，
 * 容器内 agent 读不到且不报错。
 */
export const SANDBOX_SKILLS_DIR = `${SANDBOX_AGENT_HOME}/.skills`

/**
 * 镜像内 `agent` 用户的 uid/gid。
 *
 * ⚠️ 这是**镜像与运行时之间的契约**（不是随手写的 magic number）：`infra/sandbox/base/Dockerfile`
 * 用 `useradd --uid 10001` 把 uid **钉死**，理由见那里的注释（具名卷的属主靠它）。
 * 两处必须一致 —— 改了 Dockerfile 就要改这里，否则上面那条 tmpfs 的属主会指错人。
 */
export const SANDBOX_AGENT_UID = 10001

/** UUID 形态检查（只用来校验 label 里的会话 id 是不是我们写进去的那种；不做 RFC 全量校验） */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

/** 一个沙箱对象（容器或卷）身上那组标签 */
export interface SandboxLabels {
  conversationId: string
  startedAt: string
  /**
   * 这一轮模型（`agents.model_id`）。见 {@link SANDBOX_LABEL_MODEL}。
   * 可选：P0-3-4 之前建的容器与**所有卷**都没有这个标签（卷不带模型语义）。
   */
  modelId?: string
  /**
   * 这一轮运行时（`conversations.runtime`）。见 {@link SANDBOX_LABEL_RUNTIME}。
   * 可选：P1-17a 之前建的容器与**所有卷**都没有这个标签。
   */
  runtime?: string
  /**
   * 建容器时用的**镜像 ref**。见 {@link SANDBOX_LABEL_IMAGE}。
   * 可选：P1-17a 之前建的容器与**所有卷**都没有这个标签。
   */
  image?: string
}

/** 拼出容器/卷要打的那组标签（容器与卷**用同一组**：对账器可以拿同一个谓词处理两者） */
export function sandboxLabels(input: {
  conversationId: string
  startedAt: Date
  modelId?: string
  runtime?: string
  image?: string
}): Record<string, string> {
  const labels: Record<string, string> = {
    [SANDBOX_LABEL_ROLE]: SANDBOX_ROLE,
    [SANDBOX_LABEL_CONVERSATION]: input.conversationId,
    [SANDBOX_LABEL_STARTED_AT]: input.startedAt.toISOString(),
  }
  // 空串按"没有"处理（`docker` 的标签值可以为空串，但空串读回来在语义上与缺失等价 ⇒
  // 别在标签里制造两种"没有"）
  if (input.modelId !== undefined && input.modelId !== '') labels[SANDBOX_LABEL_MODEL] = input.modelId
  if (input.runtime !== undefined && input.runtime !== '') labels[SANDBOX_LABEL_RUNTIME] = input.runtime
  if (input.image !== undefined && input.image !== '') labels[SANDBOX_LABEL_IMAGE] = input.image
  return labels
}

/**
 * `listContainers` 的过滤条件：**只列我们的**。
 * 一处定义、多处使用，免得"容器按 label 列、卷按名字前缀列"这种两套判据悄悄分叉。
 */
export function sandboxFilter(): { label: string[] } {
  return { label: [`${SANDBOX_LABEL_ROLE}=${SANDBOX_ROLE}`] }
}

/**
 * 从对象的标签里解出"它是谁的"。
 *
 * 返回 `undefined` 的两种情形**必须分开对待**（对账器会按"不认识的也删"处理，理由见那里）：
 *   · 角色标签不对/缺失 ⇒ 这压根不是本轮 label 体系的东西；
 *   · 会话标签缺失或不是 UUID ⇒ 打标签的代码有 bug（或有人手工 `docker run` 打了一半标签）⇒
 *     **它仍然是 `doubulea.role=sandbox`，仍然会占着磁盘与名额** ⇒ 必须能删得掉，
 *     否则就成了"看得见、判不了、删不了"的永久残留。
 */
export function readSandboxLabels(labels: Readonly<Record<string, string>> | undefined): SandboxLabels | undefined {
  if (labels === undefined) return undefined
  if (labels[SANDBOX_LABEL_ROLE] !== SANDBOX_ROLE) return undefined
  const conversationId = labels[SANDBOX_LABEL_CONVERSATION]
  if (conversationId === undefined || !UUID_RE.test(conversationId)) return undefined
  const modelId = labels[SANDBOX_LABEL_MODEL]
  const runtime = labels[SANDBOX_LABEL_RUNTIME]
  const image = labels[SANDBOX_LABEL_IMAGE]
  return {
    conversationId,
    startedAt: labels[SANDBOX_LABEL_STARTED_AT] ?? '',
    // 空串归 undefined：**"缺这个标签"与"标签是空串"必须是一种情形**（见 `sandboxLabels`）
    ...(modelId === undefined || modelId === '' ? {} : { modelId }),
    ...(runtime === undefined || runtime === '' ? {} : { runtime }),
    ...(image === undefined || image === '' ? {} : { image }),
  }
}

/**
 * 「这个对象该不该留着」—— 对账器的**唯一判据**，容器与卷共用。
 *
 * @param labels 从对象上读出来的标签（`readSandboxLabels` 的结果）
 * @param liveConversationIds 「本轮活着的会话」集合 = **会话存在且 ACTIVE** ∩
 *        （有 `RUNNING` 行 ∪ 有宽限期内的 `CREATING` 行）。集合怎么算见 `reaper.ts`。
 *
 * 三档结论：
 *   · 标签读不出来 ⇒ **不保留**（见 `readSandboxLabels` 的第二种情形）；
 *   · 标签可读、会话不在活集合里 ⇒ **不保留**（会话被删 / Agent 被软删 / 账本里没有活体行）；
 *   · 在活集合里 ⇒ 保留（空闲的那一批由 `reapIdleSandboxes()` 按 `last_active_at` 另行处理）。
 */
export function keepSandboxObject(labels: SandboxLabels | undefined, liveConversationIds: ReadonlySet<string>): boolean {
  if (labels === undefined) return false
  return liveConversationIds.has(labels.conversationId)
}

/** 造创建参数需要的输入（`config` 由调用方注入，本文件不读配置） */
export interface SandboxContainerSpecInput {
  image: string
  conversationId: string
  /**
   * ★ P1-9 / P1-25d-4：工作区**宿主目录绝对路径**（`WORKSPACE_ROOT/{conversationId}`），
   * **必填** —— 工作区只有一种存储形态：宿主 bind 目录（`{workspacePath} → /work`）。
   * 容器里的 pi 与浏览器编辑器看到**同一批字节**（Code 模式的核心，`子方案/Code模式工作区.md` §二 1）。
   *
   * ⚠️ **P1-25d-4 起不再有具名卷回退**：v1 的名卷路径已随「删具名卷残留」一起删除，host 也只接受
   * bind 目录。目录**必须已存在**（Docker bind 不会替你建，且会静默挂出一个 0600 空目录）——
   * 由调用方（`manager.ts#createSandbox`）先 `ensureWorkspaceDir`。
   */
  workspacePath: string
  /**
   * ★ P1-24b-1：Skill 宿主副本目录**绝对路径**（`{SKILL_RUNTIME_ROOT}/{conversationId}`）。
   *
   * 给了它就挂第二条第 bind（`{skillRootPath} → /home/agent/.skills`，**`ReadOnly: true`**）。
   * 只读是刻意的：容器里 agent 不该能改技能目录（改了下一轮就被 rehydrate 覆盖，而"改了没用"
   * 比"改不了"更让人困惑）；写侧只有宿主上的 `skillSync.ts`。
   *
   * ⚠️ 目录**必须已存在**（Docker bind 不建源目录、会静默挂出 0600 空目录）—— 由调用方
   * （`manager.ts#ensureSkillRuntimeDir`）先建好并对齐属主（`SANDBOX_AGENT_UID`）。
   * ⚠️ **只在容器创建时挂**：禁止 putArchive / 运行中追加 mount（只读 rootfs 下都做不到）；
   * 首次绑定 Skill 只写目录内容 + manifest，不重建容器。
   */
  skillRootPath?: string
  startedAt: Date
  /**
   * 这一轮模型（`agents.model_id`，P0-3-4）⇒ 写进标签 {@link SANDBOX_LABEL_MODEL}。
   * 可选是为了让纯函数核对与"手工起容器"两种调用都不必构造一个假 UUID。
   */
  modelId?: string
  /**
   * 这一轮运行时（`conversations.runtime`，P1-17a）⇒ 写进标签 {@link SANDBOX_LABEL_RUNTIME}。
   * 可选同理（纯函数核对 / 手工起容器）。
   */
  runtime?: string
  /** 专用 internal bridge 的**名字**（`sandbox/network.ts` 保证它存在且是我们的） */
  network: string
  /** 资源限额（值来自 `config.sandbox.limits`） */
  limits: { memMb: number; cpu: number; pids: number; tmpfsMb: number }
  /** 容器环境变量（出口①/② 的地址、代理与 **LLM 目标** 都从这里进去，见 `sandboxEgressEnv` / `sandboxLlmEnv`） */
  env: Record<string, string>
  /**
   * 覆盖镜像的 `CMD`（P0-3-5：{@link piRpcArgv} 的产物）。
   * 不给 = 用镜像默认的 `["--mode","rpc"]`（"手工 run 一个能说话的最小形态"，见 `piRpcArgv`）。
   */
  cmd?: readonly string[]
}

/**
 * 容器环境变量里的出网配置（**纯函数**，`子方案③` §四 3 的两条出口）。
 *
 * | 键 | 值 | 干什么 |
 * |----|----|--------|
 * | `HTTP_PROXY` / `HTTPS_PROXY` | `SANDBOX_EGRESS_PROXY_URL` | 出口①：容器在**内部网络**上没有公网路由 ⇒ 出公网**只可能**经这个代理 |
 * | `NO_PROXY` | 后端沙箱代理的 `host:port` 与 `hostname` | 出口②：容器 → 后端是**内网**，**绝不能**被塞进代理（否则它要先跑去公网绕一圈，且代理白名单里也没有它） |
 * | `SANDBOX_BACKEND_URL` | 同上地址 | 桥扩展（P0-3-9b）用它发 `POST /api/sandbox/mcp/call` |
 *
 * ⚠️ **只写大写形态**：pi 侧是 `undici.EnvHttpProxyAgent`，包内文档与实现都只认
 * `HTTP_PROXY` / `HTTPS_PROXY`（`docs/environment-variables.md`），pi 自己的 `httpProxy`
 * 设置项也是 `??=` 到这两个大写键上。同时写一份小写只会造出"两个真相"。
 *
 * ⚠️ **出网范围是平台级**（`egress_policy.scope`，P1-16a）：容器这边只是把流量交给代理，
 *    代理按平台策略（范围 + 黑白名单）判定。**不在这里注入会话身份**（不做 per-conversation）。
 */
export function sandboxEgressEnv(input: { proxyUrl: string; backendUrl: string }): Record<string, string> {
  const backend = new URL(input.backendUrl)
  return {
    HTTP_PROXY: input.proxyUrl,
    HTTPS_PROXY: input.proxyUrl,
    // 两种写法都给：一个带端口、一个不带（不同实现的匹配粒度不同，且两者都由同一个 URL 派生，不构成"两个真相"）
    NO_PROXY: `${backend.host},${backend.hostname}`,
    SANDBOX_BACKEND_URL: input.backendUrl,
  }
}

// ───────────────────────────── MCP 代理（P0-3-9b）─────────────────────────────

/**
 * per-container 代理令牌的容器环境变量名。
 *
 * ⚠️ 这是一份**跨边界契约**（与 `SANDBOX_LLM_ENV` 那六个名字同族）：容器里的桥扩展
 * （`infra/sandbox/base/pi-agent/extensions/mcp-bridge/index.ts`）**逐字**读这个名字。
 * 改这里就必须同步改扩展 —— 而两处对不上的症状是"扩展说没有令牌、于是不注册任何工具"
 * （后端侧一切正常，日志里连一条 warn 都没有）。
 */
export const SANDBOX_TOKEN_ENV = 'SANDBOX_TOKEN'

/** 代理请求超时（毫秒）的容器环境变量名；值由 `SANDBOX_PROXY_TIMEOUT_SEC` 换算 */
export const SANDBOX_PROXY_TIMEOUT_ENV = 'SANDBOX_PROXY_TIMEOUT_MS'

/**
 * **工具清单热更新**命令（P1-21）—— 跨边界契约，与容器侧 `mcp-bridge` 扩展
 * `REFRESH_COMMAND_NAME` 以及 `backend/src/sandbox/proxy.ts#refreshSandboxMcpCatalog` **逐字相同**。
 *
 * 用法：派活时若检测到 Agent 的绑定 / 工具缓存变过，就在**这一轮 prompt 开头**注入一行
 * `/doubulea:mcp-refresh`（pi 的 prompt 预处理把它当扩展命令执行），命令执行完再读真正的用户消息。
 * ⚠️ 名字带 `doubulea:` 前缀 ⇒ 与用户自己的 prompt 模板不会撞名。
 */
export const SANDBOX_MCP_REFRESH_COMMAND = 'doubulea:mcp-refresh'

/**
 * 容器内 Skill 挂载点的**环境变量名**（P1-24b-2）—— 跨边界契约：容器侧
 * `infra/sandbox/base/pi-agent/extensions/skills/index.ts` 读它。
 *
 * ⚠️ 为什么还要 env：挂载点本可以写死在扩展里（它是 {@link SANDBOX_SKILLS_DIR} 这个常量），但那种
 * "两份字面量"在任何一次调整挂载位置时都会静默分叉（扩展读一个空目录 ⇒ 模型看到 0 个 Skill、
 * 日志里一条错都没有）。env 缺省时扩展仍回落到同一个默认值。
 */
export const SANDBOX_SKILLS_DIR_ENV = 'DOUBULEA_SKILLS_DIR'

/** Skill 扩展要用的容器 env（**纯函数**）：把 mount 点告诉容器（见 {@link SANDBOX_SKILLS_DIR_ENV}） */
export function sandboxSkillsEnv(skillsDir: string = SANDBOX_SKILLS_DIR): Record<string, string> {
  return { [SANDBOX_SKILLS_DIR_ENV]: skillsDir }
}

/** 注入给引擎的那一行（前面加 `/` 才是命令；单独成行，后面空一行再接用户正文） */
export function sandboxMcpRefreshPromptLine(): string {
  return `/${SANDBOX_MCP_REFRESH_COMMAND}`
}

/**
 * 代理令牌的 **HTTP 头名**（跨边界契约的另一半，与 {@link SANDBOX_TOKEN_ENV} 同族）。
 *
 * 用自定义头而不是 `Authorization: Bearer`：这一侧的客户端只有我们的扩展，
 * 而 `Authorization` 会让抓包/日志工具把它当"标准凭据"顺手记下来（值里就是会话身份）。
 * 头名一律按**小写**写（HTTP 头名不区分大小写，Node 侧 `request.headers` 拿到的也是小写）。
 */
export const SANDBOX_TOKEN_HEADER = 'x-sandbox-token'

/**
 * 容器 → 后端的 **git 凭据代理路径**（P1-9 · R11 修订；"按需拉取"）。
 *
 * ⚠️ **跨边界契约**：容器脚本 `infra/sandbox/toolbox/lib/git-credential-doubulea.mjs` /
 *    `git-ssh-doubulea.mjs` 逐字用这个路径回调。改这里必须同步改两个脚本（并 +1 镜像层版本）。
 */
export const SANDBOX_GIT_CREDENTIAL_PATH = '/api/sandbox/git/credential'

/**
 * MCP 代理要用的容器环境变量（**纯函数**，§七 3 ②/③）。
 *
 * ★ 这组 env 与 {@link sandboxEgressEnv} 合起来才是"容器凭什么能调后端"的完整答案：
 * 出口② 那条给的是**地址**（`SANDBOX_BACKEND_URL`），这里给的是**身份**（令牌）与**耐心**（超时）。
 *
 * ⚠️ 返回值里含**令牌明文**（它是"允许冒充这个会话"的凭据）⇒ 调用方（`manager.ts`）
 * 只许把它交给 `buildSandboxContainerSpec`，**不许打日志、不许落库、不许拼进错误消息**
 * —— 与 `sandboxLlmEnv` 的明文 Key 同一条纪律（`02` §九 的"密钥零下发"）。
 *
 * ⚠️ 超时值**从配置来、不写死**：它必须 > `MCP_CONFIRM_TIMEOUT_SEC`（120s，确认卡要能等到人
 * 应答），而这条恒等关系由 `config.ts#superRefine` 守着。在扩展里再写一份常量就会造出
 * "两处各写一份、必有一处先腐烂"，而腐烂的方向正是那个最难查的"确认卡还没点完就被超时掐断"。
 */
export function sandboxProxyEnv(input: { token: string; proxyTimeoutSec: number }): Record<string, string> {
  return {
    [SANDBOX_TOKEN_ENV]: input.token,
    [SANDBOX_PROXY_TIMEOUT_ENV]: String(Math.round(input.proxyTimeoutSec * 1000)),
  }
}

/**
 * 工作区中介开关的容器环境变量名（P1-9 · P3）。
 *
 * ⚠️ **跨边界契约**：容器内 pi 扩展 `infra/sandbox/base/pi-agent/extensions/workspace/index.ts`
 * 用**同一个字面量**判断"要不要同名覆盖 read/write/edit"（它是预烘焙的 TS，不 import 本文件）。
 * 改一处必须同步改另一处 —— 对不上的症状是"开了 Code 模式但中介没生效"，且容器侧不报错。
 */
export const WORKSPACE_MEDIATION_ENV = 'DOUBULEA_WORKSPACE_MEDIATION'

/**
 * Code 模式要注入的容器 env（**纯函数**）。
 *
 * 只有 `conversations.code_mode = true` 的会话才注入 `DOUBULEA_WORKSPACE_MEDIATION=1`；
 * 普通会话**一个都不注入**（扩展默认关闭，行为不变）—— 见 `子方案/Code模式工作区.md` §六 4。
 */
export function workspaceMediationEnv(codeMode: boolean): Record<string, string> {
  return codeMode ? { [WORKSPACE_MEDIATION_ENV]: '1' } : {}
}

// ───────────────────────────── LLM 注入（P0-3-4）─────────────────────────────

/**
 * 注入给容器的 LLM 目标（**容器内 `gen-models.mjs` 读的就是这几个名字**，是一份跨边界契约）。
 *
 * | 变量 | 谁用 | 说明 |
 * |------|------|------|
 * | `DOUBULEA_LLM_API_KEY` | 只被 `models.json` 以 `${...}` **引用** | ★ 明文只在容器环境里，**绝不落盘**（见下） |
 * | `DOUBULEA_LLM_BASE_URL` | `models.json` 的 `baseUrl` | 已按 pi 语义归一，并把回环 host 改写成 `host.docker.internal`（见 {@link sandboxBaseUrlFor}） |
 * | `DOUBULEA_LLM_API` | `models.json` 的 `api` | pi 的 api 名（见 {@link piApiForProtocol}） |
 * | `DOUBULEA_LLM_MODEL` | `models.json` 的 `models[].id` | 上游 model id |
 * | `DOUBULEA_LLM_PROVIDER` | `models.json` 的 provider 键 | P0-3-5 用它拼 `--model <provider>/<model>` |
 * | `DOUBULEA_LLM_LABEL` | `models.json` 的 `models[].name` | 显示名（可选） |
 * | `DOUBULEA_LLM_MAX_OUTPUT_TOKENS` | `models.json` 的 `models[].maxTokens` | 含 reasoning 的输出上限；缺省交给 pi |
 * | `DOUBULEA_LLM_CONTEXT_WINDOW` | `models.json` 的 `models[].contextWindow` | 缺省交给 pi |
 * | `DOUBULEA_LLM_REASONING` / `DOUBULEA_LLM_VISION` | `models.json` 的 `reasoning` / `input` | `1`/`0` |
 *
 * ⚠️ 名字统一加 `DOUBULEA_` 前缀是刻意的：pi 自己有一套 `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`
 * 之类的**按 provider 名**取的变量，用了那些名字就等于把"我们注入的 Key"悄悄变成了
 * "pi 认为它是 OpenAI 官方凭据" —— 而我们的 baseUrl 明明是自定义模型池
 * （多一个来源就多一条"到底哪份 Key 生效"的歧义）。
 */
export const SANDBOX_LLM_ENV = {
  apiKey: 'DOUBULEA_LLM_API_KEY',
  baseUrl: 'DOUBULEA_LLM_BASE_URL',
  api: 'DOUBULEA_LLM_API',
  model: 'DOUBULEA_LLM_MODEL',
  provider: 'DOUBULEA_LLM_PROVIDER',
  label: 'DOUBULEA_LLM_LABEL',
  /** 模型最大输出 token（含 reasoning）；缺省 = 交给 pi 的模型默认值 */
  maxOutputTokens: 'DOUBULEA_LLM_MAX_OUTPUT_TOKENS',
  /** 模型上下文窗口（`models.max_context`）；缺省 = 交给 pi 默认值 */
  contextWindow: 'DOUBULEA_LLM_CONTEXT_WINDOW',
  /** 是否支持/开启 reasoning（`1`/`0`） */
  reasoning: 'DOUBULEA_LLM_REASONING',
  /** 是否支持图片输入（`1`/`0`） */
  vision: 'DOUBULEA_LLM_VISION',
} as const

/**
 * `models.json` 里的 provider 键（固定值，不随会话变）。
 *
 * 它同时是 **P0-3-5 拼 `--model` 时的那一半**：`--model doubulea/<上游模型名>`。
 * 固定一个而不是"每个 Provider 一个"：一个会话只有一个模型（`conversations.agent_id` →
 * `agents.model_id`），多注册几个 provider 只会让"这一轮到底用哪个"变成一个要读配置才知道的问题。
 */
export const SANDBOX_PI_PROVIDER_ID = 'doubulea'

/**
 * pi 的**思考档位**（P1-27c）—— `--thinking` / `set_thinking_level` 的报文取值。
 *
 * 与 `shared` 的 `REASONING_LEVELS` 只差一个小写与一个 `off`：那是**模型能力**词表
 * （没有 `off`，关闭由 `supportsReasoning` 表达），这里是**引擎报文**词表
 * （`off` 就是"本轮关闭"，见 pi `docs/rpc-commands.md`）。
 */
export const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number]

/** 模型档位 → pi 档位（一张表，避免 `.toLowerCase()` 的隐式约定漂移） */
const PI_THINKING_LEVEL_OF: Readonly<Record<ReasoningLevel, PiThinkingLevel>> = {
  MINIMAL: 'minimal',
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
  XHIGH: 'xhigh',
  MAX: 'max',
}

/**
 * 模型档位 → pi 档位；`null` / 缺省返回 `undefined` = **不追加任何参数**（交给引擎默认）。
 *
 * 用途是新建容器时的启动兜底（{@link piRpcArgv}）：`--thinking` 只影响"第一轮派活之前"
 * 的引擎初始状态，每轮真正生效的是 `set_thinking_level`（会话中途改档位不回收容器）。
 */
export function piThinkingLevelOf(level: ReasoningLevel | null | undefined): PiThinkingLevel | undefined {
  return level === null || level === undefined ? undefined : PI_THINKING_LEVEL_OF[level]
}

/**
 * 本轮**有效思考档位**（P1-27c）—— 与 ChatBot 的 `effectiveReasoning` 同一解析顺序：
 * `请求 reasoningEffort ?? 模型默认 ?? MEDIUM`。
 *
 * pi 只认报文词表 ⇒ 三种"不思考"的来源（`OFF` / `supportsReasoning=false`）一律落成 `off`
 * （"不请求思考"的引擎表达）。请求值已由服务层按本轮模型校验过，这里不再二次判断子集。
 */
export function piEffectiveThinkingLevel(input: {
  requested?: ReasoningChoice
  supportsReasoning: boolean
  modelDefault: ReasoningLevel | null
}): PiThinkingLevel {
  const requested = input.requested
  if (requested === 'OFF' || !input.supportsReasoning) return 'off'
  const chosen: ReasoningLevel = requested ?? input.modelDefault ?? 'MEDIUM'
  return PI_THINKING_LEVEL_OF[chosen]
}

/**
 * 容器主进程（= 引擎 pi）的命令行（**纯函数**，P0-3-5）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么要在这里拼、而不是靠镜像的 `CMD` 默认值
 * ─────────────────────────────────────────────────────────────────────
 * 镜像里 `CMD ["--mode","rpc"]` 是**手 run 用的最小形态**（`infra/sandbox/base/Dockerfile`
 * 的注释写明"真正的引擎桥属 P0-3-5，那时由 `backend/src/sandbox` 覆盖 Cmd 传参"）。
 * 少了两件事它就调不动模型：
 *   · **`--provider` / `--model`** —— pi 的 `--provider` 默认是 `google`（上游 `docs/cli.md`
 *     "Provider name (default: google)"）。不给这两个参数，它会去找 google 的凭据、
 *     而不是我们注入到容器里的模型池 ⇒ 报错与"Key 没生效"长得一模一样，而真因是**它根本没被要求用那个 provider**。
 *     `--model` 收的是"模式或 id"（支持 `provider/id` 与 `:thinking` 两种写法）——
 *     这里刻意走**两个 flag** 而不是 `--model doubulea/<id>`：模型 id 原样传一个参数进去，
 *     不必再赌它对 `/` 的拆分规则（`id` 里带 `/` 时两种写法的行为就不一样了）。
 *   · **`--no-approve`** —— headless 下不弹 trust 提示（`子方案③` §六 4 坑 3）。
 *     实测依据：`dist/cli/project-trust.js` 在**非 interactive** 模式下 `confirm()` 直接返回
 *     `false`（即"不信任项目级文件"），所以默认行为与 `--no-approve` 一致；
 *     但"默认恰好对"不是契约 —— 显式写出来，将来上游改了默认值也不会静默打开一条我们不想要的缝。
 *     （`settings.json` 的 `defaultProjectTrust: 'never'` 是另一层，写在 agent-dir 里。）
 *
 * ⚠️ `--mode rpc` 也一起写全：与镜像 `CMD` 的默认值**刻意重复**一次。
 *    理由：这一处的每一段都是"引擎能不能说话"的必要条件，而重复的那一份是**常量**、
 *    不是另一个真相（改镜像 CMD 只影响"手 run"，不影响桥）。
 */
export function piRpcArgv(modelName: string, thinkingLevel?: PiThinkingLevel): string[] {
  return [
    '--mode',
    'rpc',
    '--provider',
    SANDBOX_PI_PROVIDER_ID,
    '--model',
    modelName,
    '--no-approve',
    // P1-27c：启动兜底（缺省 = 不加参数，行为与 P1-27 之前逐字一致）。
    // 每轮真正生效的是 `set_thinking_level`，所以改档位不需要回收已有容器。
    ...(thinkingLevel === undefined ? [] : ['--thinking', thinkingLevel]),
  ]
}

/**
 * 我方协议枚举 → **pi 的 api 名**（`models.json` 的 `api` 字段）。
 *
 * ⚠️ 这是这张映射表的**唯一落点**：容器里那个生成器（`infra/sandbox/base/gen-models.mjs`）
 * **刻意不认识我方协议枚举** —— 后端把翻译做完再传进去，于是"协议"这件事只在一处有真相，
 * 容器侧只是拼串。加第四个协议时改这里 + pi 的 api 名（若它有）。
 *
 * 三个值的依据是 pi 的 `@earendil-works/pi-ai` 包内实现
 * （`dist/api/{openai-completions,openai-responses,anthropic-messages}.js`）——
 * **三协议都支持** ⇒ `子方案③` §十三 待决 1（"Pi 对 `OPENAI_RESPONSES` 的支持面"）就此关闭，
 * 不需要加任何"该协议不支持任务型 Agent"的收窄判定。
 */
const PI_API_BY_PROTOCOL: Readonly<Record<UpstreamProtocol, string>> = {
  OPENAI_COMPAT: 'openai-completions',
  OPENAI_RESPONSES: 'openai-responses',
  ANTHROPIC_MESSAGES: 'anthropic-messages',
}

/** 协议 → pi 的 api 名。未知/缺省回落到默认协议（与 `llm/protocol.ts#protocolOf` 同一口径） */
export function piApiForProtocol(protocol: UpstreamProtocol | null | undefined): string {
  return PI_API_BY_PROTOCOL[protocol ?? DEFAULT_UPSTREAM_PROTOCOL]
}

/**
 * 把**我方的 baseUrl** 换成**pi 能用的 baseUrl**（纯函数）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * ★ 两个客户端对 baseUrl 的约定**差一个 `/v1`** —— 这是本批最容易静默出错的地方
 * ─────────────────────────────────────────────────────────────────────
 * 我方是**字符串拼接**（`llm/client.ts`：`${baseUrl}${protocol.chatPath}`），而三协议各自的
 * `chatPath` 是 `/chat/completions` / `/responses` / `/messages` ⇒ **我方契约要求 baseUrl
 * 自带 `/v1`**（`https://api.openai.com/v1`）。
 *
 * pi 走的是**官方 SDK**（源码级确认：`dist/api/*.js` 里是 `new OpenAI({ baseURL })` /
 * `new Anthropic({ baseURL })`）：
 *   · OpenAI SDK：`{baseURL}/chat/completions` ⇒ 与**我方一致**（同样要带 `/v1`）；
 *   · Anthropic SDK：`{baseURL}/v1/messages` ⇒ **SDK 自己加 `/v1`**！
 *     ⇒ 把我方那份 `https://api.anthropic.com/v1` 直接递过去会变成
 *     `https://api.anthropic.com/v1/v1/messages`（一个 404，且报错只会说"端点不存在"）。
 *
 * 所以这里对 `ANTHROPIC_MESSAGES` **去掉尾部的 `/v1`**（只去这一层；`/anthropic/v1` 这种
 * 带前缀的网关地址照样成立）。`LlmTarget.baseUrl` 已经是"去尾斜杠"的形态（见其定义），
 * 这里仍再判一次 `/v1` 是为了让本函数**单独可读**（不看上游也说得清）。
 *
 * ⚠️ 这条差异**已实测**（`06` §五 P0-3-4 的实测记录）：假上游分别收到
 * `POST /v1/chat/completions` 与 `POST /v1/messages` ⇒ 两个 SDK 的拼接口径与上面一致。
 *
 * ⚠️ 与 Provider 的「自定义 URL」（`ModelProvider.customUrl`）的关系：那个开关是**直连
 * HTTP 层**（chatBot：`llm/client.ts` / `llm/upstream.ts#resolveUpstreamUrl`）的特性 ——
 * 原样用 baseUrl、不拼后缀。**沙箱这条路用的是 pi 官方 SDK，路径由 SDK 拥有**，一个
 * "完整端点"的自定义 URL 在这里无法被原样使用。故自定义 URL 的 Provider 若要用于
 * TaskAgent，其 baseUrl 仍须满足此处 SDK 的"host + 版本段"约定（本函数不因 customUrl 改变行为）。
 */
export function piBaseUrlFor(protocol: UpstreamProtocol | null | undefined, baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/u, '')
  if ((protocol ?? DEFAULT_UPSTREAM_PROTOCOL) !== 'ANTHROPIC_MESSAGES') return trimmed
  return trimmed.replace(/\/v1$/u, '')
}

/**
 * 沙箱容器里"宿主自己"的地址（`--add-host` 由 Docker 提供的固定别名）。
 *
 * 为什么需要它（2026-12-16 排查结论）：Provider 的 baseUrl 常配成宿主回环（`http://localhost:3065/v1`
 * —— 本地 / 内网模型服务），宿主侧的 ChatBot 用它是通的；但**容器里的 `localhost` 是容器自己**，
 * pi 的模型请求要么直连（连到容器自身）、要么经 `HTTP_PROXY`（egress 代理容器，`localhost` 也是它自己）
 * ⇒ 一律 `Connection error.`（每轮重试 3 次后空回答，用户侧看起来像"没起来"）。
 *
 * 容器到**宿主**的合法出口是 egress 代理容器 → `host.docker.internal`（见 `infra/scripts/egress-up.sh`
 * 对宿主假 LLM 的同款口径）。故沙箱注入时把回环 host 改写成它；宿主侧（ChatBot）的 baseUrl 不动。
 */
export const SANDBOX_HOST_DOCKER_INTERNAL = 'host.docker.internal'

/** 需要被改写成 {@link SANDBOX_HOST_DOCKER_INTERNAL} 的回环主机名 */
const SANDBOX_LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
  '::1',
  '[::1]',
])

/**
 * **沙箱专用**的 baseUrl 归一：先按 pi 语义归一（{@link piBaseUrlFor}），再把回环 host 改写成
 * {@link SANDBOX_HOST_DOCKER_INTERNAL}（端口 / 路径 / 版本段原样保留）。
 *
 * ⚠️ 只在**注入容器**这一侧用（{@link sandboxLlmEnv}）；宿主侧 ChatBot 的 baseUrl 仍走原值。
 * 无法解析成 URL 的（极少见的手写串）原样返回 —— 改写失败不该把配置错误伪装成连接错误。
 */
export function sandboxBaseUrlFor(
  protocol: UpstreamProtocol | null | undefined,
  baseUrl: string,
  rewriteHost: string = SANDBOX_HOST_DOCKER_INTERNAL,
): string {
  const normalized = piBaseUrlFor(protocol, baseUrl)
  let url: URL
  try {
    url = new URL(normalized)
  } catch {
    return normalized
  }
  if (!SANDBOX_LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return normalized
  url.hostname = rewriteHost
  return url.toString().replace(/\/+$/u, '')
}

/** {@link sandboxLlmEnv} 的输入（结构化的最小集：刻意不收 `LlmTarget`，免得纯函数文件依赖上层类型） */
export interface SandboxLlmInput {
  /** 上游 model id（进 `models[].id`） */
  modelName: string
  /** 显示名（进 `models[].name`，可选） */
  label?: string
  /** 上游协议（决定 `api` 与 baseUrl 的归一，见 {@link piBaseUrlFor}） */
  protocol?: UpstreamProtocol
  baseUrl: string
  /** 明文 Key —— ⚠️ 调用方**不得**把它写进任何日志（见文件尾那段） */
  apiKey: string
  /** 最大输出 token（含 reasoning）；`null`/缺省 = 不注入，交给 pi 默认值 */
  maxOutputTokens?: number | null
  /** 上下文窗口；`null`/缺省 = 不注入，交给 pi 默认值 */
  contextWindow?: number | null
  /** 能力位：写进 models.json 的 `reasoning` / `input` */
  supportsReasoning?: boolean
  supportsVision?: boolean
}

/**
 * LLM 目标的容器环境变量（**纯函数**，`子方案③` §五 3）。
 *
 * ★ 这一组 env 与 {@link sandboxEgressEnv} 合起来就是"容器凭什么能调模型"的全部答案：
 * 出口① 让它到得了模型池（`HTTP(S)_PROXY`），这组告诉它**调谁、用哪个模型、拿什么凭据**。
 *
 * ⚠️ **返回值里含明文 Key** ⇒ 调用方（`manager.ts`）只许把它交给 `buildSandboxContainerSpec`，
 * **不许打日志、不许落库、不许拼进错误消息**。这条不是洁癖：Key 一旦进日志，
 * 就与 `02` §九 的"密钥零下发"不变式冲突，而日志的保留期通常比会话长得多。
 */
export function sandboxLlmEnv(input: SandboxLlmInput): Record<string, string> {
  const env: Record<string, string> = {
    [SANDBOX_LLM_ENV.apiKey]: input.apiKey,
    [SANDBOX_LLM_ENV.baseUrl]: sandboxBaseUrlFor(input.protocol, input.baseUrl),
    [SANDBOX_LLM_ENV.api]: piApiForProtocol(input.protocol),
    [SANDBOX_LLM_ENV.model]: input.modelName,
    [SANDBOX_LLM_ENV.provider]: SANDBOX_PI_PROVIDER_ID,
  }
  if (input.label !== undefined && input.label !== '') env[SANDBOX_LLM_ENV.label] = input.label
  if (input.maxOutputTokens !== undefined && input.maxOutputTokens !== null) {
    env[SANDBOX_LLM_ENV.maxOutputTokens] = String(input.maxOutputTokens)
  }
  if (input.contextWindow !== undefined && input.contextWindow !== null) {
    env[SANDBOX_LLM_ENV.contextWindow] = String(input.contextWindow)
  }
  env[SANDBOX_LLM_ENV.reasoning] = input.supportsReasoning === true ? '1' : '0'
  env[SANDBOX_LLM_ENV.vision] = input.supportsVision === true ? '1' : '0'
  return env
}

/**
 * 镜像跑的是不是**非 root 用户**（"非 root"是**镜像**属性，不在 `docker create` 的参数里）。
 *
 * ⚠️ 为什么要在建容器前看一眼：`--cap-drop ALL` 对 root 进程的意义要小得多，而"镜像被换成
 * 一个以 root 跑的镜像"这件事**不会报任何错** —— 容器照样起来、照样能干活，只有
 * `docker inspect` 里的 `Config.User` 变了。这正是本仓最怕的那类"看起来配了、其实没配"。
 * 认 `agent` 这类用户名与 `10001` 这类数字 uid 两种写法（Dockerfile 用的是后者）。
 */
export function isNonRootImageUser(user: string | undefined): boolean {
  // ⚠️ 只看 `user[:group]` 的**前半段**：`root:root` / `0:0` 都是 root，
  //    而"只判整串等不等于 root"会让 `root:root` 判成非 root（写这条时实际踩到过）。
  const name = (user ?? '').split(':')[0]?.trim() ?? ''
  if (name === '') return false
  return name !== 'root' && !/^0+$/u.test(name)
}

/**
 * 容器的创建参数（`docker create` 的等价物）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * P0-3-3：本函数就是**安全加固的唯一落点**（`子方案③` §四 2 / §四 3）
 * ─────────────────────────────────────────────────────────────────────
 * 每一项都在下面点名，且**都经过本机实测**（真 Docker 29.4.0 / OrbStack）：
 *
 * | 项 | 实测结论 |
 * |----|----------|
 * | `ReadonlyRootfs` | 容器内写 `/` 与 `/usr` 都是 `EROFS`；写 `/tmp`、`/work`、`$HOME` 正常 |
 * | `/tmp` tmpfs | `/proc/mounts` 里是 `tmpfs rw,nosuid,nodev,noexec,size=<n>k` |
 * | `$HOME` tmpfs | ⚠️ **必须带 `uid`/`gid`**：不带时新目录属 `root:root`，以 agent 跑起来的容器写自己 HOME 会 `EACCES` |
 * | `CapDrop: ['ALL']` | `/proc/self/status` 的 `CapEff` = `0000000000000000` |
 * | `SecurityOpt` | `no-new-privileges`（配合 cap-drop，setuid 类提权一并封掉） |
 * | `Memory` + `MemorySwap` | `cgroup memory.max` = 限额；**`MemorySwap` 必须等于 `Memory`**，否则 swap 让限额形同虚设 |
 * | `NanoCpus` | `--cpus` 的 API 形态（1.5 核 ⇒ 1_500_000_000） |
 * | `PidsLimit` | `cgroup pids.max` = 限额 |
 * | `NetworkMode` = 专用 internal bridge | 公网 `EAI_AGAIN`（不可达）；**到 Docker 宿主的网关地址可达**（200）⇒ 出口② 成立 |
 * | 非 root | `getuid() = 10001`（来自镜像 `USER agent`，建容器前由 `isNonRootImageUser` 再守一道） |
 *
 * ⚠️⚠️ **`StorageOpt`（`size=`）刻意不在这里** —— 实测守护进程直接拒绝
 * （`--storage-opt is supported only for overlay over xfs with 'pquota'`），且它管的是**容器可写层**、
 * 管不到工作区目录；写进 `HostConfig` 会让**建容器这一步就失败**。工作区是宿主 bind 目录
 * （`{WORKSPACE_ROOT}/{conversationId}`），体量由工作区配额（`WORKSPACE_MAX_*`）与保留期单独收口。
 * P1-25d-4 起 v1 的具名 work 卷与「卷体量告警」一并删除。
 */
export function buildSandboxContainerSpec(input: SandboxContainerSpecInput): Record<string, unknown> {
  const memBytes = input.limits.memMb * 1024 * 1024
  // `noexec` 只加在 /tmp 上：那条是设计（引擎与三方库的临时文件不该可执行）。
  // HOME 只要求"可写"，不加 noexec —— python 有些包会把 helper 脚本写进 HOME 再执行。
  const tmpfsOpts = `rw,nosuid,nodev,size=${input.limits.tmpfsMb}m`
  return {
    Image: input.image,
    Labels: sandboxLabels({
      conversationId: input.conversationId,
      startedAt: input.startedAt,
      modelId: input.modelId,
      runtime: input.runtime,
      // 镜像 tag 进标签（P1-17a 收紧）：层版本一升、`.env` 一换 ⇒ 复用前比对不符即回收重建
      image: input.image,
    }),
    WorkingDir: SANDBOX_WORK_DIR,
    // 出口①/② 的地址与代理（见 `sandboxEgressEnv`）+ LLM 目标（`sandboxLlmEnv`，P0-3-4，含明文 Key）
    Env: Object.entries(input.env).map(([key, value]) => `${key}=${value}`),
    // 引擎桥（P0-3-5）要往 stdin 写 JSONL；保持打开（见下方注释）
    OpenStdin: true,
    StdinOnce: false,
    AttachStdin: false,
    Tty: false,
    /**
     * P0-3-5 起**覆盖镜像 CMD**（`piRpcArgv`）：`--mode rpc` + `--provider`/`--model`
     * （少了后两个，pi 会去找它默认的 `google` 凭据）+ `--no-approve`。
     * 不给 `cmd` 时 `Cmd: undefined` ⇒ Docker 用镜像的 `CMD ["--mode","rpc"]`（手工 run 的形态）。
     */
    Cmd: input.cmd === undefined ? undefined : [...input.cmd],
    HostConfig: {
      AutoRemove: false,
      /**
       * ★ 本批从 `'none'` 换成**专用 internal bridge**（P0-3-2 的 `NetworkMode: 'none'` 是临时取值）。
       *
       * 为什么不是默认 `bridge`：默认 bridge 上容器能摸到宿主所有监听端口（13000 公网口、PG、
       * Redis、MinIO），那是比"能出公网"更严重的暴露面（§四 3）。
       * 为什么是 `internal`：`internal` 网络**没有到公网的路由** ⇒ "两条白名单出口"才是真的
       * （公网只有经代理那一条）。⚠️ 代价写在 `network.ts` 的注释里：容器也**到不了宿主以外的
       * 任何东西**，所以出口② 的地址必须是 Docker 宿主上的监听（实测成立）。
       */
      NetworkMode: input.network,
      /** 只读 rootfs：容器**不该能改自己**（§四 2）。写 `/` 实测 `EROFS` */
      ReadonlyRootfs: true,
      /** 沙箱内没有任何需要特权的能力（实测 `CapEff` = 0） */
      CapDrop: ['ALL'],
      /** 与 cap-drop 配套：堵掉 setuid/setgid 类提权（缺了它 cap-drop 的意义减半，§四 2） */
      SecurityOpt: ['no-new-privileges'],
      /** 内存为主限额（10 并发的真实瓶颈是内存，§二） */
      Memory: memBytes,
      /** ⚠️ 必须与 `Memory` 相等：不等时容器可以用 swap 越过内存上限，限额形同虚设 */
      MemorySwap: memBytes,
      /** `--cpus` 的 API 形态（10^9 分之一核）；CPU 为辅：只防单容器跑飞拖垮宿主 */
      NanoCpus: Math.round(input.limits.cpu * 1e9),
      /** 防 fork 炸弹；pandas / node 都要开子进程 ⇒ 别给小（§二） */
      PidsLimit: input.limits.pids,
      /**
       * 两个 tmpfs：`/tmp`（引擎的临时文件与 session 文件）与 `$HOME`（工具链的缓存）。
       * ⚠️ `/tmp` 的 `noexec` 是设计（§四 2）；`$HOME` 不带 `noexec`（python 会在那里写 helper 脚本再执行）。
       * ⚠️ `$HOME` 那条**必须给 uid/gid**：tmpfs 会盖住镜像目录的属主，不给就是 root:root
       * ⇒ agent 写不动自己的 HOME（P0-3-3 实测到的第一版形态）。
       */
      Tmpfs: {
        '/tmp': `rw,nosuid,nodev,noexec,size=${input.limits.tmpfsMb}m`,
        [SANDBOX_AGENT_HOME]: `${tmpfsOpts},uid=${SANDBOX_AGENT_UID},gid=${SANDBOX_AGENT_UID},mode=0755`,
      },
      // work 目录 → `/work`。★ P1-9 / P1-25d-4：工作区**只有**宿主 bind mount 一种形态
      // （人与 agent 同一批字节）；P1-25d-4 起删除了具名卷回退，host 与服务端都只接受 bind 目录。
      // ⚠️ 写在 `HostConfig.Mounts` 而不是 `Config.Binds`：`--mount` 的语义更明确（不会像 `-v`
      // 那样在宿主上"顺手"建出不存在的目录、也不会把名字里带 `/` 的东西解释成路径），且类型上就是它的家。
      Mounts: [
        {
          Type: 'bind',
          // bind 的 Source 必须是**绝对路径**（宿主目录）；目录属主要匹配容器内 agent uid
          Source: input.workspacePath,
          Target: SANDBOX_WORK_DIR,
          ReadOnly: false,
        },
        // ★ P1-24b-1：第二条 —— Skill 宿主副本，**只读**挂到 `$HOME/.skills`（见 `skillRootPath`）。
        // 与 `/work` 并列写进 `Mounts`（不是 `Config.Binds`）；`Source` 是 manager 传入的绝对路径。
        ...(input.skillRootPath === undefined
          ? []
          : [
              {
                Type: 'bind' as const,
                Source: input.skillRootPath,
                Target: SANDBOX_SKILLS_DIR,
                ReadOnly: true,
              },
            ]),
      ],
      // ⚠️ 刻意**没有** StorageOpt（理由见函数头上方那段）：工作区体量由工作区配额与保留期收口。
    },
  }
}

// ───────────────────────────── host 执行面规格（P1-25b-6）─────────────────────────────

/**
 * 控制面 → host 的 `SandboxSpec`（**唯一构造处**；host 自己翻译成 docker argv）。
 *
 * 与 {@link buildSandboxContainerSpec} 的差别只有"谁来翻译"：这里只产出跨进程契约，**不 import
 * dockerode**（`legacy` 路径仍走原函数）。判断依据必须一致：四维 label 由 `shared#sandboxSpecToLabels`
 * 生成，工作区 / skill 两条 bind 的 target 用 `shared` 常量。
 *
 * ⚠️ `PATH` 必须前置 `/opt/toolbox/bin` 与 `/opt/pi-tools`（设计稿 §5.3）：v2 的 runtime 镜像不再继承
 *   toolkit 层，只有 PATH 能把 git helper 与 gen-models 解析到物化目录。少了它 ⇒ `git clone` 认证
 *   静默失败、模型列表生成失败，而容器本身一切正常。
 */
export function buildSandboxHostSpec(input: {
  conversationId: string
  runtime: string
  imageDigest: string
  baseDigest: string
  toolboxDigest: string
  agent: SandboxAgentRef
  workspacePath: string | undefined
  skillRootPath: string | undefined
  networkName: string
  startedAt: Date
  modelId: string | undefined
  limits: { memMb: number; cpu: number; pids: number; tmpfsMb: number }
  cmd: readonly string[] | undefined
  env: Readonly<Record<string, string>>
}): SandboxSpec {
  const mounts: SandboxSpec['mounts'] = []
  if (input.skillRootPath !== undefined) {
    mounts.push({ source: input.skillRootPath, target: SANDBOX_SPEC_SKILLS_DIR, readOnly: true })
  }
  return {
    contractVersion: 1,
    requestId: `spec-${input.conversationId}-${String(input.startedAt.getTime())}`,
    conversationId: input.conversationId,
    runtime: input.runtime,
    image: { digest: input.imageDigest, name: input.runtime },
    base: { digest: input.baseDigest },
    toolbox: { digest: input.toolboxDigest },
    agent: input.agent,
    mounts,
    network: { name: input.networkName },
    limits: { ...input.limits },
    env: {
      // PATH 是 v2 的**跨边界契约**（toolbox / agent 物化目录），必须由控制面注入；
      // P1-26e：在 toolbox / pi-tools 之后、系统目录之前前置环境续接的 bin（`/work/.doubulea-env/**`、`/work/.venv/bin`）。
      PATH: [
        `${SANDBOX_SPEC_TOOLBOX_DIR}/bin`,
        SANDBOX_SPEC_AGENT_TOOLS_DIR,
        ...sandboxEnvPathPrefix(),
        '/usr/local/sbin',
        '/usr/local/bin',
        '/usr/sbin',
        '/usr/bin',
        '/sbin',
        '/bin',
      ].join(':'),
      // P1-26e：五语言包管理器前缀 / 全局目录 / 缓存统一落 `/work/.doubulea-env`（工作区持久、跨会话续接）
      ...sandboxEnvContinuation(),
      ...input.env,
    },
    ...(input.cmd === undefined ? {} : { cmd: [...input.cmd] }),
    ...(input.workspacePath === undefined ? {} : { workspacePath: input.workspacePath }),
    ...(input.modelId === undefined ? {} : { modelId: input.modelId }),
    startedAt: input.startedAt.getTime(),
  }
}

/** 容器内工作区（`/work`）—— 供 host 模式回归断言与调用方对齐 */
export { SANDBOX_SPEC_WORK_DIR }

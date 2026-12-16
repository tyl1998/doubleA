/**
 * `SandboxSpec` —— 控制面 → host 的**建容器规格**（P1-25a-1 共享契约）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §5.3（分层语义）/ §六（代码分层）/ §九（`SandboxSpec`
 *      只带容器当次必需的短期材料）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么这份规格要放在 `shared`（而不是继续只长在 `backend/src/sandbox/spec.ts`）
 * ─────────────────────────────────────────────────────────────────────
 * v1 里规格的**唯一消费者**是控制面自己（`buildSandboxContainerSpec` 直接产出 `dockerode`
 * 的 `ContainerCreateOptions`）。v2 把执行面拆到 `sandbox-host` 后，这份规格要**跨进程**下发：
 * 控制面写、host 读、host 再翻译成它自己的 docker 调用。两边各写一份 zod 的下场是静默的 ——
 * 字段名一改，host 只是"少挂一个目录 / 少一个 label"，容器照样起来、日志一条错都没有。
 * ⇒ **形状与判据只此一处**（同 `routerInstance.ts` 的纪律）。
 *
 * ⚠️ 本文件**零 IO**（不碰 Redis/PG/FS/docker）⇒ 控制面、host、回归脚本都能直接引用。
 *
 * ─────────────────────────────────────────────────────────────────────
 * ★ 一切按 **digest** 引用，且全链路只有一个口径
 * ─────────────────────────────────────────────────────────────────────
 * 设计稿 §5.2：`release.json` / `sandbox_runtimes` / 容器 label / 宿主缓存目录名 / 验签对象
 * **全部用 buildx manifest list 的 top digest**。本规格因此只收 digest（`SandboxImageRef`），
 * 不收可变的 tag —— tag 只允许人工排障时存在，**不进契约**。
 *
 * ★ label 是"这东西是不是我们的 / 能不能复用"的**唯一判据**（沿用 v1，见 `spec.ts` 文件头）
 * 四维复用判据 `image / runtime / toolbox / agent` 全部在这里定型；`conversationId` 仍是
 * "归到哪个会话"的判据。**少打一个 label 等于清道夫看不见它**，所以 `containerLabels` 是
 * 单一构造函数（host 不许自己拼）。
 *
 * ★ 契约版本
 * 本文件导出 {@link SANDBOX_SPEC_CONTRACT_VERSION}，由 {@link SANDBOX_CONTRACTS} 汇总进
 * `release.json.contracts.sandboxSpec`（见 `artifactCatalog.ts`）。**只增不改**：改了形状就要 +1，
 * 并让控制面与 host 各自声明自己能读的版本区间（拒绝时明确报"契约偏斜"，而不是跑出半个容器）。
 */

import { z } from 'zod'

// ───────────────────────────── 契约版本 ─────────────────────────────

/**
 * `SandboxSpec` 的契约版本（进 `release.json.contracts.sandboxSpec`）。
 *
 * ⚠️ **加字段 = 升版本**（哪怕只是可选字段）。理由：host 是独立制品、独立滚动，控制面发了新版
 * 而某台 host 还是旧的 —— 版本号是唯一能让那台 host **明确拒绝**而不是"静默忽略新字段"的东西。
 */
export const SANDBOX_SPEC_CONTRACT_VERSION = 1

/**
 * 全量契约版本表（`release.json.contracts` 的来源，见 `artifactCatalog.ts#releaseContractsSchema`）。
 *
 * `agent` 是**数组**（历史遗留：一份 release 可能同时声明它能服务的多个 agent 契约版本，
 * 设计稿 §5.2 原文即 `"agent": [1]`）；其余是单个整数。
 */
export const SANDBOX_CONTRACTS = Object.freeze({
  agent: [1] as readonly number[],
  sandboxSpec: SANDBOX_SPEC_CONTRACT_VERSION,
  /**
   * 2（P1-25b-3）：`create` 请求体加 `requestId`；`containers/list` 加查询参数（全量 / 单会话核对）。
   * 1 是"create 只有 spec、list 无参"的老形状，host 侧只保留对 1 的**读写兼容**判断，不再暴露 1 的路由。
   *
   * 3（P1-25b-4）：attach 从 501 变成真流式端点 ⇒ `rejected.reason` 扩到 6 种（含 `fencing-stale` /
   * `superseded`），host 按 `(leaseId, fencingToken)` 做 fencing。旧 host 的 attach 恒 501（拿不到这些原因）。
   *
   * 4（P1-25b-5）：`POST /host/egress/policy` 从 501 变成"落盘 + 回报 `appliedRevision`"（策略由控制面下发），
   * 新增 `GET /host/sidecars`；`/host/health` 增加可选 `egressRevision`。旧 host 的 egress 端点恒 501。
   *
   * 5（P1-25d-1）：workspace 数据面在 host 落地（read/write/edit/list/stat/zip/archive/preview/quota）。
   *
   * 6（P1-25d-2）：workspace 冷备与 GC —— `flush / backup / restore / gc` 从占位变成真实契约，
   * watcher 事件走 `/internal/workspace/events` 的 host 签名回调。旧 host 的 flush 恒 501。
   *
   * 7（P1-25d-3）：控制面切换到 host 数据面 —— 新增 `root / write-bytes / delete / move` 与
   * Skill 副本的 `skills/probe / skills/apply`。旧 host 缺这些路径。
   *
   * 8（P1-25f-1）：制品 GC —— 新增 `POST /host/artifacts/gc`（控制面下发动态 runtime 存活集，
   * host 按 manifest + 容器 label 引用计数回收 runtime / toolbox / agent）。旧 host 恒 501。
   *
   * 9（P1-26b）：工作区归属键泛化 —— `/host/workspace/*` 的入参由 `conversationId` 改为
   * `workspaceId`（目录 / `.blobs` / 冷备键 / watcher 回调 / GC / flush）；Skill 副本仍按会话。
   * 旧 v8 host 会被契约闸挡下（不静默写错目录）。
   */
  hostApi: 9,
  buildApi: 1,
})

export type SandboxContracts = {
  agent: readonly number[]
  sandboxSpec: number
  hostApi: number
  buildApi: number
}

// ───────────────────────────── digest 与引用 ─────────────────────────────

/** `sha256:` + 64 位小写十六进制（buildx manifest list 的 top digest） */
export const CONTAINER_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u

/** digest 是否合法（**唯一判据**：release / catalog / label / 验签都按它） */
export function isContainerDigest(value: unknown): value is string {
  return typeof value === 'string' && CONTAINER_DIGEST_PATTERN.test(value)
}

/** digest 的 zod 形态（错误文案不落用户可见面，故用固定英文串；host/builder 侧只做结构拒收） */
export const containerDigestSchema = z
  .string()
  .refine(isContainerDigest, { message: 'invalid container digest (expected sha256:<64 hex>)' })

/**
 * 按 digest 引用的一个沙箱侧制品（base / runtime / toolbox / agent 的 seed & tools）。
 *
 * ⚠️ **没有 `tag` 字段是刻意的**：设计稿 §5.2「digest-only」。要排障请用 `docker image inspect`，
 * 不要把 tag 写进契约（一旦写进来，两台 host 的 tag 不同就会让"同 id 不同 digest"的仲裁回来）。
 */
export const sandboxImageRefSchema = z.object({
  digest: containerDigestSchema,
  /**
   * 仅审计用的可读名字（如 `sandbox-runtime-python3.12`）。**不参与任何判据**：
   * 复用比对、缓存目录名、验签对象全部只看 `digest`。
   */
  name: z.string().trim().max(200).optional(),
})
export type SandboxImageRef = z.infer<typeof sandboxImageRefSchema>

/**
 * agent 制品的两段 digest（`sandbox.agent` 在 `release.json` 里就是 `{version, seed, tools}`）。
 * `version` 是 agent 契约的数据版本（只记录在 `sandbox.agent.version`，不重复 `contracts` 的字段）。
 */
export const sandboxAgentRefSchema = z.object({
  version: z.number().int().positive(),
  seed: containerDigestSchema,
  tools: containerDigestSchema,
})
export type SandboxAgentRef = z.infer<typeof sandboxAgentRefSchema>

// ───────────────────────────── 容器 label ─────────────────────────────

/**
 * 容器 label 的键（**唯一一份**，host 与清道夫共用；值是字符串）。
 *
 * 与 v1 `backend/src/sandbox/spec.ts` 的同名常量逐字一致（`doubulea.*`）—— 阶段 b 之前旧 backend
 * 仍按这套 label 建容器，host 的复用比对必须能读懂它们。
 */
export const SANDBOX_SPEC_LABEL = Object.freeze({
  role: 'doubulea.role',
  conversation: 'doubulea.conversation',
  model: 'doubulea.model',
  runtime: 'doubulea.runtime',
  image: 'doubulea.image',
  toolbox: 'doubulea.toolbox',
  agent: 'doubulea.agent',
  startedAt: 'doubulea.startedAt',
})
export type SandboxSpecLabelKey = (typeof SANDBOX_SPEC_LABEL)[keyof typeof SANDBOX_SPEC_LABEL]

/** 角色 label 的值（"这是不是沙箱容器"的判据） */
export const SANDBOX_SPEC_ROLE_VALUE = 'sandbox'

/**
 * 四维复用判据（设计稿 §5.3「容器 label 至少记录」）。
 *
 * ⚠️ 复用前**逐维比对**：`image / runtime / toolbox / agent / model` 任一不同 ⇒ 回收重建；
 * 缺任一维（老容器 / 手工起的容器）⇒ **也重建**（判据读不出来时"重建"是唯一安全的选择）。
 */
export const sandboxReuseLabelsSchema = z.object({
  /** 运行时变体 id（`none` / `node22-python3.12`） */
  runtime: z.string().trim().min(1).max(200),
  /** 镜像 top digest（标签值带 `sha256:` 前缀） */
  imageDigest: containerDigestSchema,
  /** toolbox 的 digest */
  toolboxDigest: containerDigestSchema,
  /** agent 的 digest（seed + tools 合成后的一份身份，见 {@link sandboxSpecLabels}） */
  agentDigest: containerDigestSchema,
  /**
   * 会话这一轮用的模型 id（空串 = 没有 model 标签 / 老容器）。
   *
   * ⚠️ **必须参与复用判定**：模型（= pi 的 `models.json`：baseUrl / 模型名 / Key）只写进容器
   * **env**、建容器时一次性烘焙；换模型若不触发回收，下一轮会**复用旧容器**、继续用旧模型 / 旧
   * baseUrl（症状：界面"换了模型"但仍报同一个模型错误）。所以模型和 image/runtime 一样是
   * "换了就重建"的一维。
   */
  modelId: z.string().trim().max(120),
})
export type SandboxReuseLabels = z.infer<typeof sandboxReuseLabelsSchema>

/**
 * 构造容器 label 表（**纯函数、单一来源**）。
 *
 * `agent` 标签的取值 = seed digest 与 tools digest 两段拼成的身份串（两段都要比：只比 seed 会让"tools 换了
 * 而 seed 没换"的升级被静默复用）。`model` 与 `runtime` 沿用 v1 语义（模型 / 运行时变了 ⇒ 重建）——
 * `model` 优先取 {@link SandboxReuseLabels.modelId}（读回 / 复用比对同一来源），无则回退入参 `modelId`。
 */
export function sandboxSpecLabels(input: {
  conversationId: string
  startedAt: Date
  reuse: SandboxReuseLabels
  modelId?: string
}): Record<string, string> {
  const labels: Record<string, string> = {
    [SANDBOX_SPEC_LABEL.role]: SANDBOX_SPEC_ROLE_VALUE,
    [SANDBOX_SPEC_LABEL.conversation]: input.conversationId,
    [SANDBOX_SPEC_LABEL.startedAt]: input.startedAt.toISOString(),
    [SANDBOX_SPEC_LABEL.runtime]: input.reuse.runtime,
    [SANDBOX_SPEC_LABEL.image]: input.reuse.imageDigest,
    [SANDBOX_SPEC_LABEL.toolbox]: input.reuse.toolboxDigest,
    [SANDBOX_SPEC_LABEL.agent]: `${input.reuse.agentDigest}`,
  }
  const modelId = input.reuse.modelId !== '' ? input.reuse.modelId : input.modelId
  if (modelId !== undefined && modelId !== '') labels[SANDBOX_SPEC_LABEL.model] = modelId
  return labels
}

/** agent 标签的合成值（**唯一判据**：写侧 `sandboxSpecLabels` 与读侧比对都用它） */
export function sandboxAgentLabelValue(agent: Pick<SandboxAgentRef, 'seed' | 'tools'>): string {
  return `${agent.seed}:${agent.tools}`
}

/**
 * 把 agent 标签的值（`<seed>:<tools>`）反解回两段 digest。
 *
 * ⚠️ 必须用**已知前缀**切（`sha256:` 后面是 64 位 hex ⇒ seed 段长度固定 71）：
 * 直接 `split(':')` 会得到三段（`sha256` / hex / `sha256:<hex>`），拆出来的 seed 是坏的。
 */
export function parseSandboxAgentLabelValue(value: string | undefined): { seed: string; tools: string } | undefined {
  if (value === undefined) return undefined
  const separator = value.indexOf(':', 'sha256:'.length)
  if (separator < 0) return undefined
  const seed = value.slice(0, separator)
  const tools = value.slice(separator + 1)
  return { seed, tools }
}

/**
 * 从容器 label 表里读回四维复用判据 + 会话 id（`undefined` = 不是沙箱容器 / label 不全 ⇒ 不复用）。
 *
 * ⚠️ 与 {@link sandboxSpecLabels} 是镜像关系：改一边必须改另一边（回归脚本逐对核对）。
 */
export function readSandboxSpecLabels(
  labels: Readonly<Record<string, string>> | undefined,
): { conversationId: string; reuse: SandboxReuseLabels; startedAt: string | undefined } | undefined {
  if (labels === undefined) return undefined
  if (labels[SANDBOX_SPEC_LABEL.role] !== SANDBOX_SPEC_ROLE_VALUE) return undefined
  const conversationId = labels[SANDBOX_SPEC_LABEL.conversation]?.trim()
  const runtime = labels[SANDBOX_SPEC_LABEL.runtime]?.trim()
  const imageDigest = labels[SANDBOX_SPEC_LABEL.image]
  const toolboxDigest = labels[SANDBOX_SPEC_LABEL.toolbox]
  const agentDigestLabel = labels[SANDBOX_SPEC_LABEL.agent]
  const agentParts = parseSandboxAgentLabelValue(agentDigestLabel)
  if (conversationId === undefined || conversationId === '') return undefined
  if (runtime === undefined || runtime === '') return undefined
  if (!isContainerDigest(imageDigest) || !isContainerDigest(toolboxDigest)) return undefined
  if (agentParts === undefined || agentDigestLabel === undefined) return undefined
  if (!isContainerDigest(agentParts.seed) || !isContainerDigest(agentParts.tools)) return undefined
  return {
    conversationId,
    reuse: {
      runtime,
      imageDigest,
      toolboxDigest,
      agentDigest: agentDigestLabel,
      modelId: labels[SANDBOX_SPEC_LABEL.model]?.trim() ?? '',
    },
    startedAt: labels[SANDBOX_SPEC_LABEL.startedAt],
  }
}

// ───────────────────────────── 挂载 / 限额 / 端口 ─────────────────────────────

/** 容器内工作区（`/work`）—— 宿主 bind 目录挂这里；与 v1 `spec.ts` 同值 */
export const SANDBOX_SPEC_WORK_DIR = '/work'

/** 容器内 toolbox 的只读挂载点（`toolbox` 物化目录挂这里；`PATH` 由 env 注入） */
export const SANDBOX_SPEC_TOOLBOX_DIR = '/opt/toolbox'

/** 容器内 agent 扩展/设置的挂载点（`agent-seed` 物化目录；tools 挂 `/opt/pi-tools`） */
export const SANDBOX_SPEC_AGENT_HOME = '/opt/pi/agent'
export const SANDBOX_SPEC_AGENT_TOOLS_DIR = '/opt/pi-tools'

/** 容器内 `$HOME`（tmpfs，属主 = agent uid） */
export const SANDBOX_SPEC_USER_HOME = '/home/agent'

/** agent 用户的 uid / gid（镜像里 `USER agent`；bind 目录属主要对齐它） */
export const SANDBOX_SPEC_AGENT_UID = 10_001

/** 容器内 skill 宿主副本的只读挂载点（与 v1 `SANDBOX_SKILLS_DIR` 同值；`$HOME/.skills`） */
export const SANDBOX_SPEC_SKILLS_DIR = `${SANDBOX_SPEC_USER_HOME}/.skills`

// ───────────────────────────── 环境续接（/work/.doubulea-env，P1-26e）─────────────────────────────

/**
 * 环境续接根目录的**目录名**（工作区相对；`/work` 下）。
 *
 * ★ 这是"装到工作区、跨会话续接"的唯一载体：五种语言（Node / Python / Java / Go / Rust）的
 *   包管理器前缀与缓存都重定向到它，容器仍一次性，只有 `/work` 持久（设计稿 §4.6）。
 * ★ 它同时**必须**进 `WORKSPACE_DEPENDENCY_DIRS`（不进索引 / 配额 / 产物 / 冷备，watcher 跳过）——
 *   否则一装依赖就会把几万条文件拉进索引、把源码配额吃满、把冷备塞爆。
 */
export const SANDBOX_ENV_DIR = '.doubulea-env'

/** 容器内环境续接根（`/work/.doubulea-env`）；所有重定向变量的值都以它为根 */
export const SANDBOX_ENV_ROOT = `${SANDBOX_SPEC_WORK_DIR}/${SANDBOX_ENV_DIR}`

/** 约定的 venv 目录（`/work/.venv`）—— 存在即自动进 `PATH`（用户 `python -m venv /work/.venv` 后可直接用） */
export const SANDBOX_VENV_DIR = `${SANDBOX_SPEC_WORK_DIR}/.venv`

/**
 * 以 {@link SANDBOX_ENV_ROOT} 为根的**相对路径**变量表（值会被拼成绝对路径）。
 *
 * 依据设计稿 §4.6 的五语言表；本表是**唯一一份**（host / 后端 / 回归共用），不写死在 `spec.ts`。
 * ⚠️ `PIP_USER` / `MAVEN_OPTS` 不是「根 + 子路径」形态，分别在 {@link sandboxEnvContinuation} 里单列。
 */
export const SANDBOX_ENV_RELATIVE_VARS = Object.freeze({
  // Node：`npm i -g` / npx 缓存 / pnpm / yarn / corepack（本地 `npm i` 本就落 `/work/node_modules`）
  NPM_CONFIG_PREFIX: 'node',
  NPM_CONFIG_CACHE: 'cache/npm',
  PNPM_HOME: 'pnpm',
  YARN_CACHE_FOLDER: 'cache/yarn',
  YARN_GLOBAL_FOLDER: 'node',
  COREPACK_HOME: 'node/corepack',
  // Python：`pip install` 落 `py/`，pip / uv 缓存进工作区；toolbox 的 python3 刻意不带 pip（需 python runtime 变体）
  PYTHONUSERBASE: 'py',
  PIP_CACHE_DIR: 'cache/pip',
  UV_CACHE_DIR: 'cache/uv',
  UV_PYTHON_INSTALL_DIR: 'uv-python',
  // Java：Maven 本地仓库 / Gradle 缓存 / SDKMAN 装的 JDK 全进工作区（`JAVA_HOME` 仍指镜像 JDK）
  GRADLE_USER_HOME: 'gradle',
  SDKMAN_DIR: 'sdkman',
  // Go：`go install` 落 `bin`，模块 / 构建缓存进工作区
  GOPATH: 'go',
  GOMODCACHE: 'go/pkg/mod',
  GOCACHE: 'cache/go-build',
  GOBIN: 'bin',
  // Rust：`cargo install` 落 `cargo/bin`
  CARGO_HOME: 'cargo',
  RUSTUP_HOME: 'rustup',
} as const)

/** Maven 本地仓库相对 `SANDBOX_ENV_ROOT` 的子路径（要拼进 `MAVEN_OPTS=-Dmaven.repo.local=<abs>`） */
export const SANDBOX_ENV_MAVEN_REPO = 'm2/repository'

/**
 * 要被**前置进 `PATH`** 的环境 bin 目录（相对 {@link SANDBOX_ENV_ROOT}）；
 * 另外还会追加约定的 {@link SANDBOX_VENV_DIR}`/bin`。
 *
 * ⚠️ 顺序有意义（左优先）：`bin` 同时承载 `go install`（`GOBIN`）与其它全局可执行。
 */
export const SANDBOX_ENV_BIN_DIRS = Object.freeze(['bin', 'node/bin', 'pnpm', 'py/bin', 'cargo/bin'] as const)

/**
 * 环境续接要注入容器的**完整 env**（纯函数，唯一构造处）。
 *
 * 值全部是绝对路径（以 {@link SANDBOX_ENV_ROOT} 为根），另含两处非路径项：
 * · `PIP_USER=1` —— 让**系统级** `pip install` 落 `PYTHONUSERBASE`（`py/`）而不是只读 rootfs；
 * · `MAVEN_OPTS=-Dmaven.repo.local=<abs>` —— Maven 本地仓库进工作区。
 *
 * ⚠️ **venv 里必须去掉 `PIP_USER`**：`python -m venv` 后 `PIP_USER=1` 会让 `pip install` 报
 *   "Can not perform a '--user' install ... in this virtualenv"。本仓不改镜像分层（无 `pip` shim），
 *   故取设计稿给出的"文档约定"口径：**在 venv 内显式 `PIP_USER=0`**（见设计稿 §4.6 的说明）。
 */
export function sandboxEnvContinuation(): Record<string, string> {
  const root = SANDBOX_ENV_ROOT
  const env: Record<string, string> = {}
  for (const [name, sub] of Object.entries(SANDBOX_ENV_RELATIVE_VARS)) {
    env[name] = `${root}/${sub}`
  }
  env.PIP_USER = '1'
  env.MAVEN_OPTS = `-Dmaven.repo.local=${root}/${SANDBOX_ENV_MAVEN_REPO}`
  return env
}

/**
 * 环境续接要**前置进 `PATH`** 的 bin 目录（绝对路径，含约定的 `/work/.venv/bin`）。
 * 调用方（`buildSandboxHostSpec`）把它排在 toolbox / pi-tools 之后、系统目录之前。
 */
export function sandboxEnvPathPrefix(): string[] {
  return [
    ...SANDBOX_ENV_BIN_DIRS.map((dir) => `${SANDBOX_ENV_ROOT}/${dir}`),
    `${SANDBOX_VENV_DIR}/bin`,
  ]
}

/** 一条 bind 挂载（host 只接受 bind，**不接受具名卷** —— 设计稿 §8.1） */
export const sandboxMountSchema = z.object({
  /** 宿主绝对路径（`/` 开头；host 侧再校验前缀白名单） */
  source: z.string().trim().startsWith('/', { message: 'mount source must be an absolute host path' }),
  /** 容器内绝对路径 */
  target: z.string().trim().startsWith('/', { message: 'mount target must be an absolute path' }),
  readOnly: z.boolean(),
})
export type SandboxMount = z.infer<typeof sandboxMountSchema>

/**
 * 资源限额（与 v1 `config.sandbox.limits` 同形；`cpu` 是浮点，其余整数）。
 * ⚠️ 值由控制面下发、host 只执行：额度策略只有一处（控制面 config），不在 host 再配一遍。
 */
export const sandboxLimitsSchema = z.object({
  memMb: z.number().int().positive(),
  cpu: z.number().positive(),
  pids: z.number().int().positive(),
  tmpfsMb: z.number().int().positive(),
})
export type SandboxLimits = z.infer<typeof sandboxLimitsSchema>

/**
 * 宿主网络形态（阶段 b 与 v1 对齐：只暴露两条白名单出口，见 `沙箱与引擎集成` §四 3）。
 * 放在契约里是因为 host 要据此决定"要不要建专用 bridge / 挂哪个网"。
 */
export const sandboxNetworkSchema = z.object({
  /** 专用 internal bridge 的名字（host 保证它存在且是我们的） */
  name: z.string().trim().min(1).max(120),
})
export type SandboxNetwork = z.infer<typeof sandboxNetworkSchema>

// ───────────────────────────── SandboxSpec ─────────────────────────────

/**
 * 一条 env（`env` 里有 LLM Key / git token 这类**短期材料** ⇒ host 不落盘、不写日志，
 * 容器回收即失效，见设计稿 §九）。
 */
const envRecordSchema = z.record(z.string().min(1), z.string())

/**
 * 控制面 → host 的**建容器规格**（设计稿 §3.2「生成 `SandboxSpec`（digest、挂载、env、limits）」）。
 *
 * 它刻意**不是** docker 的 `ContainerCreateOptions`：host 自己翻译。这样 docker API 的差异
 * （版本 / Hyper-V / OrbStack）不会漏进控制面。
 */
export const sandboxSpecSchema = z.object({
  /** 本规格的契约版本（必须 = `SANDBOX_SPEC_CONTRACT_VERSION`；不等 ⇒ 拒绝，不猜） */
  contractVersion: z.literal(SANDBOX_SPEC_CONTRACT_VERSION),
  /**
   * 幂等键（同一次 create 请求的重试去重）。
   * ⚠️ **不参与跨副本归属判定**（设计稿 §3.3）：归属只看 `conversationId` + `sandbox:owner` + label。
   */
  requestId: z.string().trim().min(1).max(120),
  conversationId: z.string().trim().min(1).max(120),
  /** 运行时变体 id（`none` / `node22-python3.12`） */
  runtime: z.string().trim().min(1).max(200),
  /** 运行时镜像（`FROM base@sha256` 的产物）—— digest-only */
  image: sandboxImageRefSchema,
  /** base digest（复用判据里不直接比，但 catalog 按它分桶，见 `artifactCatalog.ts`） */
  base: sandboxImageRefSchema,
  toolbox: sandboxImageRefSchema,
  agent: sandboxAgentRefSchema,
  /**
   * 额外的 bind 挂载（skill 副本 / 其它只读材料；**顺序即挂载顺序**）。
   *
   * ★ P1-25b-3 起**工作区不在里面**：`/work` 永远由 host 按 `workspacePath` 挂（见
   *   {@link sandboxSpecWorkspaceMount}），所以这里只放"会话之外的只读材料"。以前把工作区塞进
   *   `mounts` 的调用方仍然能跑（host 会把 target=`/work` 的那条当工作区、不重复挂），但**新代码
   *   请用 `workspacePath`** —— 否则 `sandbox:owner` 与"工作区在哪台 host"就对不上（§8.1）。
   */
  mounts: z.array(sandboxMountSchema).max(16).default([]),
  network: sandboxNetworkSchema,
  limits: sandboxLimitsSchema,
  /** 容器 env（出口地址、代理、LLM 目标、`PATH` 等） */
  env: envRecordSchema,
  /** 覆盖镜像 `CMD`（`piRpcArgv` 的产物）；省略 = 镜像默认 `["--mode","rpc"]` */
  cmd: z.array(z.string()).max(64).optional(),
  /**
   * 宿主工作区目录（绝对路径）—— host 把它 bind 到 {@link SANDBOX_SPEC_WORK_DIR}。
   * 省略 ⇒ 不挂工作区（纯 exec 探活容器 / 回归里的最小规格）；生产路径必须给（§8.1 全量 bind）。
   */
  workspacePath: z.string().trim().startsWith('/', { message: 'workspacePath must be an absolute host path' }).optional(),
  /** 写进 `doubulea.model` 标签（复用判据的一维） */
  modelId: z.string().trim().min(1).max(120).optional(),
  /** 本次创建的时刻（写进 `doubulea.startedAt` 标签，仅排障） */
  startedAt: z.number().int().positive(),
})
export type SandboxSpec = z.infer<typeof sandboxSpecSchema>

/**
 * 规格 → 复用判据（**单一推导**：host 比对与目录回填都用它，不许各算一遍）。
 *
 * 维度 = `runtime / image / toolbox / agent / model`（P1-26e 起把 `model` 纳入：模型换了要重建，
 * 否则容器复用会继续用旧模型 env）。
 */
export function sandboxSpecReuseLabels(
  spec: Pick<SandboxSpec, 'runtime' | 'image' | 'toolbox' | 'agent' | 'modelId'>,
): SandboxReuseLabels {
  return {
    runtime: spec.runtime,
    imageDigest: spec.image.digest,
    toolboxDigest: spec.toolbox.digest,
    agentDigest: sandboxAgentLabelValue(spec.agent),
    modelId: spec.modelId ?? '',
  }
}

/**
 * 规格 → 容器 label 表（host 建容器时**只调它**，不自己拼）。
 */
export function sandboxSpecToLabels(spec: SandboxSpec): Record<string, string> {
  return sandboxSpecLabels({
    conversationId: spec.conversationId,
    startedAt: new Date(spec.startedAt),
    reuse: sandboxSpecReuseLabels(spec),
    ...(spec.modelId === undefined ? {} : { modelId: spec.modelId }),
  })
}

/**
 * 已有容器能不能**直接复用**这条规格（设计稿 §3.3 的"label 全维匹配即复用"）。
 *
 * @returns `true` 仅当每一维 label 与会话 id 全部逐字相等；任何一维缺失/不同 ⇒ `false`（重建）
 */
export function sandboxSpecReusable(
  labels: Readonly<Record<string, string>> | undefined,
  spec: SandboxSpec,
): boolean {
  const existing = readSandboxSpecLabels(labels)
  if (existing === undefined) return false
  if (existing.conversationId !== spec.conversationId) return false
  const wanted = sandboxSpecReuseLabels(spec)
  return (
    existing.reuse.runtime === wanted.runtime &&
    existing.reuse.imageDigest === wanted.imageDigest &&
    existing.reuse.toolboxDigest === wanted.toolboxDigest &&
    existing.reuse.agentDigest === wanted.agentDigest &&
    existing.reuse.modelId === wanted.modelId
  )
}
// ───────────────────────────── 不变量（纯函数，回归可断言）─────────────────────────────

/**
 * label 表的**自检**：`readSandboxSpecLabels(sandboxSpecLabels(x))` 必须与 `x` 完全一致。
 *
 * 为什么放在 shared 并导出：host 在物化时、控制面在回填目录时都要"先写后读回"一次；把这条
 * 不变量做成函数，比在两处各写一遍断言更容易守住（`identity:regression` G3 直接调它）。
 */
export function sandboxLabelsRoundTrip(reuse: SandboxReuseLabels, conversationId: string): boolean {
  const labels = sandboxSpecLabels({ conversationId, startedAt: new Date(0), reuse })
  const read = readSandboxSpecLabels(labels)
  if (read === undefined) return false
  return (
    read.conversationId === conversationId &&
    read.reuse.runtime === reuse.runtime &&
    read.reuse.imageDigest === reuse.imageDigest &&
    read.reuse.toolboxDigest === reuse.toolboxDigest &&
    read.reuse.agentDigest === reuse.agentDigest &&
    read.reuse.modelId === reuse.modelId
  )
}

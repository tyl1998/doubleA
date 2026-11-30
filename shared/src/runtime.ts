/**
 * 沙箱**运行时：语言 + 版本**（P1-17a）—— 契约层：UI 能勾哪些语言、版本怎么规范化成变体 id。
 *
 * 依据：`docs/子方案/Code模式工作区.md` §五之二 2。演进：
 *   · 2026-10-14：运行时 = 组件（语言+版本）的集合，组件来自**有限目录** `SANDBOX_RUNTIME_COMPONENTS`；
 *   · **2026-10-15（用户定案）：不再枚举版本** —— UI 只列**语言**，勾选语言后在输入框里**填版本号**；
 *     后端按 `语言=版本` 组合按需 `docker build`（各语言的任意版本由 `runtime/install-*.sh` 负责装）。
 *   · 仍然：**不在前端写死"可选运行时"** —— 已就绪的运行时由后端探测本机镜像得到（有就提供）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 三个概念，别混
 * ─────────────────────────────────────────────────────────────────────
 *   · **选择项（selection）**：`{ language, version }`，如 `{ language: 'python', version: '3.12' }`。
 *   · **组件 id**：`语言 + 版本`（**无分隔符**，版本保留 `.`），如 `python3.12` / `node20` / `go1.22`。
 *     语言名之间互不为前缀 ⇒ 可由 id 反解回 `{ language, version }`（见 {@link parseSandboxComponentId}）。
 *   · **变体（variant）**：一组选择项的规范化 id —— 按 `SANDBOX_RUNTIME_LANGUAGES` 顺序、每语言取一个版本、
 *     组件 id 用 `-` 连接（空集合 = `none`），如 `node20-python3.12`。它是 `Conversation.runtime` 的值、
 *     也是镜像 tag 的可读部分：`<repo>:<variant>-v<层版本>`。
 *
 * ⚠️ **规范化规则是唯一的、且必须与构建侧一致**（`infra/sandbox/versions.mjs` 有一份等价实现）：
 *   按 `SANDBOX_RUNTIME_LANGUAGES` 顺序排序、每语言一个版本、`-` 连接。
 *   两处不一致 ⇒ "建出来的 tag"与"选出来的 tag"对不上（症状：明明建了却说没有、反复重建）。
 * ⚠️ **版本里不能含 `-`**（会与变体分隔符冲突）—— 见 {@link sandboxComponentId}。
 */

import { z } from 'zod'

import { validationMessage } from './i18n/validation.js'

import type { MessageKey } from './i18n/index.js'

/** 支持的语言（顺序 = 变体 id 里组件的排序键；与 `infra/sandbox/versions.mjs` 一致） */
export const SANDBOX_RUNTIME_LANGUAGES = ['node', 'python', 'go', 'java', 'rust'] as const
export type SandboxRuntimeLanguage = (typeof SANDBOX_RUNTIME_LANGUAGES)[number]

/** 一个选择项：某语言的某个版本 */
export interface SandboxRuntimeSelection {
  language: SandboxRuntimeLanguage
  /** 版本字符串（如 `3.12` / `20` / `1.22` / `stable`）；**不得含 `-`** */
  version: string
}

/**
 * 一门语言的**元信息**（UI 勾选语言后据此渲染版本输入框）—— 与 `versions.mjs#RUNTIME_LANGUAGE_SPECS` 一致。
 *
 * ⚠️ 这里**不再枚举"支持哪些版本"**：`defaultVersion` 只是输入框预填、`suggestions` 只是候选提示；
 *    用户可填任意版本，能否装上由 `runtime/Dockerfile` 的装法与构建结果决定（构建失败会在任务里回显）。
 */
export interface SandboxRuntimeLanguageSpec {
  language: SandboxRuntimeLanguage
  /** 界面显示名（如 `Python`） */
  label: string
  /** 勾选后版本输入框的**预填**值 */
  defaultVersion: string
  /** 常见版本候选（前端做输入建议，不强制） */
  suggestions: readonly string[]
  /** 版本输入提示（格式） */
  hint: string
  /** 运行环境里**默认已有**的版本（有则系统命令名指它，其它版本用带版本号的命令名）；无则省略 */
  baseVersion?: string
  /** 该默认版本由谁提供：`base` = base 镜像，`toolbox` = toolbox 制品（python 3.11） */
  baseVersionSource?: 'base' | 'toolbox'
}

export const SANDBOX_RUNTIME_LANGUAGE_SPECS: readonly SandboxRuntimeLanguageSpec[] = [
  { language: 'node', label: 'Node.js', defaultVersion: '22', suggestions: ['22', '20', '18'], hint: '大版本，如 20', baseVersion: '22', baseVersionSource: 'base' },
  { language: 'python', label: 'Python', defaultVersion: '3.11', suggestions: ['3.13', '3.12', '3.11', '3.10', '3.9', '3.8'], hint: '如 3.12', baseVersion: '3.11', baseVersionSource: 'toolbox' },
  { language: 'go', label: 'Go', defaultVersion: '1.22', suggestions: ['1.23', '1.22', '1.21'], hint: '如 1.22' },
  { language: 'java', label: 'Java', defaultVersion: '17', suggestions: ['21', '17', '11', '8'], hint: '大版本，如 21' },
  { language: 'rust', label: 'Rust', defaultVersion: 'stable', suggestions: ['stable', '1.80', '1.79'], hint: '如 1.80 或 stable' },
]

/** 语言在排序里的序号（未知语言排最后） */
function languageOrder(language: string): number {
  const index = SANDBOX_RUNTIME_LANGUAGES.indexOf(language as SandboxRuntimeLanguage)
  return index < 0 ? SANDBOX_RUNTIME_LANGUAGES.length : index
}

const LANGUAGE_SET: ReadonlySet<string> = new Set(SANDBOX_RUNTIME_LANGUAGES)

/** 空集合的变体 id（= 只有 toolkit，不额外装语言运行时） */
export const SANDBOX_VARIANT_EMPTY = 'none'

/**
 * 会话运行时的**未就绪子码**（P1-25c-3；`AppError.data.code`，**不进** `ERROR_CODES`）。
 *
 * 含义：用户选中的变体还没有可调度的 digest（v2 catalog 没有 / v1 本机没有该镜像），
 * 控制面**拒绝派活**并回 `CONFLICT` 409 —— 不回退到 `none`、也不在内联等构建（设计稿 §7.2）。
 */
export const SANDBOX_RUNTIME_NOT_READY = 'RUNTIME_NOT_READY'

/** 语言显示名（未知回退原串） */
export function sandboxLanguageLabel(language: string): string {
  return SANDBOX_RUNTIME_LANGUAGE_SPECS.find((spec) => spec.language === language)?.label ?? language
}

/** 版本串规范化（去首尾空白） */
function normalizeVersion(version: string): string {
  return version.trim()
}

/** 版本是否可用于组件 id（非空、且不含 `-`） */
function isUsableVersion(version: string): boolean {
  return version !== '' && !version.includes('-')
}

/** `(language, version)` → **组件 id**（`语言+版本`，无分隔符）；非法版本 ⇒ 抛 */
export function sandboxComponentId(language: string, version: string): string {
  const normalized = normalizeVersion(version)
  if (!isUsableVersion(normalized)) throw new Error(`非法版本：${version}（不能为空或含 -）`)
  return `${language}${normalized}`
}

/** 组件 id → `{ language, version }`（按语言前缀反解；认不出 ⇒ `undefined`） */
export function parseSandboxComponentId(id: string): SandboxRuntimeSelection | undefined {
  for (const language of SANDBOX_RUNTIME_LANGUAGES) {
    if (!id.startsWith(language)) continue
    const version = id.slice(language.length)
    if (version !== '') return { language, version }
  }
  return undefined
}

/** 选择项集合 → **规范变体 id**（每语言取一个版本、按语言顺序、`-` 连接；空 = `none`） */
export function sandboxVariantIdFromSelection(selection: readonly SandboxRuntimeSelection[]): string {
  const byLanguage = new Map<string, SandboxRuntimeSelection>()
  for (const item of selection) {
    if (!LANGUAGE_SET.has(item.language)) continue
    const version = normalizeVersion(item.version)
    if (!isUsableVersion(version)) continue
    byLanguage.set(item.language, { language: item.language, version })
  }
  if (byLanguage.size === 0) return SANDBOX_VARIANT_EMPTY
  return [...byLanguage.values()]
    .sort((a, b) => languageOrder(a.language) - languageOrder(b.language))
    .map((item) => sandboxComponentId(item.language, item.version))
    .join('-')
}

/** 变体 id → 选择项列表（`none`/空 → `[]`；含无法反解的片段 ⇒ `undefined`，表示"不是我们的组合"） */
export function sandboxSelectionFromVariantId(variant: string): SandboxRuntimeSelection[] | undefined {
  if (variant === '' || variant === SANDBOX_VARIANT_EMPTY) return []
  const pieces = variant.split('-').filter((piece) => piece !== '')
  const result: SandboxRuntimeSelection[] = []
  for (const piece of pieces) {
    const parsed = parseSandboxComponentId(piece)
    if (parsed === undefined) return undefined
    result.push(parsed)
  }
  return result
}

/** 选择项集合 → 给 `runtime/Dockerfile` 的 `COMPONENTS` 串（`lang=ver,…`，按语言顺序） */
export function sandboxComponentsArg(selection: readonly SandboxRuntimeSelection[]): string {
  const byLanguage = new Map<string, SandboxRuntimeSelection>()
  for (const item of selection) {
    if (!LANGUAGE_SET.has(item.language)) continue
    const version = normalizeVersion(item.version)
    if (!isUsableVersion(version)) continue
    byLanguage.set(item.language, { language: item.language, version })
  }
  return [...byLanguage.values()]
    .sort((a, b) => languageOrder(a.language) - languageOrder(b.language))
    .map((item) => `${item.language}=${item.version}`)
    .join(',')
}

/** 变体 id → 显示名（拼成「Node.js 20 + Python 3.12」；未知回退原串） */
export function sandboxVariantLabel(variant: string): string {
  const selection = sandboxSelectionFromVariantId(variant)
  if (selection === undefined) return variant
  if (selection.length === 0) return '无（仅基础工具）'
  return selection.map((item) => `${sandboxLanguageLabel(item.language)} ${item.version}`).join(' + ')
}

// ───────────────────────────── 接口契约 ─────────────────────────────

/** 后端探测到的一个**已就绪**运行时（本机已有镜像）—— `GET /api/sandbox/runtimes` 的一项 */
export const sandboxRuntimeSchema = z.object({
  /** 变体 id（= `Conversation.runtime` 的值、镜像 tag 的可读部分） */
  id: z.string(),
  /** 显示名（后端已算好，前端直接用） */
  label: z.string(),
  /** 具体镜像 ref（`<repo>:<id>-v<层版本>`） */
  image: z.string(),
})
export type SandboxRuntimeItem = z.infer<typeof sandboxRuntimeSchema>

/**
 * 环境目录项（P1-25c-4）—— 选择器里"可以选的环境"的**完整集合**。
 *
 * 与 {@link sandboxRuntimeSchema} 的区别：后者只表示"已就绪"（有镜像 / 有 host 装了 digest）；
 * 本项把**目录里已知但还没装**的变体也列出来，并用 `installed` / `buildable` 区分：
 *   · `installed=true` ⇒ 至少一台可调度 host 已装对应 digest，选中即可用；
 *   · `installed=false, buildable=true` ⇒ 选中即触发构建（构建成功后再落库）。
 *
 * `none`（空环境）通常**不出现**在目录里：选择器有单独的"空环境"入口，重复列会让用户以为
 * 有两个不同的空环境。
 */
export const sandboxRuntimeCatalogItemSchema = z.object({
  id: z.string().trim().min(1).max(200),
  label: z.string(),
  /** 已就绪镜像 ref（未安装时为 `null`） */
  image: z.string().nullable(),
  /** 至少一台可调度 host 已安装（P1-25c-4：catalog ∩ host） */
  installed: z.boolean(),
  /** 已安装该变体的可调度 host id（给人看；空数组 = 没有） */
  hosts: z.array(z.string()),
  /** 有在线 builder ⇒ 选中后可构建（构建结果仍可能失败，以任务快照为准） */
  buildable: z.boolean(),
  /** 目录来源：`release` = manifest 基线，`dynamic` = `sandbox_runtimes` 动态构建 */
  source: z.enum(['release', 'dynamic']),
})
export type SandboxRuntimeCatalogItem = z.infer<typeof sandboxRuntimeCatalogItemSchema>

/** `GET /api/sandbox/runtimes` 响应里的一项：一门语言（UI 勾选 + 填版本） */
export const sandboxRuntimeLanguageSchema = z.object({
  language: z.enum(SANDBOX_RUNTIME_LANGUAGES),
  label: z.string(),
  defaultVersion: z.string(),
  suggestions: z.array(z.string()),
  hint: z.string(),
  baseVersion: z.string().nullable(),
  baseVersionSource: z.enum(['base', 'toolbox']).nullable().optional(),
})
export type SandboxRuntimeLanguageInfo = z.infer<typeof sandboxRuntimeLanguageSchema>

/** `GET /api/sandbox/runtimes` 的响应 */
/** 单个实例的运行时能力（P1-14 多机：让用户在"这台有 / 那台要构建"之间选） */
export const sandboxInstanceRuntimeItemSchema = z.object({
  instanceId: z.string().min(1),
  /** 网关回连地址（`host:port`），与 `cp:instance:*` 的 `advertiseAddr` 同值 */
  advertiseAddr: z.string().min(1),
  /** 该实例**已就绪**的运行时 */
  runtimes: z.array(sandboxRuntimeSchema),
  /** 该实例能否**按需构建**（构建上下文 + docker 可用）；`false` 时只能选它已就绪的 */
  canBuild: z.boolean(),
  /**
   * 该实例**是否就绪**（节点自检：docker / 沙箱网 / egress / relay / toolkit / 工作区）。
   * `false` ⇒ 可见但**不可选**（前端灰显并提示缺什么）。`null` = 未上报（老版本实例）。
   */
  ready: z.boolean().nullable(),
  /** 未就绪的必需项（给人看的一句话；`ready` 为真或未知时为空数组） */
  missing: z.array(z.string()),
  /** 该实例的**负载快照**（繁忙度展示用）；`null` = 心跳没带负载（例如刚启动的第一拍） */
  load: z
    .object({
      slotsUsed: z.number().int().nonnegative(),
      slotsTotal: z.number().int().nonnegative(),
      queueDepth: z.number().int().nonnegative(),
    })
    .nullable(),
  /**
   * 这份能力是否**已知**：本机 = `true`；远端实例 = 它在心跳里报了 `runtimes` 才为 `true`。
   * `false` ⇒ 前端显示"能力未知"，不要据此说"这台没有"。
   */
  known: z.boolean(),
})
export type SandboxInstanceRuntimeItem = z.infer<typeof sandboxInstanceRuntimeItemSchema>

export const listSandboxRuntimesResultSchema = z.object({
  /**
   * 本机**已就绪**的运行时（有镜像才算）。
   * ⚠️ 多机下的语义 = "**承接本次请求的那台**"（`instances[].instanceId === servedBy` 那一项）；
   *    要按机器看，用 {@link instances} —— 顶层这两组字段保留是为兼容旧前端。
   */
  runtimes: z.array(sandboxRuntimeSchema),
  /** **语言清单**（UI 据此渲染"勾选语言 + 填版本"；勾完的组合若不在 runtimes 里 ⇒ 可按需构建） */
  languages: z.array(sandboxRuntimeLanguageSchema),
  /**
   * 回退镜像（历史字段；**P1-25c-3 起恒为 `null`**）。
   * ⚠️ 保留它只为兼容旧前端：后端**不再**在运行时缺失时回退任何镜像（返回 `RUNTIME_NOT_READY`）。
   */
  fallbackImage: z.string().nullable(),
  /**
   * 是否**有在线 builder**（P1-25c-4；不再是"本机有构建上下文"）。
   * `false` ⇒ 前端只让选已就绪的变体，并明确说明"没有在线 builder"。
   */
  canBuild: z.boolean(),
  /**
   * 执行面（`legacy` = 控制面直连 Docker；`host` = sandbox-host）。
   *
   * ⚠️ 旧后端不返回该字段：前端按 `undefined` 走旧逻辑（按实例列环境）。
   * `host` 模式下 `runtimes` / `catalog` 的来源是 `release.json` + `sandbox_runtimes` + host 心跳，
   * 不再依赖"承接本次请求的那台机器"。
   */
  execution: z.enum(['legacy', 'host']).optional(),
  /**
   * 环境目录（P1-25c-4）：`release` 基线 + 动态构建变体，**含尚未安装的**。
   *
   * · `host` 模式必有；`legacy` 模式可能缺省（旧后端 / 本机探测就够用）。
   * · `runtimes` 仍是"已就绪"集合（兼容旧前端）；本字段用于"未安装但可构建"的选择。
   */
  catalog: z.array(sandboxRuntimeCatalogItemSchema).optional(),
  /**
   * 在线实例及各自的运行时能力（P1-14；按 `instanceId` 升序）。
   * ⚠️ 能力来自 host 心跳（`sandbox:host:*` 的 `runtimes`）—— 老实例没报时 `runtimes` 为空、
   *    `known=false`，前端应显示"未知"而不是"没有"。本进程自己的那项恒为实时探测结果。
   */
  instances: z.array(sandboxInstanceRuntimeItemSchema),
  /** 本次请求由哪台实例承接（= `instances` 里"本机"那一项；取不到实例 id 时为 `null`） */
  servedBy: z.string().nullable(),
})
export type ListSandboxRuntimesResult = z.infer<typeof listSandboxRuntimesResultSchema>

/** `POST /api/sandbox/runtimes/build` 的请求体：要构建的**语言 + 版本**列表 */
export const buildSandboxRuntimeBodySchema = z.object({
  components: z
    .array(
      z.object({
        language: z.enum(SANDBOX_RUNTIME_LANGUAGES),
        version: z
          .string()
          .trim()
          .min(1, validationMessage('validation.runtime.versionRequired'))
          .max(32, validationMessage('validation.runtime.versionTooLong', { max: 32 })),
      }),
      { required_error: validationMessage('validation.runtime.componentsMissing') },
    )
    .min(1, validationMessage('validation.runtime.languageRequired'))
    .max(8, validationMessage('validation.runtime.tooManyLanguages', { max: 8 })),
  /**
   * 期望在**哪台实例**上构建（P1-14）。省略 = 接住本次请求的那台（旧行为）。
   * ⚠️ P1-25c-2 起构建在独立的 builder 上、任务由 DB 全局持有：该字段只作审计 / 兼容；
   *   控制面不再因"落到别的实例"而拒绝构建（任意控制面副本都能轮询 / 取消同一个 job）。
   */
  instanceId: z.string().trim().min(1).max(64).nullable().optional(),
  /**
   * `build_jobs` 的归属键（P1-25c-2；设计稿 §7.2 注）。
   * 新会话在构建成功前还不存在，因此 `agentId` 由前端带上来、`conversationId` 仅审计。
   * 旧前端不带 ⇒ 控制面记 `unknown` 归属（仍按用户隔离）。
   */
  agentId: z.string().trim().min(1).max(64).optional(),
  /** 已有会话里切换环境时带上，仅审计（**不进幂等键**，设计稿 §7.2 注） */
  conversationId: z.string().trim().min(1).max(64).nullable().optional(),
})
export type BuildSandboxRuntimeBody = z.infer<typeof buildSandboxRuntimeBodySchema>

// ───────────────────────────── 按需构建：异步构建任务（P1-17a · 进度/取消）─────────────────────────────
//
// 2026-10-14 用户定案：构建**改成长任务**（不再阻塞在一个 HTTP 请求里）—— 前端轮询状态拿**进度条**，
// 并支持**取消**。三条端点：
//   · `POST /api/sandbox/runtimes/build`            → 启动（或复用已在进行/已就绪的）→ 立刻回 `buildId`
//   · `GET  /api/sandbox/runtimes/build/:buildId`   → 拿当前状态（阶段 / 百分比 / 日志尾 / 结局）
//   · `POST /api/sandbox/runtimes/build/:buildId/cancel` → 取消（杀 docker build 进程）
//
// ⚠️ 阶段（phase）是**粗粒度**的（few 个），百分比只用于进度条观感；两者都**只增不减**。

/** 构建任务状态：待跑/在跑、成功、失败、已取消 */
export const SANDBOX_BUILD_STATUSES = ['running', 'succeeded', 'failed', 'canceled'] as const
export type SandboxBuildStatus = (typeof SANDBOX_BUILD_STATUSES)[number]

/** 构建阶段（比百分比更"人话"，前端显示"正在做什么"）—— 未知阶段回退 `building` */
export const SANDBOX_BUILD_PHASES = [
  'queued',
  'preparing',
  'apt',
  'language',
  'verifying',
  // P1-25c-2：builder 的 manifest list push 阶段（c-1 的端到端构建比 v1 多一步）
  'push',
  'done',
] as const
export type SandboxBuildPhase = (typeof SANDBOX_BUILD_PHASES)[number]

/**
 * 各阶段的中文显示名（**保留**：中文真相在这一份 —— `runtime-build:regression` 与
 * `verify:i18n` G1 都拿它和 {@link SANDBOX_BUILD_PHASE_KEY} 的译文逐字对账）。
 */
export const SANDBOX_BUILD_PHASE_LABELS: Readonly<Record<SandboxBuildPhase, string>> = {
  queued: '排队中…',
  preparing: '准备构建上下文…',
  apt: '安装系统依赖（apt）…',
  language: '安装语言运行时…',
  verifying: '运行时自检…',
  push: '推送镜像清单…',
  done: '构建完成',
}

/**
 * 各阶段的**界面文案 key**（P1-23 收尾 ①）—— 前端按 `phase` 取译文，再与 `detail` 组合。
 *
 * 为什么中文表不删：后端日志仍按中文写；`verify:i18n` G1 逐表守"两边不漂移"。
 */
export const SANDBOX_BUILD_PHASE_KEY: Readonly<Record<SandboxBuildPhase, MessageKey>> = {
  queued: 'label.buildPhase.queued',
  preparing: 'label.buildPhase.preparing',
  apt: 'label.buildPhase.apt',
  language: 'label.buildPhase.language',
  verifying: 'label.buildPhase.verifying',
  push: 'label.buildPhase.push',
  done: 'label.buildPhase.done',
}

/** `GET /api/sandbox/runtimes/build/:buildId` 的响应（也是启动端点的响应形状） */
export const sandboxBuildJobSchema = z.object({
  /** 任务 id（前端轮询用） */
  buildId: z.string(),
  /**
   * **在哪台实例上构建**（P1-25c-2 起恒为 `null`：任务在 `build_jobs` 全局持有，
   * 任意控制面副本都能轮询 / 取消；老版本后端会回发起构建的那台实例 id）。
   */
  instanceId: z.string().nullable(),
  /** 目标变体 id 与显示名 */
  variant: z.string(),
  label: z.string(),
  status: z.enum(SANDBOX_BUILD_STATUSES),
  /** 当前阶段 */
  phase: z.enum(SANDBOX_BUILD_PHASES),
  /**
   * 当前阶段的**细节**（组件名 / RUN 概要；没有时为 `null`）—— 前端与 `phase` 组合成一句人话。
   *
   * 老版本后端不返回该字段 ⇒ `null`（前端退化成"只显示阶段名"）。
   */
  detail: z.string().nullable(),
  /**
   * @deprecated 后端不再更新；仅为兼容旧前端保留（将随下个版本删除）。
   *
   * 新后端**不返回**它；保留可选形态是为了"新后端 + 旧前端"（灰度期）不拿到 `undefined` 样式的空白。
   */
  phaseLabel: z.string().optional(),
  /** 进度 0..1（粗粒度；只增不减，仅用于进度条观感） */
  progress: z.number().min(0).max(1),
  /** 构建日志**尾部**（给"查看日志"用；截断，避免几何膨胀） */
  log: z.string(),
  /** 成功后的镜像 ref；未成功为 `null` */
  image: z.string().nullable(),
  /** 失败原因（`status==='failed'` 时非空）；给用户看的、可取 stderr 尾部 */
  error: z.string().nullable(),
  /** 已耗时（毫秒） */
  durationMs: z.number(),
})
export type SandboxBuildJob = z.infer<typeof sandboxBuildJobSchema>

/** `POST /api/sandbox/runtimes/build` 的响应：回带刚落定的任务状态（含 `buildId` 供轮询） */
export const startSandboxBuildResultSchema = sandboxBuildJobSchema
export type StartSandboxBuildResult = z.infer<typeof startSandboxBuildResultSchema>

/**
 * 兼容旧名（`buildSandboxRuntimeResultSchema` / `BuildSandboxRuntimeResult`）——
 * 启动端点现在回的是**任务状态**而非终态；保留别名以免调用点集中改动。
 */
export const buildSandboxRuntimeResultSchema = startSandboxBuildResultSchema
export type BuildSandboxRuntimeResult = StartSandboxBuildResult

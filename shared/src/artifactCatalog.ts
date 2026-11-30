/**
 * 制品目录契约：`release.json` / digest 引用 / runtime catalog 分桶（P1-25a-1，供 a-2 的 `release:check` 使用）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §5.1（制品清单）/ §5.2（`release.json`）/
 *      §5.2 规则段（digest-only、top digest 单一口径、`inputsHash` 增量判据、`sandbox_runtimes` 分桶）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么 manifest 的形状要进 `shared`
 * ─────────────────────────────────────────────────────────────────────
 * `release.json` 有**五类读者**：控制面（选 host 时比 digest）、host / builder（启动前验签并读自己的
 * digest）、`rollout.sh`（换角色镜像）、`deploy/**` 模板、以及 a-2 的 `release:check`（验签 + 平台覆盖
 * + 契约范围）。任何一类自己写一个 `JSON.parse` + 字段假设，改字段时只会**静默** —— 例如 rollout
 * 读不到 `platform.backend` 就把空镜像名交给 docker，或控制面把 `runtimes` 读成空、把所有会话都
 * 判成"运行时未就绪"。⇒ **形状只有一个来源**（本文件），`release:check` 与运行期都用同一份 zod。
 *
 * ⚠️ 本文件**零 IO**。写 manifest / 签名 / 读文件都在 a-2 的 `release/**` 与阶段 e 的 `deploy/**`。
 *
 * ─────────────────────────────────────────────────────────────────────
 * ★ 三条最容易踩的规则（设计稿原文，这里落成可校验的形状）
 * ─────────────────────────────────────────────────────────────────────
 *   ① **digest-only**：所有制品按 buildx manifest list 的 **top digest** 引用；tag 只允许人工排障时存在。
 *      ⇒ 本文件所有"镜像引用"字段都用 {@link containerDigestSchema}（`sha256:<64hex>`），**没有 tag 字段**。
 *   ② **platform 不进 `inputsHash`、也不进构建上下文 digest**：平台覆盖写在 `platforms`，变了就是整体
 *      重建，而不是产生"同键不同平台"的两份制品。
 *   ③ **契约版本只在 `contracts` 里**：`sandbox.agent` 只记 `version + seed + tools`，不再重复契约字段。
 */

import { z } from 'zod'

import { containerDigestSchema } from './sandboxSpec.js'

// ═════════════════════════════ `release.json` ═════════════════════════════

/** 发布标识（`2026.11.23-1` 这种；非空、无空白、≤120 —— 它会进目录名与日志） */
export const releaseIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine((value) => !/\s/u.test(value), { message: 'release id must not contain whitespace' })

/**
 * 目标平台（`os/arch`，可带 variant，如 `linux/arm64/v8`）。
 *
 * ⚠️ 只做**形状**校验；"这台 host 的架构在覆盖范围内"由 host 自己比（见 `sandboxHostMatchesPlatform`）。
 */
export const releasePlatformSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9]+\/[a-z0-9_]+(\/[a-z0-9_]+)?$/u, { message: 'platform must look like os/arch[/variant]' })

/** `platform.*` 的键（五个角色，与 `rollout.sh --role` 一致） */
export const RELEASE_PLATFORM_ROLES = ['backend', 'gateway', 'frontend', 'sandboxHost', 'sandboxBuilder'] as const
export type ReleasePlatformRole = (typeof RELEASE_PLATFORM_ROLES)[number]

/**
 * `sandbox.base / toolbox / host / builder` 这类单 digest 制品。
 * （`infra.*` 与运行时也用它 —— 它们都是"一个 digest 的镜像"。）
 */
export const releaseImageRefSchema = z.object({
  digest: containerDigestSchema,
})
export type ReleaseImageRef = z.infer<typeof releaseImageRefSchema>

/**
 * `sandbox.base` 等"有可读名字"的制品：契约里只认 `digest`，`repo` / `name` 仅供人看与拉取拼接。
 * ⚠️ `repo`（`registry.example.com/doubulea/sandbox-base`）**不是** tag：按 digest 拉时形式是
 * `{repo}@{digest}`（见 {@link imageRefWithDigest}）。
 */
export const releaseNamedImageRefSchema = z.object({
  digest: containerDigestSchema,
  repo: z.string().trim().min(1).max(255).optional(),
  name: z.string().trim().min(1).max(200).optional(),
})
export type ReleaseNamedImageRef = z.infer<typeof releaseNamedImageRefSchema>

/**
 * `sandbox.agent`：`{version, seed, tools}` —— **不重复** `contracts` 里的字段（设计稿 §5.2 规则）。
 */
export const releaseAgentRefSchema = z.object({
  version: z.number().int().positive(),
  seed: containerDigestSchema,
  tools: containerDigestSchema,
})
export type ReleaseAgentRef = z.infer<typeof releaseAgentRefSchema>

/** `contracts`：agent 是**数组**（一份 release 可声明能服务的多个 agent 契约版本），其余是整数 */
export const releaseContractsSchema = z.object({
  agent: z.array(z.number().int().positive()).min(1),
  sandboxSpec: z.number().int().positive(),
  hostApi: z.number().int().positive(),
  buildApi: z.number().int().positive(),
})
export type ReleaseContracts = z.infer<typeof releaseContractsSchema>

/** `inputsHash.*` 的键（= 每个制品的"输入目录内容 hash 树"根，见 {@link computeInputsHashRoot}） */
export const RELEASE_INPUTS_HASH_KEYS = [
  'backend',
  'gateway',
  'frontend',
  'sandboxHost',
  'sandboxBuilder',
  'base',
  'toolbox',
  'agent',
  // P1-25b-8：三个侧车是独立制品（改它们不重建 host）⇒ 各自有输入 hash。
  'infraEgress',
  'infraRelay',
  'infraDockerCli',
] as const
export type ReleaseInputsHashKey = (typeof RELEASE_INPUTS_HASH_KEYS)[number]

export const releaseInputsHashSchema = z.object({
  backend: containerDigestSchema,
  gateway: containerDigestSchema,
  frontend: containerDigestSchema,
  sandboxHost: containerDigestSchema,
  sandboxBuilder: containerDigestSchema,
  base: containerDigestSchema,
  toolbox: containerDigestSchema,
  agent: containerDigestSchema,
  // P1-25b-8：新增三项。**可选**，这样 b-8 之前的 `--previous` manifest 仍能作为增量基线
  //（缺这三个键 ⇒ `changedProducts` 判 `added` ⇒ 首次构建三侧车）。
  infraEgress: containerDigestSchema.optional(),
  infraRelay: containerDigestSchema.optional(),
  infraDockerCli: containerDigestSchema.optional(),
})
export type ReleaseInputsHash = z.infer<typeof releaseInputsHashSchema>

/**
 * `signing` 头（P1-25a-2）：**分离式签名**用的公钥与 `keyId`。
 *
 * 为什么 manifest 里要带公钥：`release.json.sig` 与 manifest 一起分发，验签需要一把公钥；
 * 若公钥只在"部署包里的某个文件"里，那么"换钥"就要两个发布物同批更新（漏一个就全链路起不来）。
 * ⇒ 公钥跟 manifest 走、**同时**与 `.sig` 互锁（`.sig.keyId` / `.sig.publicKeyPem` 必须逐字节等于这里），
 * 于是"把 `.sig` 换成另一把钥签的"会被 manifest 头挡住；真正的信任根是部署包里那一份
 * `*.pub.pem`（`release:check --public-key`，可选）。
 *
 * ⚠️ 这只是**发布身份**，不是 host / builder 的**运行时**签名密钥（那是阶段 b 的
 *    `SANDBOX_HOST_SIGNING_KEY`，按 host 下发，见设计稿 §9）。两者不通用的原因是用途不同：
 *    前者签"这份发布清单"，后者签"这条 host API 请求"。
 */
export const releaseSigningSchema = z.object({
  /** 公钥导出的 `sha256:<16 hex>`（`release:keygen` 生成；换钥一定换 id） */
  keyId: z.string().trim().regex(/^sha256:[0-9a-f]{16}$/u, { message: 'signing.keyId must be sha256:<16 hex>' }),
  /** SPKI PEM 公钥（`-----BEGIN PUBLIC KEY-----`） */
  publicKeyPem: z.string().trim().min(64).max(8192),
})
export type ReleaseSigning = z.infer<typeof releaseSigningSchema>

/**
 * `build` 段（P1-25a-2 的 `release:build` 自述）—— **可选**，全是给人看 / 给 rollout 排障用的。
 *
 * 为什么写进 manifest 而不是只打日志：`.sig` 只证明"这份清单没被改过"，证明不了"它是怎么来的"。
 * 增量发布时运维最常问的一句是"这次为什么只重建了 backend" ⇒ 答案（`plan`）与工具版本、
 * 基线来源（`infra`）必须**随清单固化**，否则只能回 CI 翻日志。
 *
 * ⚠️ 运行期**不读**这一段（控制面按 `inputsHash` / digest 工作）：字段变了不升契约版本。
 */
export const releaseBuildInfoSchema = z.object({
  tool: z.string().trim().min(1).max(64),
  /** `release:build` 的版本（= `package.json.version`；与 registry 无关） */
  version: z.string().trim().min(1).max(64).optional(),
  /** 构建时刻（epoch ms；**不进** `inputsHash`，重新执行同一次发布不改变 hash） */
  builtAt: z.number().int().positive().optional(),
  /** 本次的执行计划（`build` / `reuse` = 制品键；`runtimeBuild` / `runtimeReuse` = 变体 id） */
  plan: z
    .object({
      build: z.array(z.string()),
      reuse: z.array(z.string()),
      runtimeBuild: z.array(z.string()),
      runtimeReuse: z.array(z.string()),
    })
    .optional(),
  /** 镜像仓库前缀与各制品的 repo（rollout 拼 `{repo}@{digest}` 用；**null** = 无 registry） */
  registry: z.string().trim().max(255).nullable().optional(),
  repos: z.record(z.string(), z.string()).optional(),
  /** `infra.*` 的 digest 来源说明（阶段 a：与 host 同 digest，见 `release/lib/manifest.mjs`） */
  infra: z
    .object({
      note: z.string().max(400).optional(),
      sameAs: z.string().max(64).optional(),
    })
    .optional(),
  /** `inputsHash[role]` 覆盖到的输入路径里**尚不存在**的（阶段 a 的 b/c 阶段包，或拼错的路径） */
  missingInputs: z.array(z.string()).optional(),
  /** runtime 变体的输入 hash（`runtimes` 的 digest 增量判据；不在 `inputsHash` 的七个键里） */
  runtimeInputsHash: z.record(z.string(), containerDigestSchema).optional(),
  /** 构建机的 `--platform` 覆盖（与 `platforms` 同值，冗余给人看；不在 `inputsHash` 里） */
  platforms: z.array(releasePlatformSchema).optional(),
})
export type ReleaseBuildInfo = z.infer<typeof releaseBuildInfoSchema>

/**
 * 完整 `release.json`（设计稿 §5.2 的形状，逐字段对齐）。
 *
 * ⚠️ 用 `z.object`（默认**剥离**未知键）而不是 `strict`：manifest 由 CI 产出，未来加字段时
 *    旧控制面应该"读得懂的部分照用"而不是整体拒收；**结构性字段缺失**才是硬错。
 *    `release:check` 会另行报告未知键（给人看，见 `release/lib/check.mjs`），但那不属于运行期判据。
 *
 * ⚠️ `signing` / `build` 都是**可选**：阶段 a-1 的 `identity:regression` 用的最小 manifest 不带它们；
 *    `release:check` 对"没有 `signing`"的 manifest 判**失败**（设计稿 §12：验签失败不启动），
 *    对"没有 `build`"的只给一条提示（它是给人看的，不是判据）。
 */
export const releaseManifestSchema = z.object({
  release: releaseIdSchema,
  /** 本 manifest 覆盖的目标平台（**变了就是整体重建**；不进 `inputsHash`） */
  platforms: z.array(releasePlatformSchema).min(1),
  /** 五个角色制品的 digest */
  platform: z.object({
    backend: containerDigestSchema,
    gateway: containerDigestSchema,
    frontend: containerDigestSchema,
    sandboxHost: containerDigestSchema,
    sandboxBuilder: containerDigestSchema,
  }),
  sandbox: z.object({
    host: containerDigestSchema,
    builder: containerDigestSchema,
    base: releaseNamedImageRefSchema,
    toolbox: releaseNamedImageRefSchema,
    agent: releaseAgentRefSchema,
  }),
  /** 基线 runtime：变体 id → digest（动态构建的 runtime **不回写** manifest，见 §5.2） */
  runtimes: z.record(z.string().min(1).max(200), containerDigestSchema),
  infra: z.object({
    egress: containerDigestSchema,
    relay: containerDigestSchema,
    dockerCli: containerDigestSchema,
  }),
  contracts: releaseContractsSchema,
  inputsHash: releaseInputsHashSchema,
  /** 分离式签名的公钥与 keyId（P1-25a-2；缺省 = 未签名，`release:check` 判失败） */
  signing: releaseSigningSchema.optional(),
  /** `release:build` 的自述（P1-25a-2；纯说明性，运行期不读） */
  build: releaseBuildInfoSchema.optional(),
})
export type ReleaseManifest = z.infer<typeof releaseManifestSchema>

/** 解析 manifest（永不抛错；返回 `ok:false` + 第一条错误给人看） */
export function parseReleaseManifest(raw: unknown): { ok: true; manifest: ReleaseManifest } | { ok: false; error: string } {
  const parsed = releaseManifestSchema.safeParse(raw)
  if (!parsed.success) {
    const first = parsed.error.issues[0]
    const path = first === undefined ? '?' : first.path.join('.')
    return { ok: false, error: `${path}: ${first?.message ?? 'invalid'}` }
  }
  return { ok: true, manifest: parsed.data }
}

// ───────────────────────────── digest 与引用拼接 ─────────────────────────────

/**
 * `{repo}@{digest}` —— **按 digest 拉/引用的唯一写法**。
 *
 * ⚠️ 设计稿 §5.2：「digest 一律是 buildx manifest list 的 top digest，全链路只有一个口径」；
 *    tag 只允许人工排障时出现。所以这里刻意**只提供 `@` 形式**，不提供 `:tag` 形式。
 */
export function imageRefWithDigest(repo: string, digest: string): string {
  return `${repo}@${digest}`
}

/**
 * digest → 宿主缓存目录名（toolbox / agent / runtime 物化目录 `{root}/{digest}`）。
 *
 * `sha256:abc…` 里的 `:` 在 Windows 宿主上不是合法路径字符 ⇒ 统一去掉前缀，**只留 hex**。
 * 这是**唯一**的目录命名规则（host 物化、GC、容器 bind 都按它）。
 */
export function digestDirName(digest: string): string {
  return digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest.replaceAll(/[^a-z0-9.]/giu, '_')
}

/** hex → `sha256:<hex>`（与 {@link digestDirName} 互逆；用于读回目录名） */
export function digestFromDirName(name: string): string {
  return name.startsWith('sha256:') ? name : `sha256:${name}`
}

// ───────────────────────────── inputsHash（变更判据）─────────────────────────────

/** 一次"输入目录"的枚举结果（`release:build` 在 CI 侧生成；本文件只负责把树压成根 hash） */
export interface InputTreeEntry {
  /** 相对制品根目录的路径（`/` 分隔） */
  path: string
  /** 文件内容的字节（目录条目由调用方跳过） */
  content: string | Uint8Array
}

/**
 * 把一棵输入目录压成 sha256（= `inputsHash[role]` 的口径）。
 *
 * 规则（**必须稳定**，否则每次构建都判"变了"、全量重建）：
 *   · 条目按 `path` **字节序**排序（不是 locale 序）；
 *   · 每条写 `path` + `\0` + 内容长度 + `\0` + 内容 + `\0`：长度进哈希 ⇒ `a`/`b` 的拼接歧义不会
 *     让两组不同内容撞出同一个根；
 *   · **不含**目标平台、不含 mtime、不含构建机路径。
 *
 * ⚠️ 用同步的纯 JS SHA-256（`shared` 同时进浏览器图 ⇒ 既不能 `node:crypto` 也不能异步
 *    `crypto.subtle`）。实现复用 `skill.ts#sha256HexBytes`（P1-24a-4 已落地，见其"为什么不用 node:crypto"）。
 */
export function computeInputsHashRoot(entries: readonly InputTreeEntry[], sha256Hex: (bytes: Uint8Array) => string): string {
  const sorted = [...entries].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  const encoder = new TextEncoder()
  const chunks: Uint8Array[] = []
  for (const entry of sorted) {
    const body = typeof entry.content === 'string' ? encoder.encode(entry.content) : entry.content
    chunks.push(encoder.encode(`${entry.path}\0${body.byteLength}\0`), body, encoder.encode('\0'))
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return `sha256:${sha256Hex(merged)}`
}

/**
 * 比较两份 manifest 的 `inputsHash`：给出"**必须重建**"的制品列表（增量发布判据）。
 *
 * 规则（设计稿 §5.2）：
 *   · `previous` 缺失（首次发布 / 换机）⇒ 全部重建；
 *   · 某个 key 不存在于 `next`（不再构建该制品）⇒ 跳过；
 *   · hash 相同 ⇒ 沿用上一份 manifest 的 digest（**不重建**）。
 */
export function changedProducts(
  previous: Partial<Record<ReleaseInputsHashKey, string>> | undefined,
  next: Partial<Record<ReleaseInputsHashKey, string>>,
): { changed: ReleaseInputsHashKey[]; unchanged: ReleaseInputsHashKey[]; added: ReleaseInputsHashKey[] } {
  const changed: ReleaseInputsHashKey[] = []
  const unchanged: ReleaseInputsHashKey[] = []
  const added: ReleaseInputsHashKey[] = []
  for (const key of RELEASE_INPUTS_HASH_KEYS) {
    const nextHash = next[key]
    if (nextHash === undefined) continue
    const prevHash = previous?.[key]
    if (prevHash === undefined) added.push(key)
    else if (prevHash === nextHash) unchanged.push(key)
    else changed.push(key)
  }
  return { changed, unchanged, added }
}

// ───────────────────────────── runtime catalog 分桶 ─────────────────────────────

/**
 * 基线 runtime 的 builder profile 名（设计稿 §5.2：「`release.json.runtimes` 的条目在发布时由 release
 * 以 `builderProfileDigest = release` 写入 `sandbox_runtimes`，之后调度只读它」）。
 */
export const RELEASE_BUILDER_PROFILE = 'release'

/** `sandbox_runtimes.status` 的取值域（`failed` 也登记，好让前端展示"上次失败"而不是空白） */
export const SANDBOX_RUNTIME_STATUSES = ['current', 'partial', 'failed', 'superseded'] as const
export type SandboxRuntimeStatus = (typeof SANDBOX_RUNTIME_STATUSES)[number]

/**
 * runtime catalog 的**桶键**（`sandbox_runtimes` 的唯一索引 = 这三列）。
 *
 * ⚠️ 桶键 = `(variant, baseDigest, builderProfileDigest)`：**每个桶最多一个 `current`**，
 * 不同 profile 的 digest 各占一个桶、互不覆盖。`baseDigest` 不等于当前 `release.json.sandbox.base`
 * 的桶**整体失效**（不参与调度，只供已在跑的容器复用与 GC）。
 */
export const sandboxRuntimeBucketSchema = z.object({
  variant: z.string().trim().min(1).max(200),
  baseDigest: containerDigestSchema,
  builderProfileDigest: z.string().trim().min(1).max(200),
})
export type SandboxRuntimeBucket = z.infer<typeof sandboxRuntimeBucketSchema>

/** `sandbox_runtimes` 的一行（DB 是权威；Redis `runtime:catalog:*` 只是它的缓存视图） */
export const sandboxRuntimeRowSchema = z.object({
  ...sandboxRuntimeBucketSchema.shape,
  /** 本行的镜像 top digest（`status=failed` 时可为空） */
  digest: containerDigestSchema.nullable(),
  status: z.enum(SANDBOX_RUNTIME_STATUSES),
  /** 本 digest 覆盖的平台（`partial` 时只覆盖其中一部分） */
  platforms: z.array(releasePlatformSchema).min(1),
  builtBy: z.string().trim().min(1).max(200).nullable(),
  builtAt: z.number().int().positive().nullable(),
})
export type SandboxRuntimeRow = z.infer<typeof sandboxRuntimeRowSchema>

/** 桶键 → 稳定字符串（**唯一判据**：DB 复合唯一索引、Redis 键、日志都按它；与 `identity.ts#runtimeCatalogKey` 一致） */
export function sandboxRuntimeBucketId(bucket: SandboxRuntimeBucket): string {
  return `${bucket.variant}|${bucket.baseDigest}|${bucket.builderProfileDigest}`
}

/**
 * 从候选行里挑出**某台 host 该用的那一行**（设计稿 §5.2 的调度规则，纯函数）。
 *
 * 顺序：
 *   1. 丢掉 `baseDigest ≠ currentBaseDigest` 的行（base 升级后旧桶整体失效）；
 *   2. 丢掉 `status=failed` / `superseded`；
 *   3. `status=partial` 的行**只有当 host 的平台在 `platforms` 里**才算（否则视为"未安装且不可构建"）；
 *   4. `builderProfileDigest = release` 的行**优先**（同 variant 同时存在 release 桶与动态桶时）；
 *   5. 其余按 `builtAt` 新的优先；仍然并列 ⇒ `undefined`（不下 "猜一个" 的结论）。
 */
export function selectRuntimeForHost(
  rows: readonly SandboxRuntimeRow[],
  query: { variant: string; currentBaseDigest: string; hostProfileDigests: readonly string[]; hostPlatform: string },
): SandboxRuntimeRow | undefined {
  const eligible = rows.filter((row) => {
    if (row.variant !== query.variant) return false
    if (row.baseDigest !== query.currentBaseDigest) return false
    if (row.status === 'failed' || row.status === 'superseded') return false
    if (row.digest === null) return false
    if (!query.hostProfileDigests.includes(row.builderProfileDigest)) return false
    if (row.status === 'partial' && !row.platforms.includes(query.hostPlatform)) return false
    return true
  })
  if (eligible.length === 0) return undefined
  const releaseRows = eligible.filter((row) => row.builderProfileDigest === RELEASE_BUILDER_PROFILE)
  const pool = releaseRows.length > 0 ? releaseRows : eligible
  const sorted = [...pool].sort((left, right) => (right.builtAt ?? 0) - (left.builtAt ?? 0))
  const best = sorted[0]
  if (best === undefined) return undefined
  // 并列且 digest 不同 ⇒ 无法裁决（宁可报"未就绪"，也不在候选之间随机挑一个写进 catalog）
  const tied = sorted.filter((row) => (row.builtAt ?? 0) === (best.builtAt ?? 0))
  if (tied.length > 1 && new Set(tied.map((row) => row.digest)).size > 1) return undefined
  return best
}

// ───────────────────────────── host 侧制品物化（P1-25b-2）─────────────────────────────

/** host 要物化的分层制品（`host` / 侧车不物化 —— 它们是容器镜像，不是 `docker cp` 的字节来源） */
export const HOST_MATERIALIZED_ARTIFACTS = ['toolbox', 'agent'] as const
export type HostMaterializedArtifact = (typeof HOST_MATERIALIZED_ARTIFACTS)[number]

/** 一个 runtime 条目（`release.json.runtimes` 的键 + digest，展开成人看的数组） */
export interface ReleaseRuntimeEntry {
  variant: string
  digest: string
}

/**
 * `release.json` → host 侧**物化清单**（`toolbox` / `agent` 两段 + 全部 runtime）。
 *
 * ★ 为什么这份推导要放在 shared：host 的物化目录名（`{root}/{hex}`）与 gc 的"哪些目录还有人用"
 *   必须用**同一份**判据；控制面算 pull 目标、host 算 catalog 上报、gc 算存活集，三处各写一遍
 *   的症状是静默的 —— 一处用了 `seed`、另一处用了合成 label，于是 gc 把正在用的 agent 目录删掉。
 *
 * @param manifest 已通过 `parseReleaseManifest` 的清单
 * @param agentVersionOf 同一 digest 出现多个 agent `version` 时的仲裁（缺省取最大值）
 */
export function releaseArtifactPlan(
  manifest: {
    runtimes: Record<string, string>
    sandbox: { toolbox: { digest: string }; agent: { version: number; seed: string; tools: string } }
  },
  agentVersionOf: (digest: string, versions: readonly number[]) => number = defaultAgentVersion,
): {
  toolbox: { digest: string; materializedPath: string }[]
  agent: { version: number; digest: string; seed: string; tools: string; materializedPath: string }[]
  runtimes: ReleaseRuntimeEntry[]
} {
  const byDigest = new Map<string, { versions: number[]; seed: string; tools: string }>()
  const remember = (digest: string, version: number, seed: string, tools: string) => {
    const existing = byDigest.get(digest)
    if (existing === undefined) byDigest.set(digest, { versions: [version], seed, tools })
    else if (!existing.versions.includes(version)) existing.versions.push(version)
  }
  const { agent } = manifest.sandbox
  remember(agent.seed, agent.version, agent.seed, agent.tools)
  remember(agent.tools, agent.version, agent.seed, agent.tools)

  const agentEntries = [...byDigest.entries()]
    .map(([digest, item]) => ({
      version: agentVersionOf(digest, item.versions),
      digest,
      seed: item.seed,
      tools: item.tools,
      materializedPath: digestDirName(digest),
    }))
    .sort((left, right) => (left.digest < right.digest ? -1 : left.digest > right.digest ? 1 : 0))

  return {
    toolbox: [{ digest: manifest.sandbox.toolbox.digest, materializedPath: digestDirName(manifest.sandbox.toolbox.digest) }],
    agent: agentEntries,
    runtimes: Object.entries(manifest.runtimes)
      .map(([variant, digest]) => ({ variant, digest }))
      .sort((left, right) => (left.variant < right.variant ? -1 : left.variant > right.variant ? 1 : 0)),
  }
}

/** 同一 digest 有多个 agent `version` 时的缺省仲裁：取最大值（version 只增） */
function defaultAgentVersion(_digest: string, versions: readonly number[]): number {
  return versions.reduce((max, version) => (version > max ? version : max), 0)
}

/**
 * host 的平台是否被 manifest 的 `platforms` 覆盖（`linux/arm64` 与 `linux/arm64/v8` 视为同族）。
 */
export function sandboxHostMatchesPlatform(platforms: readonly string[], hostPlatform: string): boolean {
  const normalizedHost = platformFamily(hostPlatform)
  return platforms.some((platform) => platformFamily(platform) === normalizedHost)
}

/** `os/arch/variant` → `os/arch`（同族比较只看前两段） */
function platformFamily(platform: string): string {
  const parts = platform.trim().split('/')
  return parts.slice(0, 2).join('/')
}

/**
 * 后端配置：环境变量 → 强类型 `config`（P0-1-3）
 *
 * 依据：`docs/02-后端设计.md` §十一（配置清单）+ `docs/子方案/知识库流水线.md` §二（参数总表增量）
 * 真相来源：`infra/.env.example`（模板）/ `infra/.env`（本机，gitignore）
 *
 * 三条约定：
 * 1. **启动即校验**：模块被 import 时就完成校验；缺必填项/格式非法 → stderr 打印
 *    「缺哪几项 + 怎么修」并 `exit 1`（不进入半可用状态）。
 * 2. **进程环境优先**：先按需加载 `infra/.env`，但**不覆盖**已存在的环境变量
 *    （Node `process.loadEnvFile` 行为）—— 容器/CI 注入的值永远压过本机文件。
 * 3. **密钥不出日志**：`credentialMasterKey` 以解码后的 Buffer 持有；打印配置一律走
 *    {@link describeConfig}（只报「是否已设置」，绝不回显明文）。
 *
 * 加载顺序提示：本模块必须**先于** `infra/logger.ts` 求值（logger 依赖 config 的日志级别），
 * 校验失败时 logger 尚不存在，故失败报告走 `console.error`（唯一例外，见 §失败报告）。
 */

import { existsSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { z } from 'zod'

import { defaultIdentityId } from '@doubulea/shared'

import { SANDBOX_RUNTIME_REPO_DEFAULT } from './sandbox/runtimeImages.js'

/** 本文件所在目录（源码期 `backend/src`；构建后 `backend/dist/backend/src`）—— 用于向上找工作区根 */
const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
/** 工作区根标志文件（`06` §3.0：单仓 + pnpm workspace） */
const WORKSPACE_MARKER = 'pnpm-workspace.yaml'
/** 默认环境变量文件（相对工作区根） */
const DEFAULT_ENV_FILE = 'infra/.env'
/** 向上回溯层数上限（源码/产物两级 + 余量，避免异常目录结构下无限循环） */
const MAX_ANCESTOR_HOPS = 8
/** 允许的环境变量文件路径覆写 / 跳过开关（供 CI、验收脚本与容器使用） */
const ENV_FILE_OVERRIDE = 'DOUBULEA_ENV_FILE'
const ENV_FILE_SKIP = 'DOUBULEA_SKIP_ENV_FILE'

// ───────────────────────────── 日志级别 / 枚举类型 ─────────────────────────────

export const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const
export type LogLevel = (typeof LOG_LEVELS)[number]

export const NODE_ENVS = ['development', 'test', 'production'] as const
export type NodeEnv = (typeof NODE_ENVS)[number]

export const EMBEDDING_MODES = ['local', 'api'] as const
export type EmbeddingMode = (typeof EMBEDDING_MODES)[number]

// ───────────────────────────── 环境变量文件定位与加载 ─────────────────────────────

/** `infra/.env` 的定位结果（`--check-config` 与启动日志都会带上，便于排查） */
export interface EnvFileInfo {
  /** 实际加载的文件绝对路径；未加载任何文件时为 undefined */
  path: string | undefined
  /** 人类可读说明：为什么加载 / 为什么没加载 */
  note: string
}

/** 从 `from` 向上查找工作区根（含 `pnpm-workspace.yaml` 的目录） */
export function findWorkspaceRoot(from: string = MODULE_DIR): string | undefined {
  let dir = from
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS; hop += 1) {
    if (existsSync(resolve(dir, WORKSPACE_MARKER))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

/**
 * 定位要加载的环境变量文件（不加载，只解析）。
 * 优先级：`DOUBULEA_ENV_FILE` 显式指定 > 工作区根 `infra/.env` > cwd 及上级的 `infra/.env`。
 * 注意：源码期与产物期的 `MODULE_DIR` 深浅不同，故一律用「向上找标志文件」而非相对层数。
 */
export function resolveEnvFile(
  env: NodeJS.ProcessEnv = process.env,
  from: string = MODULE_DIR,
): EnvFileInfo {
  const skip = (env[ENV_FILE_SKIP] ?? '').trim().toLowerCase()
  if (skip === '1' || skip === 'true') {
    return { path: undefined, note: `${ENV_FILE_SKIP}=1 —— 只读进程环境，未加载任何文件` }
  }

  const override = (env[ENV_FILE_OVERRIDE] ?? '').trim()
  if (override !== '') {
    const target = isAbsolute(override) ? override : resolve(process.cwd(), override)
    return existsSync(target)
      ? { path: target, note: `${ENV_FILE_OVERRIDE} 显式指定` }
      : { path: undefined, note: `${ENV_FILE_OVERRIDE} 指向的文件不存在：${target}` }
  }

  const candidates: string[] = []
  const root = findWorkspaceRoot(from)
  if (root !== undefined) candidates.push(resolve(root, DEFAULT_ENV_FILE))
  candidates.push(resolve(process.cwd(), DEFAULT_ENV_FILE))
  candidates.push(resolve(process.cwd(), '..', DEFAULT_ENV_FILE))

  for (const candidate of candidates) {
    if (existsSync(candidate)) return { path: candidate, note: '自动发现（工作区根/cwd）' }
  }
  return {
    path: undefined,
    note: `未找到 ${DEFAULT_ENV_FILE}（已尝试：${candidates.join(' / ')}）—— 直接使用进程环境变量`,
  }
}

/**
 * 加载环境变量文件到 `process.env`。
 * 语义：**已存在的变量不被覆盖**（容器/CI/shell 传入的值优先），与 12-factor 一致。
 */
export function loadEnvFile(
  env: NodeJS.ProcessEnv = process.env,
  from: string = MODULE_DIR,
): EnvFileInfo {
  const info = resolveEnvFile(env, from)
  if (info.path !== undefined) process.loadEnvFile(info.path)
  return info
}

// ───────────────────────────── zod 基元（空串 = 未设置）─────────────────────────────

/** `.env` 里 `KEY=` 会得到空字符串 —— 一律按「未设置」处理，才能触发必填/默认值语义 */
const emptyToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim() === '' ? undefined : value

/**
 * 「有默认值」的变量：未设置**与空串**都走默认值。
 *
 * ⚠️ 为什么不直接 `.default()`：zod 的默认值只在**最外层输入为 undefined** 时短路，
 * 而 `.env` 里的 `KEY=` 是空字符串（不是 undefined）—— 会被 preprocess 变成 undefined
 * 再喂给内层 schema，于是绕过默认值并报 "Required"。本函数把「空 → 默认值」前置收口。
 *
 * 注意 `fallback` 的类型是**输入类型**（`z.input`）：默认值会原样喂给内层 schema，
 * 由它自己校验/变换（如字节数要再走一次 "100MB" → bytes 的解析）。
 */
function defaultedVar<T extends z.ZodTypeAny>(schema: T, fallback: z.input<T>): z.ZodType<z.output<T>> {
  return z.preprocess((value) => emptyToUndefined(value) ?? fallback, schema)
}

/** 必填文本；缺省消息指名道姓，便于失败报告直接可用 */
const requiredText = (label: string) =>
  z.preprocess(
    emptyToUndefined,
    z
      .string({ required_error: `${label} 未设置（必填）` })
      .trim()
      .min(1, `${label} 不能为空`),
  )

/** 可选文本（空串 → undefined，不落空字符串） */
const optionalText = z.preprocess(emptyToUndefined, z.string().trim().min(1).optional())

/** 逗号分隔的来源列表（CORS 白名单） */
const splitList = (raw: string): string[] =>
  raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '')

/**
 * CORS 来源白名单（`CORS_ORIGINS`，逗号分隔，如 `http://localhost:5174,https://ops.internal`）。
 *
 * ⚠️ 刻意**不允许 `*`**：本服务用 Cookie 会话（`02` §十），`Access-Control-Allow-Origin: *`
 * 与 `credentials` 无法共存，浏览器会直接拒绝；且「反射任意来源 + 带凭据」是实质性的越权面。
 * 未设置时（开发期）由 app.ts 反射请求 Origin，生产未设置则启动告警（见下方 warnings）。
 */
const corsOriginsVar = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .trim()
    .superRefine((value, ctx) => {
      for (const origin of splitList(value)) {
        if (origin === '*') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'CORS_ORIGINS 不能含 *（与 Cookie 凭据冲突）；请逐个列出来源，如 http://localhost:5174',
          })
          continue
        }
        try {
          const parsed = new URL(origin)
          if (parsed.origin !== origin) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `${origin} 不是「来源」写法（须为 scheme://host[:port]，不带路径），实际解析为 ${parsed.origin}`,
            })
          }
        } catch {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `${origin} 不是合法来源（示例：http://localhost:5174）`,
          })
        }
      }
    })
    .transform(splitList)
    .optional(),
)

/** 必填连接串 + 协议白名单（避免把 redis:// 填进 DATABASE_URL 这类低级错）。
 *
 * ⚠️ 只校验 scheme，**不重写**连接串 ⇒ query 参数（如 `options=-c%20TimeZone%3DUTC`）
 *    原样保留、原样交给 `@prisma/adapter-pg`。不要在这里做 URL 归一化/裁剪。
 */
const requiredUrl = (label: string, schemes: readonly string[]) => {
  const allowed = schemes.map((scheme) => `${scheme}://`).join(' 或 ')
  return requiredText(label).refine(
    (value) => {
      try {
        return schemes.includes(new URL(value).protocol.replace(':', '').toLowerCase())
      } catch {
        return false
      }
    },
    { message: `${label} 不是合法连接串（须以 ${allowed} 开头）` },
  )
}

/** 可选 URL（出现时必须合法） */
const optionalUrl = (label: string, schemes: readonly string[]) =>
  z.preprocess(
    emptyToUndefined,
    z
      .string()
      .trim()
      .refine(
        (value) => {
          try {
            return schemes.includes(new URL(value).protocol.replace(':', '').toLowerCase())
          } catch {
            return false
          }
        },
        { message: `${label} 不是合法 URL（须以 ${schemes.map((s) => `${s}://`).join(' 或 ')} 开头）` },
      )
      .optional(),
  )

/** 一台可调用的 builder（`builderId@url`；P1-25c-2） */
export interface SandboxBuilderTargetConfig {
  builderId: string
  builderUrl: string
}

/**
 * `SANDBOX_BUILDER_TARGETS` → 目标表（`builderId@http://host:port,...`）。
 *
 * 单台部署仍可用 `SANDBOX_BUILDER_ID` + `SANDBOX_BUILDER_URL`（本项非空时以本项为准）。
 * ⚠️ 在**启动期**校验并抛错：地址写错 / id 重复时应该拒绝启动，而不是等第一次构建才 401。
 */
export function parseSandboxBuilderTargets(
  raw: string | undefined,
  fallbackId: string | undefined,
  fallbackUrl: string | undefined,
): SandboxBuilderTargetConfig[] {
  const text = raw?.trim() ?? ''
  if (text === '') {
    return fallbackId !== undefined && fallbackUrl !== undefined
      ? [{ builderId: fallbackId, builderUrl: normalizeBuilderUrl(fallbackUrl, 'SANDBOX_BUILDER_URL') }]
      : []
  }
  const targets: SandboxBuilderTargetConfig[] = []
  const seen = new Set<string>()
  for (const entry of text.split(',')) {
    const item = entry.trim()
    if (item === '') continue
    const at = item.indexOf('@')
    if (at <= 0 || at === item.length - 1) {
      throw new Error(`SANDBOX_BUILDER_TARGETS 的条目必须写成 builderId@http://host:port，收到：${item}`)
    }
    const builderId = item.slice(0, at).trim()
    const builderUrl = normalizeBuilderUrl(item.slice(at + 1).trim(), 'SANDBOX_BUILDER_TARGETS')
    if (seen.has(builderId)) throw new Error(`SANDBOX_BUILDER_TARGETS 里 builderId 重复：${builderId}`)
    seen.add(builderId)
    targets.push({ builderId, builderUrl })
  }
  return targets
}

/** URL 归一化（去掉末尾 `/`；禁止 query / fragment —— 签名 path 会因此无法预测） */
function normalizeBuilderUrl(value: string, label: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${label} 不是合法 URL：${value}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${label} 只支持 http/https：${value}`)
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new Error(`${label} 不能带凭据 / query / fragment：${value}`)
  }
  return `${url.origin}${url.pathname.replace(/\/+$/u, '')}`
}

/** 整型变量：未设置/空串 → 默认值 */
const intVar = (label: string, fallback: number, options: { min?: number; max?: number } = {}) => {
  const min = options.min ?? 1
  const max = options.max ?? Number.MAX_SAFE_INTEGER
  return defaultedVar(
    z
      .coerce.number({ invalid_type_error: `${label} 必须是数字` })
      .int(`${label} 必须是整数`)
      .min(min, `${label} 不能小于 ${min}`)
      .max(max, `${label} 不能大于 ${max}`),
    fallback,
  )
}

/**
 * 正浮点数变量：未设置/空串 → 默认值。
 * 与 `intVar` 的唯一区别是**不要求整数** —— 沙箱的 CPU 限额就是「1.5 核」这种量。
 * （别为了用它把 `intVar` 放宽成 `number`：`CHUNK_SIZE_DEFAULT` 那类"必须是整数"的口径
 *  正是靠 `.int()` 守着的。）
 */
const floatVar = (label: string, fallback: number, options: { min?: number; max?: number } = {}) => {
  const min = options.min ?? 0.01
  const max = options.max ?? Number.MAX_SAFE_INTEGER
  return defaultedVar(
    z
      .coerce.number({ invalid_type_error: `${label} 必须是数字` })
      .min(min, `${label} 不能小于 ${min}`)
      .max(max, `${label} 不能大于 ${max}`),
    fallback,
  )
}

/** 0–1 之间的小数（相似度阈值等） */
const ratioVar = (label: string, fallback: number) =>
  defaultedVar(
    z
      .coerce.number({ invalid_type_error: `${label} 必须是数字` })
      .min(0, `${label} 不能小于 0`)
      .max(1, `${label} 不能大于 1`),
    fallback,
  )

/** 布尔变量（1/0/true/false/yes/no）；未设置/空串 → undefined（由调用方决定默认） */
const optionalBoolVar = (label: string) =>
  z.preprocess(
    emptyToUndefined,
    z
      .enum(['1', '0', 'true', 'false', 'yes', 'no'], {
        errorMap: () => ({ message: `${label} 只能是 1/0/true/false/yes/no` }),
      })
      .transform((value) => value === '1' || value === 'true' || value === 'yes')
      .optional(),
  )

/** 布尔变量（1/0/true/false/yes/no）；未设置/空串 → 默认值 */
const boolVar = (label: string, fallback: boolean) =>
  defaultedVar(
    z
      .enum(['1', '0', 'true', 'false', 'yes', 'no'], {
        errorMap: () => ({ message: `${label} 只能是 1/0/true/false/yes/no` }),
      })
      .transform((value) => value === '1' || value === 'true' || value === 'yes'),
    fallback ? 'true' : 'false',
  )

/**
 * 字节数：接受 `100MB` / `512KB` / `104857600` 三种写法。
 * 依据：`02` §十一 `UPLOAD_BODY_LIMIT`（默认 100MB）。
 */
const BYTE_UNITS: Readonly<Record<string, number>> = {
  b: 1,
  kb: 1024,
  mb: 1024 * 1024,
  gb: 1024 * 1024 * 1024,
}

export function parseByteSize(input: string | number): number | undefined {
  if (typeof input === 'number') {
    return Number.isFinite(input) && input >= 0 ? Math.floor(input) : undefined
  }
  const matched = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i.exec(input.trim())
  if (matched === null) return undefined
  const value = Number(matched[1])
  const unit = (matched[2] ?? 'b').toLowerCase()
  const factor = BYTE_UNITS[unit]
  if (factor === undefined || !Number.isFinite(value)) return undefined
  return Math.floor(value * factor)
}

/** 字节数变量：保留原始写法（回显用）+ 解析成数值（bodyLimit 用） */
const byteSizeVar = (label: string, fallback: string) =>
  defaultedVar(
    z.string().trim().transform((raw, ctx) => {
      const bytes = parseByteSize(raw)
      if (bytes === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${label} 无法解析（示例：100MB / 512KB / 104857600）`,
        })
        return z.NEVER
      }
      return { raw, bytes }
    }),
    fallback,
  )

/**
 * 凭据加密主密钥（`02` §九/§十）：**必须 32 字节的 base64**。
 * 校验三件事：能解码成 32 字节、是规范 base64（防手抖塞进乱码）、能解码。
 * 失败消息里直接给生成命令 —— 坑预判里点名的「要给出怎么生成」。
 */
const credentialMasterKeyVar = z.preprocess(
  emptyToUndefined,
  z
    .string({ required_error: 'CREDENTIAL_MASTER_KEY 未设置（必填）' })
    .trim()
    .superRefine((value, ctx) => {
      const decoded = Buffer.from(value, 'base64')
      if (decoded.length === 32 && decoded.toString('base64') === value) return
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          `必须是 32 字节的 base64（当前解码后 ${decoded.length} 字节）；` +
          '生成：openssl rand -base64 32',
      })
    }),
)

// ───────────────────────────── 环境变量 schema（键名 = 变量名）─────────────────────────────

/**
 * 键名刻意保持环境变量的原样（SCREAMING_SNAKE），因为：
 * ① 失败报告要把 zod issue 的 `path[0]` 直接当变量名打印；
 * ② 与 `infra/.env.example` 逐行可对照，新增变量时不易漏。
 */
const envSchema = z
  .object({
    // ── 运行期 ──
    NODE_ENV: defaultedVar(
      z.enum(NODE_ENVS, { errorMap: () => ({ message: `NODE_ENV 只能是 ${NODE_ENVS.join('/')}` }) }),
      'development',
    ),
    BACKEND_PORT: intVar('BACKEND_PORT', 3000, { min: 1, max: 65535 }),
    LOG_LEVEL: defaultedVar(
      z.enum(LOG_LEVELS, { errorMap: () => ({ message: `LOG_LEVEL 只能是 ${LOG_LEVELS.join('/')}` }) }),
      'info',
    ),
    LOG_PRETTY: optionalBoolVar('LOG_PRETTY'),
    /** CORS 来源白名单（P0-1-4 起生效）；留空 = 开发期反射请求 Origin */
    CORS_ORIGINS: corsOriginsVar,
    /** /health 单项依赖探活超时（P0-1-4；坑预判：PG 挂起不能让探活永不返回） */
    HEALTH_TIMEOUT_MS: intVar('HEALTH_TIMEOUT_MS', 2000, { min: 100, max: 60_000 }),

    // ── 外部依赖（必填）──
    DATABASE_URL: requiredUrl('DATABASE_URL', ['postgresql', 'postgres']),
    REDIS_URL: requiredUrl('REDIS_URL', ['redis', 'rediss']),
    S3_ENDPOINT: requiredUrl('S3_ENDPOINT', ['http', 'https']),
    S3_KEY: requiredText('S3_KEY'),
    S3_SECRET: requiredText('S3_SECRET'),
    S3_BUCKET: requiredText('S3_BUCKET'),
    CREDENTIAL_MASTER_KEY: credentialMasterKeyVar,

    // ── 会话与安全（P0-1-6；`02` §十）──
    /**
     * 会话有效期（小时）。命中后按**半衰期滑动续期**（见 `infra/redis.ts` 的 readSession），
     * 因此「活跃用户不会被踢下线、闲置用户按此上限过期」。
     */
    SESSION_TTL_HOURS: intVar('SESSION_TTL_HOURS', 12, { min: 1, max: 720 }),
    /**
     * 「每请求校验 `user.status`」的缓存窗口（秒）。`02` §十 点名 60s ——
     * 窗口内的状态变更由**写侧的主动失效**兜住（`plugins/session.ts#invalidateUserSnapshot`），
     * 缓存只兜底非本机写入（直接在库里改状态）的场景。
     */
    USER_STATUS_CACHE_TTL_SEC: intVar('USER_STATUS_CACHE_TTL_SEC', 60, { min: 1, max: 600 }),
    /** 会话 Cookie 是否加 `Secure`；未设置时跟随 `NODE_ENV=production` */
    SESSION_COOKIE_SECURE: optionalBoolVar('SESSION_COOKIE_SECURE'),

    // ── embedding 双模式（决策 26 / `02` §八）──
    EMBEDDING_MODE: defaultedVar(
      z.enum(EMBEDDING_MODES, { errorMap: () => ({ message: `EMBEDDING_MODE 只能是 ${EMBEDDING_MODES.join('/')}` }) }),
      'local',
    ),
    EMBEDDING_API_URL: optionalUrl('EMBEDDING_API_URL', ['http', 'https']),
    EMBEDDING_API_KEY: optionalText,
    EMBEDDING_API_MODEL: optionalText,
    LOCAL_EMBEDDING_MODEL_PATH: defaultedVar(z.string().trim().min(1), '/models/bge-m3-int8'),
    /**
     * 本地推理**运行时**模块（P0-1-13）：导出 `createEmbedder({ modelPath, dim })`，
     * 契约见 `02` §八。默认空 = local 模式尚未就绪（待决事项 2：bge-m3 交付物形态未定）。
     */
    LOCAL_EMBEDDING_RUNTIME_MODULE: optionalText,
    /**
     * 一次 embedding 请求塞多少条文本（`子方案①` §4-3 的 `chunk_embed_batch`）。
     * P0-1-15 建库时把它连同 chunk_size 一起**快照**进 KB 的入库参数。
     */
    EMBEDDING_BATCH_SIZE: intVar('EMBEDDING_BATCH_SIZE', 32, { min: 1, max: 512 }),
    EMBEDDING_DIM: intVar('EMBEDDING_DIM', 1024, { min: 1 }),

    // ── 并发与限额（`02` §十一）──
    CHATBOT_CONCURRENCY: intVar('CHATBOT_CONCURRENCY', 50),
    SANDBOX_CONCURRENCY: intVar('SANDBOX_CONCURRENCY', 10),
    SANDBOX_IDLE_TTL_MIN: intVar('SANDBOX_IDLE_TTL_MIN', 30),
    PIPELINE_CONCURRENCY: intVar('PIPELINE_CONCURRENCY', 2),
    UPLOAD_BODY_LIMIT: byteSizeVar('UPLOAD_BODY_LIMIT', '100MB'),
    SSE_PING_INTERVAL_SEC: intVar('SSE_PING_INTERVAL_SEC', 20),
    CONTEXT_ROUNDS: intVar('CONTEXT_ROUNDS', 20),
    TOOL_LOOP_LIMIT: intVar('TOOL_LOOP_LIMIT', 30),
    /**
     * ⚠️ **P0 不生效但保留登记**（`子方案④` §三 2 / §二）：下载形态由签名 URL 改为**后端流式代理**
     * （决定性理由是 HTML/SVG 的 CSP 隔离头只有我方响应头加得上）⇒ "签名 URL 时效"无处可用。
     * 保留它的唯一理由是 P1 若改回签名 URL，这一项**自动生效**（届时还需 `S3_PUBLIC_ENDPOINT`）。
     * **不要**因为"这一项没用"就把它从 `.env` 删掉 —— 删了等于把 P1 的开关也删了。
     */
    ARTIFACT_URL_TTL_MIN: intVar('ARTIFACT_URL_TTL_MIN', 30),

    // ── 沙箱与产物（P0-3-1 首次落地；参数总表 = `子方案/沙箱与引擎集成.md` §二）──
    /**
     * ⚠️ **除 `SANDBOX_IDLE_TTL_MIN` 外，本段全部是「登记但不消费」**（P0-3-1 只做镜像预构建）：
     * 消费方分别是 P0-3-2（容器与配额）、P0-3-3（网络出口）、P0-3-7（产物扫描与保留期）。
     * 一次登记完是刻意的 —— 每批回来改一次 zod schema 会让"缺哪一项"这类失败报告反复变形
     * （同一手法见 MCP 段与 `SANDBOX_IMAGE`）。
     */
    /**
     * `release.json` 的路径（P1-25b-6：控制面读制品目录 / runtime digest / toolbox+agent 身份）。
     * v2 必须配（或用部署包放进 `{STATE_ROOT}/release.json` 的默认位置）。
     */
    SANDBOX_RELEASE_FILE: optionalText,
    /** 最终镜像 = **toolkit 层**（`子方案③` §五 1）；值由 `pnpm sandbox:build` 打印 */
    SANDBOX_IMAGE: optionalText,
    /** base 层镜像（Node + pin 版 pi + 桥扩展）；toolkit 层 `FROM` 它 */
    SANDBOX_IMAGE_BASE: optionalText,
    /**
     * **运行时镜像仓库名前缀**（P1-17a）：后端据此扫本机镜像，得到"有哪些运行时"。
     * 镜像 tag 约定 `<repo>:<id>-v<层版本>`；默认与 `infra/sandbox/versions.mjs#RUNTIME_IMAGE_NAME` 同值。
     */
    SANDBOX_RUNTIME_REPO: defaultedVar(z.string().trim().min(1).max(200), SANDBOX_RUNTIME_REPO_DEFAULT),
    /** 单容器内存上限（MB）。**主限额** —— 10 并发的真实瓶颈是内存，不是核（§二） */
    SANDBOX_MEM_LIMIT_MB: intVar('SANDBOX_MEM_LIMIT_MB', 2048, { min: 128, max: 65_536 }),
    /** 单容器 CPU 上限（核）。为辅：只防单容器跑飞拖垮宿主 ⇒ 可以是 1.5 这样的小数 */
    SANDBOX_CPU_LIMIT: floatVar('SANDBOX_CPU_LIMIT', 1.5, { min: 0.1, max: 64 }),
    /** 单容器进程数上限。防 fork 炸弹，但 pandas / node 都要开子进程 ⇒ 别给小（§二） */
    SANDBOX_PIDS_LIMIT: intVar('SANDBOX_PIDS_LIMIT', 512, { min: 16, max: 65_536 }),
    /** 容器 `/tmp`（tmpfs，`nosuid,nodev,noexec`）。只放小临时文件，大产物落工作区 */
    SANDBOX_TMPFS_MB: intVar('SANDBOX_TMPFS_MB', 64, { min: 1, max: 65_536 }),
    /**
     * 沙箱代理 listener 的端口（**内网**，只有沙箱专用 bridge 可达；与 `BACKEND_PORT` 分开）。
     * ⚠️ P0 的 `BACKEND_PORT` 是 13000 ⇒ 这里取 13001，不要顺手写成 13000。
     */
    SANDBOX_CALLBACK_PORT: intVar('SANDBOX_CALLBACK_PORT', 13001, { min: 1, max: 65_535 }),
    /** per-container token 长度（字符）。43 = `randomBytes(32)` 的 base64url，与会话令牌同规格 */
    SANDBOX_TOKEN_LEN: intVar('SANDBOX_TOKEN_LEN', 43, { min: 16, max: 256 }),
    /**
     * 容器侧调代理的超时（秒）。
     * ⚠️ **必须 > `MCP_CONFIRM_TIMEOUT_SEC`**（否则用户在确认卡上点时容器已经放弃）——
     * 这条跨字段约束写在下面的 `superRefine` 里，不靠注释提醒。
     */
    SANDBOX_PROXY_TIMEOUT_SEC: intVar('SANDBOX_PROXY_TIMEOUT_SEC', 180, { min: 1, max: 3600 }),
    /**
     * 沙箱出公网的 egress 代理（只放行模型池 baseURL，§四 3 出口①）。
     *
     * ✅ **P0-3-3 定案：落成「HTTP 代理 + 容器环境变量」，值就是本项**（不再走 iptables 白名单方案）。
     * 依据是一次源码级实测：pi 把 `undici.EnvHttpProxyAgent` 装成全局 dispatcher
     * （包内 `dist/core/http-dispatcher.js`），该 agent **自己读 `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`**；
     * pi 的设置项 `httpProxy` 只是"`process.env.HTTP_PROXY ??= <值>`"（即**环境变量优先**）
     * ⇒ 我们**不必**往只读 agent-dir 里烤一个固定值（`子方案③` §十三 待决 7 就此关闭）。
     *
     * ⚠️ **仍然保持"可选"**：不在启动期收紧成必填（那会让每一台没配代理的机器上 `pnpm config:check`
     * 都红，却证不出任何东西），而是在**用它的那一刻**显式失败 —— `sandbox/manager.ts#ensureSandbox`
     * 见不到它就回 `NOT_CONFIGURED` 并说明后果（同 P0-2 的 `resolveChatTarget()` 没 Key ⇒ 424）。
     */
    SANDBOX_EGRESS_PROXY_URL: optionalUrl('SANDBOX_EGRESS_PROXY_URL', ['http', 'https']),
    /**
     * 沙箱出公网**允许的主机白名单**（P1-9 · R11；`子方案/Code模式工作区.md` §五 7.5）。
     *
     * 逗号分隔：`host` / `host:port` / `*.host` / `*`。**默认 `*` = 本期全放行**（设计定案：
     * Code 模式的可用性优先，先让 git clone/commit 跑起来，安全收敛后置）。
     *
     * ⚠️ **强制点不在后端进程里，而在 egress 代理侧**：沙箱挂在 `internal` bridge 上没有公网路由，
     * 出公网只可能经 egress 代理（`SANDBOX_EGRESS_PROXY_URL`）。本项是**平台声明的策略**，
     * 由 `infra/scripts/egress-up.sh` 读 `.env` 里的它、拼进代理白名单（`EGRESS_ALLOW`/热更新文件）；
     * HTTPS(443) 走代理天然生效；SSH(22) 不经 HTTP 代理 ⇒ 见 §7.5 的取舍（本期取"直接放行"口径）。
     */
    SANDBOX_EGRESS_ALLOW_HOSTS: defaultedVar(z.string().trim().min(1), '*'),
    /**
     * 单用户 git 凭据条数上限（P1-9 · R11；§五 7.2）。
     * 上限存在是因为凭据会**解密注入到每个新容器** —— 没上限时一次注入几百条私钥是自伤。
     */
    GIT_CREDENTIAL_MAX_PER_USER: intVar('GIT_CREDENTIAL_MAX_PER_USER', 5, { min: 1, max: 100 }),
    /**
     * **容器眼里**"后端沙箱代理"的地址（`子方案③` §四 3 出口②；P0-3-3 落地）。
     *
     * 默认（不设）= 由专用 bridge 的**网关地址**（从 Docker 里读出来，`sandbox/network.ts`）
     * + `SANDBOX_CALLBACK_PORT` 拼出 —— 那是"后端与 Docker 同宿主"的部署形态（= 生产）。
     * **不做 DNS 猜测、不做兜底**（`06` §六 27）。
     *
     * ⚠️ 显式覆盖只为一类部署：**Docker 跑在虚拟机里**（macOS 上的 OrbStack / Docker Desktop）
     * ⇒ 容器**到不了**跑在 macOS 上的后端（P0-3-3 实测 `ENETUNREACH`：bridge 网关是那台 VM，
     * 不是 macOS）⇒ 那时把它指到一个与沙箱网络双宿的中转地址。生产用不到它。
     */
    SANDBOX_BACKEND_URL: optionalUrl('SANDBOX_BACKEND_URL', ['http']),
    /**
     * 沙箱代理 listener 的**绑定地址**（`02` §4.10；P0-3-3 定案 = 独立 Fastify 实例）。
     *
     * 默认（不设）= 专用 bridge 的网关地址 ⇒ **只有该 bridge 内的容器可达**，
     * 于是"容器能调后端"不会扩成"容器能调到业务 API 的同一台 listener"（暴露面收敛是刻意的）。
     *
     * ⚠️ 覆盖成 `0.0.0.0` 是为上面 `SANDBOX_BACKEND_URL` 说的那类部署
     * （后端不在 Docker 宿主上时，中转容器得连得上它）。
     */
    SANDBOX_LISTEN_HOST: optionalText,
    /**
     * 沙箱**排队队列**的 Redis 键（P0-3-2）。
     *
     * 与 `PIPELINE_QUEUE_KEY` 同一条推理、同一个理由：`REDIS_URL` 是共享资源，
     * 而队列是**被消费**的资源 ⇒ 两个进程用同一个键时"谁取走"是随机的，
     * 症状不是报错而是"验收时好时坏"。可换键 = 可隔离消费方。
     */
    SANDBOX_QUEUE_KEY: defaultedVar(z.string().trim().min(1), 'sandbox:queue'),
    /**
     * **v1 实例 id 的兼容别名**（P1-25e-3 起不再是独立身份）。
     *
     * 控制面身份统一为 `CONTROL_PLANE_ID`；本变量只用于两个目的：
     *   ① 部署脚本里的 `INSTANCE_ID`（`deploy/scripts/_lib.sh`）尚未改名，仍从它取；
     *   ② 未显式配 `CONTROL_PLANE_ID` 时，用它作为控制面 id 的**向后兼容默认值**。
     * ⚠️ e-5 的 pin/环境清扫会删掉它；新部署请只写 `CONTROL_PLANE_ID`。
     */
    SANDBOX_INSTANCE_ID: optionalText,
    /**
     * 别的组件 / 网关**回连本实例**的地址（`host:port`，P1-14 §四）。
     * 默认不设 ⇒ 由 `os.hostname() + BACKEND_PORT` 拼出（`sandbox/owner.ts#instanceAdvertiseAddr`）。
     * 既是网关转发的目标，也是在线注册表里记的值。
     */
    SANDBOX_INSTANCE_ADVERTISE_ADDR: optionalText,
    /**
     * 本进程的**控制面副本 id**（P1-25a-4；设计稿 §四）。
     *
     * 默认 = `os.hostname():p<pid>`（与 `SANDBOX_INSTANCE_ID` 同一规则，`shared#defaultIdentityId`）。
     * 它进 `cp:instance:{controlPlaneId}`（v2 网关**唯一**上游表），
     * 也进 `chat.active` 快照的 `controlPlaneId` 字段（gateway 据此做粘性 / 确认类回调归属）。
     * ⚠️ **全局唯一是硬约束**：同名仍在线 ⇒ 启动时 `SET NX` 抢注失败 ⇒ **拒绝启动**（`sandbox/owner.ts#claimControlPlaneIdentity`）。
     */
    CONTROL_PLANE_ID: optionalText,
    /**
     * 本进程若作为**沙箱 host** 运行时的 id（P1-25a-4；设计稿 §四）。
     *
     * 默认 = `os.hostname():p<pid>`。它进 `sandbox:host:{hostId}`（控制面调度 / 管理页）。
     * ⚠️ 真正的 host 进程会写真实能力；legacy 执行面的控制面只写一条 `ready=false` 占位
     * 的空能力注册值，让新键与旧键**并存**、可被读侧与回归脚本看见。同名在线 ⇒ 拒启（同 `CONTROL_PLANE_ID`）。
     */
    SANDBOX_HOST_ID: defaultedVar(
      z.string().trim().min(1).max(120),
      defaultIdentityId({ hostname: hostname(), suffix: 'pid', pid: process.pid }),
    ),
    /**
     * 若作为 **builder** 运行时的 id（P1-25a-4；设计稿 §四）—— 进 `build:job` / `build:lock` 的审计字段。
     * builder 进程属**阶段 c**；后端（控制面）不建构建作业，故**不给默认值**（`undefined` = 未配置）。
     */
    SANDBOX_BUILDER_ID: optionalText,
    /** builder 签名 API 基址（控制面 `builderClient` 用）；阶段 c 起才有调用方，故**不给默认值**。 */
    SANDBOX_BUILDER_URL: optionalUrl('SANDBOX_BUILDER_URL', ['http', 'https']),
    /**
     * 多台 builder（P1-25c-2）—— `builderId@http://host:port` 逗号分隔。
     * 单台部署仍可用 `SANDBOX_BUILDER_ID` + `SANDBOX_BUILDER_URL`（两者都给时以本项为准）。
     * ⚠️ `builderId` 必须与 builder 自己的 `SANDBOX_BUILDER_ID` 逐字一致（信封头 `x-host-id`）。
     */
    SANDBOX_BUILDER_TARGETS: optionalText,
    /** 控制面 ↔ builder 的 HMAC 共享密钥（与 builder 自己的 `SANDBOX_BUILDER_SIGNING_KEY` 同值） */
    SANDBOX_BUILDER_SIGNING_KEY: optionalText,
    /** builder 普通调用（capabilities / snapshot / cancel）的超时（毫秒；构建启动另有 builder 自己的上限） */
    SANDBOX_BUILDER_CALL_TIMEOUT_MS: intVar('SANDBOX_BUILDER_CALL_TIMEOUT_MS', 30_000, { min: 1_000, max: 600_000 }),
    /**
     * `build:lock:{idempotencyKey}` 的 TTL（秒；P1-25c-2）。
     * 默认比 builder 构建墙钟（1800s）多留 5 分钟：锁活到 job 结束即可，过期后同键可重试。
     */
    SANDBOX_BUILD_LOCK_TTL_SEC: intVar('SANDBOX_BUILD_LOCK_TTL_SEC', 2_100, { min: 60, max: 7_200 }),
    /** `build_jobs` 终态后 Redis 缓存视图的 TTL（秒；DB 仍是唯一权威） */
    SANDBOX_BUILD_JOB_CACHE_TTL_SEC: intVar('SANDBOX_BUILD_JOB_CACHE_TTL_SEC', 600, { min: 60, max: 86_400 }),
    /** host 签名 API 的共享密钥（控制面 ↔ host；阶段 b 起启用）。⚠️ 与 sandbox token 分离，不要复用。 */
    SANDBOX_HOST_SIGNING_KEY: optionalText,
    /**
     * egress 策略的**周期下发**间隔（秒；P1-25b-5）。`0` = 只在 `setEgressPolicy` 时推一次。
     *
     * 设计稿 §9：「控制面在策略变更时和周期心跳里把解析后的策略推给每个已注册 host（含 `ready=false`）」。
     * 30s 与 v1 `egress-up.sh --watch` 同档 —— 短到"host 重启后很快收到策略"，长到不会把 Redis 刷爆。
     */
    SANDBOX_EGRESS_PUSH_SEC: intVar('SANDBOX_EGRESS_PUSH_SEC', 30, { min: 0, max: 3600 }),
    /**
     * 制品 GC 周期（秒；P1-25f-1）。`0` = 关闭周期回收（仍可用 ADMIN 端点手动跑）。
     * 默认 6h：GC 会遍历 host 镜像 / 目录并可能 `docker image rm`，不需要像对账那样频繁。
     */
    SANDBOX_ARTIFACT_GC_SEC: intVar('SANDBOX_ARTIFACT_GC_SEC', 21_600, { min: 0, max: 604_800 }),
    /**
     * `sandbox_runtimes` 里 `superseded` / `failed` 行的保留天数（P1-25f-1）。
     * 从最后一次写入（`updated_at`）起算；到期只删 DB 行，镜像由 host 下一轮 GC 回收。
     */
    SANDBOX_RUNTIME_RETENTION_DAYS: intVar('SANDBOX_RUNTIME_RETENTION_DAYS', 14, { min: 1, max: 3650 }),
    /**
     * 会话→实例目录（`sandbox:owner:*`）的键前缀（P1-14 §三 5）。
     * 与 `SANDBOX_QUEUE_KEY` 同族：可换键 = 可隔离消费方（同机多套部署共用一个 Redis 时不串台）。
     */
    SANDBOX_OWNER_KEY_PREFIX: defaultedVar(z.string().trim().min(1), 'sandbox:owner'),
    /**
     * 目录键存活期（秒，P1-14 §四；默认 2h）。
     * ⚠️ **必须 > `SANDBOX_IDLE_TTL_MIN × 60`**（否则容器还在、目录已过期 ⇒ 会话被重钉到别的实例）
     * —— 这条跨字段约束写在下面的 `superRefine` 里。
     * ⚠️ 它只覆盖**容器寿命**；工作区（寿命按天计）另有一份更长的钉机记录（`workspace/owner`），
     * 见 `sandbox/owner.ts#ensureWorkspaceOwner`（§十六 B/C）。
     */
    SANDBOX_OWNER_TTL_SEC: intVar('SANDBOX_OWNER_TTL_SEC', 7200, { min: 60, max: 2_592_000 }),
    /**
     * 实例心跳续期间隔（秒，P1-14 §八 4）。**仅开启 Redis 注册时生效**，注册键 TTL = **3×** 本值；
     * `0` = 关闭自动发现（网关退化为静态 `ROUTER_UPSTREAMS`）。进程退出时 `DEL`，崩溃靠 TTL 摘除。
     */
    SANDBOX_INSTANCE_HEARTBEAT_SEC: intVar('SANDBOX_INSTANCE_HEARTBEAT_SEC', 30, { min: 0, max: 3600 }),
    /**
     * 排队项的存活时长（秒，P0-3-2）。**两个语义共用一个数，是刻意的**：
     *   ① 它是"这条排队项什么时候算孤儿"（对应它的那条 SSE 流已经断了）；
     *   ② 它是**等待预算** —— 等这么久还拿不到名额就报超时（而不是无限挂着）。
     * 两者合一是因为"等了 X 秒还在等"与"这条项已经没人要了"在行为上应当是同一条线；
     * 分开设两个数只会造出"已经没人等、但它还占着位置"的中间态。
     */
    SANDBOX_QUEUE_TTL_SEC: intVar('SANDBOX_QUEUE_TTL_SEC', 600, { min: 10, max: 86_400 }),
    /**
     * 周期对账（孤儿回收 + 空闲回收）的间隔（秒，P0-3-2）。
     * 定成配置项的理由与所有"窗口类"参数相同：**要能注入小值才验得了一条"等它回收"的断言**，
     * 而 60 秒的默认值是"人工操作也有机会看到结果"与"不空转"之间的折中。
     */
    SANDBOX_REAP_INTERVAL_SEC: intVar('SANDBOX_REAP_INTERVAL_SEC', 60, { min: 5, max: 3600 }),
    /**
     * `CREATING` 行/容器的宽限期（秒，P0-3-2）。
     *
     * 为什么必须有：对账器会把"账本里没有活体行的容器"判成孤儿，而**创建过程中**的那一两秒
     * 恰恰是这个形态（行是 `CREATING`、容器刚起来）。没有宽限期，一轮刚好踩在中间的对账
     * 就会把一次正常创建打成孤儿 —— 症状是"偶尔有一轮任务容器起来就被删"。
     * ⚠️ 它**必须大于对账间隔**（否则"宽限期"比"检查周期"还短，等于没有），这条跨字段约束
     * 写在下面的 `superRefine` 里。
     */
    SANDBOX_CREATE_GRACE_SEC: intVar('SANDBOX_CREATE_GRACE_SEC', 120, { min: 10, max: 3600 }),
    /** 产物单文件上限（MB）；超出记**告警并跳过**（不是静默丢，§十一 2） */
    ARTIFACT_MAX_FILE_MB: intVar('ARTIFACT_MAX_FILE_MB', 50, { min: 1, max: 4096 }),
    /** 单轮产物扫描的文件数上限；超出即截断并告警（防引擎写一万个小文件打爆上传） */
    ARTIFACT_SCAN_MAX_FILES: intVar('ARTIFACT_SCAN_MAX_FILES', 200, { min: 1, max: 100_000 }),
    /**
     * 产物**文件**在对象存储的保留期（天）。
     * ⚠️ 与 `ARTIFACT_URL_TTL_MIN`（下载**链接** 30 分钟）是**两件事**：前者是文件的寿命、
     * 后者是链接的时效。不定这个数，产物就是一个只涨不跌的口子（§十一 4）。
     */
    ARTIFACT_RETENTION_DAYS: intVar('ARTIFACT_RETENTION_DAYS', 7, { min: 1, max: 3650 }),

    // ── 定时任务（P1-6，2026-10-09 需求变更）──
    /**
     * 调度器 tick 间隔（秒）。定成配置项的理由与所有"窗口类"参数相同：要能注入小值才验得了一条
     * "到点触发"的断言。默认 30s 是"分钟粒度够用"与"不空转"的折中（cron 最小粒度是分钟）。
     */
    SCHEDULED_TASK_TICK_SEC: intVar('SCHEDULED_TASK_TICK_SEC', 30, { min: 5, max: 3600 }),
    /**
     * 单次定时运行的**墙钟上限**（分钟）：到点派活后，超过它仍未收口就中断（`AbortController`）。
     * 必须有 —— 无人值守的运行没有"用户点停止"这条兜底，卡住的引擎会一直占着沙箱名额。
     */
    SCHEDULED_TASK_RUN_TIMEOUT_MIN: intVar('SCHEDULED_TASK_RUN_TIMEOUT_MIN', 30, { min: 1, max: 1440 }),
    /**
     * 一轮 tick 最多处理多少条到期任务（防止积压时一次性拉起过多运行打爆沙箱）。
     * 超出的留到下一轮（`nextRunAt` 已按 cron 推进，不会丢触发——只可能延后到后续 tick）。
     */
    SCHEDULED_TASK_MAX_DUE_PER_TICK: intVar('SCHEDULED_TASK_MAX_DUE_PER_TICK', 20, { min: 1, max: 200 }),
    /** 通知 webhook 的单次请求上限（毫秒）；企微/飞书都是即时返回，超时只记 warn（不拖垮那一轮） */
    NOTIFY_TIMEOUT_MS: intVar('NOTIFY_TIMEOUT_MS', 10_000, { min: 500, max: 120_000 }),

    // ── 长期记忆（P1-8 / v2 P1-8a）──
    /** 每个用户的记忆条目上限（达到后自动提取停止写入、显式添加也给提示，见 HCI §5.5） */
    MEMORY_MAX_PER_USER: intVar('MEMORY_MAX_PER_USER', 500, { min: 1, max: 100_000 }),
    /** USER 画像常驻注入上限的**默认/兜底**（v2 起每用户在 `users.memory_profile_max` 单独调，默认 10） */
    MEMORY_INJECT_MAX: intVar('MEMORY_INJECT_MAX', 10, { min: 1, max: 100 }),
    /** "待展示记忆提示"（toast 晚一拍）在 Redis 里的存活时长（秒） */
    MEMORY_NOTICE_TTL_SEC: intVar('MEMORY_NOTICE_TTL_SEC', 3600, { min: 30, max: 86_400 }),

    // ── Code 模式工作区（P1-9；参数总表 = 子方案 §十一）──
    /**
     * 宿主 canonical 工作区根目录。一个会话一份：`{WORKSPACE_ROOT}/{conversationId}`，
     * bind mount 进容器 `/work`（§四 1）。多机形态下指向本机本地盘（路线 A，§十六），不共享。
     */
    WORKSPACE_ROOT: defaultedVar(z.string().trim().min(1), '/var/lib/doubulea/workspaces'),
    /**
     * 工作区（agent 的**临时草稿台**）保留期（天）。
     *
     * ★ 2026-10-28（用户反馈「NGPOS 星礼包会话生成的 docx 没了」）：
     *   原来它与 `ARTIFACT_RETENTION_DAYS` 共用同一个值（已决 4 的"同口径"），结果是
     *   **工作区跟着产物一起 7 天到期被整份清掉**（本地目录 + 历史字节 + S3 冷备 + DB 行），
     *   用户明确要的交付物（如 agent 生成的 docx）也随之消失且不可恢复。
     *   两者是**不同生命周期**的东西 ⇒ 拆成独立变量（默认仍是 7 天，行为不变，
     *   但可以单独调大；且下面 {@link WORKSPACE_RETENTION_PROTECT_USER_EDIT_DAYS} 与
     *   "有交付物就跳过"两条保护会拦住真正危险的清理）。
     */
    WORKSPACE_RETENTION_DAYS: intVar('WORKSPACE_RETENTION_DAYS', 7, { min: 1, max: 3650 }),
    /**
     * **用户手写过的文件**额外保护（天）：工作区到期时，只要该会话存在"用户显式保存过"的文件
     * 且其最近一次写入在这么多天以内，就**跳过整份清理**（下轮再判）。
     *
     * ★ 2026-10-28：用户手打的东西不该和 agent 的中间产物同命。默认 30 天 ⇒
     *   只要 30 天内亲手改过这个工作区，它就不会被自动回收。
     */
    WORKSPACE_RETENTION_PROTECT_USER_EDIT_DAYS: intVar('WORKSPACE_RETENTION_PROTECT_USER_EDIT_DAYS', 30, {
      min: 0,
      max: 3650,
    }),
    /**
     * **连续工作空间项目**的保留期（天，P1-26c）：项目**软删后**才开始计时，
     * 超过它才由 reaper 收项目工作区（目录 + 索引 + 冷备）。
     *
     * ★ 与 `WORKSPACE_RETENTION_DAYS`（会话私有工作区，按"最后写入"计时）**刻意不同**：
     *   项目工作区是长期空间，默认永久保留；只有人主动删项目、且过了这段宽限期才回收。
     *   默认 30 天，给出"误删可恢复"的窗口。
     */
    PROJECT_WORKSPACE_RETENTION_DAYS: intVar('PROJECT_WORKSPACE_RETENTION_DAYS', 30, { min: 1, max: 3650 }),
    /** 单文件上限（MB）。编辑器只内联打开这以下；超限只读/下载（§九 配额） */
    WORKSPACE_MAX_FILE_MB: intVar('WORKSPACE_MAX_FILE_MB', 10, { min: 1, max: 4096 }),
    /**
     * 单会话文件数上限（防爆，§九）。
     *
     * ★ **2026-10-15 放开（待决 7 定案）**：原默认 2000 会顶爆**真实仓库** —— 索引把 `.git/**`
     *   也算作工作区内容（`.git` 属内容、只是不进产物），一次 `git clone` 后 loose objects /
     *   hooks / refs 很容易把活文件数推到 2000，于是"新建/上传任何文件"都回
     *   `工作区文件数已达上限（2000）`。默认提到 20000（依赖目录仍不进索引，故 node_modules 不计）。
     *   ⚠️ 仍可经 env 调小/调大（防爆闸门本身保留，只是给真实仓库留出空间）。
     */
    WORKSPACE_MAX_FILES: intVar('WORKSPACE_MAX_FILES', 20000, { min: 1, max: 1_000_000 }),
    /**
     * 单会话**行数**上限（含墓碑；P1-9 · P6 · R6，更严的数量闸门）。
     * `workspace_files` 唯一键是 `(会话, 路径)` ⇒ agent "建了删、建了删"不同路径时活文件数
     * 永远是 0、墓碑行却无限涨；这一条把**存活 + 墓碑的总行数**也钉住。
     * ⚠️ 必须 ≥ `WORKSPACE_MAX_FILES`（否则永远填不满活文件上限；下面的 superRefine 守着）。
     * ★ 2026-10-15 随 `WORKSPACE_MAX_FILES` 放开同比提到 100000（仍是活文件上限的 5 倍，留出墓碑余量）。
     */
    WORKSPACE_MAX_ROWS: intVar('WORKSPACE_MAX_ROWS', 100000, { min: 1, max: 10_000_000 }),
    /** 单会话总字节上限（MB，§九）。★ 2026-10-15 放开：512 → 2048（真实仓库含 `.git` 常超 512MB） */
    WORKSPACE_MAX_TOTAL_MB: intVar('WORKSPACE_MAX_TOTAL_MB', 2048, { min: 1, max: 1_048_576 }),
    /**
     * 单会话**写入限流**：固定窗口（1 分钟）内允许的内容写次数；`0` = 关闭限流（P1-9 · P6 · R6）。
     * 挡"失控 agent 每秒几百次写"把 PG / FS / S3 打满；超限回 `BUSY`（429）。
     */
    WORKSPACE_WRITE_PER_MIN: intVar('WORKSPACE_WRITE_PER_MIN', 600, { min: 0, max: 100_000 }),
    /** 文件级软锁存活期（秒，心跳续期；§七 1 第 ② 层） */
    WORKSPACE_CLAIM_TTL_SEC: intVar('WORKSPACE_CLAIM_TTL_SEC', 120, { min: 5, max: 86_400 }),
    /**
     * 读接口**内联返回文本**的上限（MB）。
     * 超过它改走字节出口（`/workspace/file/raw`），避免把大文件塞进 JSON（§十一）。
     * ⚠️ 必须 ≤ `WORKSPACE_MAX_FILE_MB`（下面的 superRefine 守着）。
     */
    WORKSPACE_TEXT_INLINE_MAX_MB: intVar('WORKSPACE_TEXT_INLINE_MAX_MB', 2, { min: 1, max: 1024 }),
    /**
     * 「按目录下载为 zip」的**单包文件数**上限（2026-10-29）。
     *
     * 为什么是代码常量级的 env：整包大小已有硬上限（`ZIP_MAX_BYTES` 4GiB，32 位字段），而文件数
     * 才是"把实例拖住"的真实来源（几千个小文件各自一次读盘 + 一次 CRC）。默认 2000 = 工作区
     * 活文件上限（`WORKSPACE_MAX_FILES`）的 1/10，够"下载一个源码目录"，又不至于让一次点击
     * 打满事件循环。超限 ⇒ 413（`app.m284`），让用户按子目录再下。
     */
    WORKSPACE_ZIP_MAX_FILES: intVar('WORKSPACE_ZIP_MAX_FILES', 2000, { min: 1, max: 100_000 }),

    // ── Skill 资产（P1-24a-1；`子方案/Skill能力.md` §2.2 / §6.1）──
    /**
     * Skill 导入（zip 解包）的**硬上限**。四个数字都必须在导入阶段就拦住 ——
     * 一个 50 层深的目录 / 一次解出 20 万个小文件 / 1KB 压成 500MB 的 zip bomb，
     * 只要放进 S3、等到运行时才炸，症状就是"某个 Skill 一加载就 OOM"，而**没有任何报错**。
     * 超限一律 `VALIDATION` 400 + `data.code=SKILL_IMPORT_INVALID` + `data.reasons[]` 逐条说明。
     */
    /** 单个 Skill 的文件数上限（`SKILL.md` + references + assets + scripts 合计） */
    SKILL_MAX_FILES: intVar('SKILL_MAX_FILES', 200, { min: 1, max: 5000 }),
    /** 单文件解压后的字节上限 */
    SKILL_MAX_FILE_BYTES: intVar('SKILL_MAX_FILE_BYTES', 5 * 1024 * 1024, { min: 1024, max: 200 * 1024 * 1024 }),
    /** 整个 Skill 解压后的总字节上限 */
    SKILL_MAX_TOTAL_BYTES: intVar('SKILL_MAX_TOTAL_BYTES', 30 * 1024 * 1024, { min: 1024, max: 1024 * 1024 * 1024 }),
    /** 路径深度上限（`a/b/c` = 3） */
    SKILL_MAX_PATH_DEPTH: intVar('SKILL_MAX_PATH_DEPTH', 8, { min: 1, max: 64 }),
    /**
     * 压缩比上限（解压后总字节 ÷ zip 字节）。超过 ⇒ 按 zip bomb 直接拒绝。
     * 100 倍对"大量重复文本"的 Skill 已经很宽松（正常 Markdown + 模板远低于 20）。
     */
    SKILL_MAX_COMPRESSION_RATIO: intVar('SKILL_MAX_COMPRESSION_RATIO', 100, { min: 1, max: 10_000 }),
    /**
     * 宿主 Skill 副本根目录（P1-24b-1；b-1 起真正建目录 / chown / 挂载）。
     *
     * ⚠️ **缺省是空串 = 跟随 `WORKSPACE_ROOT` 的同级目录**（`{WORKSPACE_ROOT}/../skills`，见下方
     * `skill.runtimeRoot`）。为什么不再硬编码 `/var/lib/doubulea/skills`：
     * `WORKSPACE_ROOT` 是**已经验证可写**的那个根（生产与本地都是宿主绝对路径），而一个独立的默认值
     * 在"只透传了 `WORKSPACE_ROOT`"的部署里会悄悄指到 `/var/lib/doubulea` —— 非 root 进程下建不了它，
     * 症状是 `EACCES: permission denied, mkdir '/var/lib/doubulea'`（本地开发必踩）。
     * 显式配置时仍以本项为准（生产若把 Skill 放在另一块盘上，单独设它即可）。
     */
    SKILL_RUNTIME_ROOT: defaultedVar(z.string().trim(), ''),
    /**
     * Skill 草稿的保留时长（秒，P1-24c-1；c-7a 起落 `skill_drafts` 表）。`GET/PUT` 每次续期（滑窗）。
     *
     * 默认 7 天：草稿已跨设备可恢复，编辑到一半换浏览器 / 换机器仍能继续；审核页每 60s
     * 自动 `PUT` 一次，持续编辑不会到期。过期后草稿（含 S3 临时前缀下的文件）一律 404
     * `SKILL_DRAFT_NOT_FOUND`，过期行由读写路径懒删（`子方案/会话生成Skill.md` §7.2）。
     * 已提交提案的草稿另有 30 天保留期（`SUBMITTED_DRAFT_TTL_SEC`）。
     */
    SKILL_DRAFT_TTL_SEC: intVar('SKILL_DRAFT_TTL_SEC', 7 * 24 * 3600, { min: 60, max: 30 * 24 * 3600 }),
    /** 单份草稿的文件数上限（含 `SKILL.md`；与导入的 `SKILL_MAX_FILES` 分开，草稿是手工编辑的面） */
    SKILL_DRAFT_MAX_FILES: intVar('SKILL_DRAFT_MAX_FILES', 50, { min: 1, max: 500 }),
    /** 草稿单文件字节上限（默认与导入同值 5MB） */
    SKILL_DRAFT_MAX_FILE_BYTES: intVar('SKILL_DRAFT_MAX_FILE_BYTES', 5 * 1024 * 1024, {
      min: 1024,
      max: 200 * 1024 * 1024,
    }),
    /** 草稿 `SKILL.md` 正文的字符上限（码点；默认 20 万，约 800KB UTF-8） */
    SKILL_DRAFT_MAX_MARKDOWN_CHARS: intVar('SKILL_DRAFT_MAX_MARKDOWN_CHARS', 200_000, { min: 1000, max: 5_000_000 }),
    /**
     * 流程抽取（P1-24c-2）的进程级并发上限：抽取是一次**非流式**上游调用（最长几十秒），
     * 与 ChatBot 的对话闸门分开 —— 否则"有人在抽 Skill"会把"有人想聊天"挤掉。
     * 满了立刻 429（`app.m313`），不排队：抽一次要用户点一下，重试成本很低。
     */
    SKILL_EXTRACT_CONCURRENCY: intVar('SKILL_EXTRACT_CONCURRENCY', 2, { min: 1, max: 64 }),
    /**
     * 单次抽取上游调用的超时（毫秒）。抽取是**非流式**调用：上游通常要生成完整正文才结束，
     * 不能用聊天流的 `LLM_REQUEST_TIMEOUT_MS`（60s，覆盖到响应头）—— 实测大 Skill 会 60s 超时。
     * 同时覆盖"发请求 + 读 body"全程（见 `callExtractModel` 的 `timeoutMs`）。
     */
    SKILL_EXTRACT_TIMEOUT_MS: intVar('SKILL_EXTRACT_TIMEOUT_MS', 120_000, { min: 5_000, max: 600_000 }),

    // ── LLM 调用（P0-1-12；`02` §六 + §十一）──
    /**
     * 「到响应头」的上限（连接 + TTFT）。流式路径**收到头就撤**（之后交给 LLM_STREAM_IDLE_TIMEOUT_MS），
     * 非流式路径则覆盖"发请求 + 读 body"全程 —— 报文很小，不必再开一个计时器。
     *
     * 上限 10 分钟：再长就等于没有超时（F 包的 SSE 与网关的 `proxy_read_timeout` 都在分钟级，
     * 这里放任不管不会让任何一条链路变好，只会让"上游挂了"变成"界面一直转圈"）。
     *
     * 默认 60s（原 30s）：思考型模型即使已经显式关掉思考（见 `llm/client.ts#vendorThinkingBody`），
     * 大 prompt / 工具轮次的响应头也可能超过 30s；30s 下实测 4 次里 2 次 504
     * （`UPSTREAM_TIMEOUT · 首次响应（到响应头）`），60s 给一次正常的首包留够余量。
     */
    LLM_REQUEST_TIMEOUT_MS: intVar('LLM_REQUEST_TIMEOUT_MS', 60_000, { min: 500, max: 600_000 }),
    /**
     * 流式响应体传输期「两次数据之间的间隔」上限。每收到一块即重置。
     *
     * 比上面大得多是刻意的：思考型模型（o 系列 / reasoner）在首字之后常有**长静默期**，
     * 但静默期也是有心跳的（多数实现会发空 delta 或 `: keep-alive` 注释行，那也算"收到数据"）；
     * 真出现 2 分钟一个字节都没有，基本可以断定是连接死了。
     */
    LLM_STREAM_IDLE_TIMEOUT_MS: intVar('LLM_STREAM_IDLE_TIMEOUT_MS', 120_000, { min: 1_000, max: 3_600_000 }),

    // ── MCP（P0-2-1 起；`02` §4.7 / `06` §四 4.3）──
    /**
     * MCP 单次请求的上限（毫秒）：「到响应头」与 `tools/call` 的等待共用它。
     *
     * 为什么比 `LLM_REQUEST_TIMEOUT_MS`(60s) 小：MCP 工具调用是**一问一答**的短事务
     * （拉列表、调工具），而对话是一整段流式生成。给 20s 是"够慢的服务端也别把界面吊住"。
     * ⚠️ 交付验收要靠**注入小值**来验超时分支（`06` P0-2-1 验收门槛 3），所以它必须是配置项。
     */
    MCP_REQUEST_TIMEOUT_MS: intVar('MCP_REQUEST_TIMEOUT_MS', 20_000, { min: 200, max: 600_000 }),
    /**
     * 危险工具调用等用户确认的上限（秒），超时按**取消**处理（P0-2-10 消费）。
     *
     * ⚠️ 现在是**登记但不消费**（P0-2-1 只做客户端底座）；写在这里是为了把三个 MCP 配置一次落位，
     * 免得 P0-2-10 再回来改 schema（`SANDBOX_IMAGE` / `TOOL_LOOP_LIMIT` 都是同一手法）。
     * `01` §3.6 的验收要点「取消后流程可继续」必须能注入一个小值才验得了。
     */
    MCP_CONFIRM_TIMEOUT_SEC: intVar('MCP_CONFIRM_TIMEOUT_SEC', 120, { min: 1, max: 3600 }),
    /**
     * 单个 MCP server 进 function 列表的工具数上限（P0-2-6 消费；超限**截断并告警**）。
     *
     * 同样"登记但不消费"。定 64 的理由：一个 server 的工具全塞进上下文会挤掉对话本身，
     * 而模型对几十个工具的挑选准确率也会掉。
     */
    MCP_TOOL_LIMIT: intVar('MCP_TOOL_LIMIT', 64, { min: 1, max: 512 }),
    /**
     * 「直接下发给模型的 MCP 工具」总数量上限（P1-19 工具网关消费）。
     *
     * 语义（策略见 `orchestrator/mcpGatewayModel.ts`）：绑定的全部 MCP 工具总数 **≤ 本值时全部直接下发**；
     * **超过**本值时改走工具网关 —— 只直接下发 Agent 标的"常驻工具"（没有就一个都不直接下发），
     * 其余由模型用 `mcp_list_tools` / `mcp_call_tool` 按需发现与调用。
     * 定 24 的理由：低于它时"全量下发"的上下文成本可接受；高于它时模型挑工具的准确率与
     * 上下文占用一起变差（工具一多，"该用哪个"本身就成了噪声）。
     * ⚠️ 它只影响"下发面"，不影响"能不能调"：走网关时**全部工具仍然可调**，只是要知道名字。
     */
    MCP_INLINE_TOOL_LIMIT: intVar('MCP_INLINE_TOOL_LIMIT', 24, { min: 0, max: 512 }),
    /**
     * 开放平台（P1-22）的**全局默认限额** —— Key 上的同名列可覆盖，缺省走这里。
     *
     * 为什么是"全局默认 + Key 覆盖"而不是只放 Key 上：新签的 Key 不该逼着填写四个数字
     * （绝大多数人用默认值），而运维要能一刀调整全平台的天花板（改 env 重启，不用逐把 Key 改库）。
     * ⚠️ `OPEN_API_DAILY_TOKEN_LIMIT` 的 `0` = **不限**（不是"不能用"）—— 与界面语义一致。
     */
    OPEN_API_MAX_CONCURRENCY: intVar('OPEN_API_MAX_CONCURRENCY', 2, { min: 1, max: 20 }),
    OPEN_API_RATE_LIMIT_PER_MIN: intVar('OPEN_API_RATE_LIMIT_PER_MIN', 120, { min: 1, max: 6000 }),
    OPEN_API_DAILY_TOKEN_LIMIT: intVar('OPEN_API_DAILY_TOKEN_LIMIT', 0, { min: 0, max: 1_000_000_000 }),
    /**
     * 开放层的**审计采样**：每次 `/open/**` 已由 `onResponse` 记一行；这里只在"出事"时补一条
     * 结构化审计（4xx 拒绝 / 429 / 鉴权失败）。默认开（量小、可查），设为 false 只留访问日志。
     */
    OPEN_API_KEY_CACHE_TTL_SEC: intVar('OPEN_API_KEY_CACHE_TTL_SEC', 60, { min: 0, max: 600 }),

    // ── 知识库流水线（子方案① §二 参数总表）──
    CHUNK_SIZE_DEFAULT: intVar('CHUNK_SIZE_DEFAULT', 512),
    CHUNK_OVERLAP_DEFAULT: intVar('CHUNK_OVERLAP_DEFAULT', 64, { min: 0 }),
    EMPTY_TEXT_THRESHOLD: intVar('EMPTY_TEXT_THRESHOLD', 50, { min: 0 }),
    RRF_K: intVar('RRF_K', 60),
    RETRIEVAL_TOPK_DEFAULT: intVar('RETRIEVAL_TOPK_DEFAULT', 5),
    RETRIEVAL_SCORE_DEFAULT: ratioVar('RETRIEVAL_SCORE_DEFAULT', 0.3),
    CANDIDATE_POOL_FACTOR: intVar('CANDIDATE_POOL_FACTOR', 3),
    /**
     * 流水线队列的 Redis 键（P0-1-17）。
     *
     * 为什么值得给一个环境变量：`REDIS_URL` 是**共享**资源（本机一份；内网还可能给多套部署
     * 共用一个实例），而队列是**被消费**的资源 —— 两个进程用同一个键时，谁把 job 取走是随机的。
     * 后果不是"报错"而是"看起来玄学"：验收脚本刚投的 job 被隔壁 dev server 的 worker 吃了，
     * 于是断言时有时无。改一个键就能把消费方隔离开（验收脚本正是这么用的）。
     */
    PIPELINE_QUEUE_KEY: defaultedVar(z.string().trim().min(1), 'pipeline:jobs'),

    // ── 文档图片解析（P0-4-x）──
    /**
     * 单张图片上限（字节）。超过则跳过该图（不因一张大图撑爆内存 / base64 上限）。
     * 10MB 与前端预览的内联闸门同量级（`子方案/文件预览.md`），够覆盖扫描页与常见插图。
     */
    IMAGE_MAX_BYTES: byteSizeVar('IMAGE_MAX_BYTES', '10MB'),
    /** 单篇文档最多处理的图片数（防止"一本图册"把 OCR / 向量化拖成分钟级）。 */
    IMAGE_MAX_COUNT: intVar('IMAGE_MAX_COUNT', 50, { min: 1, max: 1000 }),
    /**
     * 本地 OCR 的语言（`chi_sim` 这类 `+`/`,` 分隔串）。
     *
     * ⚠️ **默认单语言 `chi_sim`，不要随意与 `eng` 混用**（P1-10 实测）：tesseract.js v7
     * 的多语言会互相劣化 —— 中文文档一旦带上 `eng`，前几个字会被英文模型抢成 latin 乱码
     * （`报销` → `报色`、`500` → `S00`）；旧默认 `chi_sim+eng` 只是因 `eng` 加载失败"
     * 侥幸退化成纯 chi_sim"，环境一变（eng 加载成功）即崩。`chi_sim` 对常见英文与数字仍可识别。
     * 确需纯英文场景时，把它设为 `eng`。
     */
    OCR_LANGS: defaultedVar(z.string().trim().min(1), 'chi_sim'),
    /**
     * OCR 语言包目录（离线环境指向本地的 `*.traineddata`）。
     * 不设置时用 tesseract.js 默认（从 CDN 拉取并缓存）——**内网部署必须设置**。
     */
    OCR_LANG_PATH: optionalText,
    /** OCR 缓存目录（tesseract.js 的 `cachePath`；不设置时由其默认处理）。 */
    OCR_CACHE_PATH: optionalText,
    /**
     * tesseract `tessedit_pageseg_mode`（页面分割模式）。默认 6（`SINGLE_BLOCK`，整页单栏）；
     * 稀疏文本（截图/零散文字）可设 11（`SPARSE_TEXT`）——不同文档形态最优值不同，故可配。
     */
    OCR_PSM: intVar('OCR_PSM', 6, { min: 0, max: 13 }),
    /**
     * 交给 tesseract 的目标 DPI（映射到 `user_defined_dpi`）。缺省 DPI 会让 tesseract
     * 按 96 缩放导致小字崩，故显式给一个"文档级"DPI（默认 300）。
     */
    OCR_TARGET_DPI: intVar('OCR_TARGET_DPI', 300, { min: 70, max: 1200 }),
    /**
     * 图像预处理总开关（P1-10，纯 JS）：灰度化 → 对比度拉伸 → Otsu 二值化 → 小图放大 → 轻量去噪。
     * 针对扫描件/照片（低分辨率、光照不均、噪声）收益最大；关掉可对照/回退。
     */
    OCR_PREPROCESS: boolVar('OCR_PREPROCESS', true),
    /**
     * 低清图判据（P1-11）：短边（min(width,height)）**小于**它的图片判为 `unreliable`，
     * **不交给 VLM**（只保留图注 / OCR 文本）—— 实测导出件里的低清缩略图（如 `293×250`）
     * 会让 VLM 一本正经地幻觉，**宁缺毋滥**。默认 256（覆盖实测样例），可按图源定标调整。
     */
    IMAGE_CAPTION_MIN_PX: intVar('IMAGE_CAPTION_MIN_PX', 256, { min: 32, max: 4096 }),
    /**
     * 低清图判据（图片**文字识别**·本地 OCR）：短边（min(width,height)）**小于**它的图片
     * 不跑 OCR（标记 `unreliable`）。与 `IMAGE_CAPTION_MIN_PX`（VLM）**独立** —— 两种识别的
     * 容错不同（OCR 还能靠预处理放大抢救一点，VLM 会幻觉），故各自可调。默认 256。
     */
    IMAGE_OCR_MIN_PX: intVar('IMAGE_OCR_MIN_PX', 256, { min: 32, max: 4096 }),
  })
  .superRefine((env, ctx) => {
    if (env.CHUNK_OVERLAP_DEFAULT >= env.CHUNK_SIZE_DEFAULT) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['CHUNK_OVERLAP_DEFAULT'],
        message: `必须小于 CHUNK_SIZE_DEFAULT（当前 ${env.CHUNK_OVERLAP_DEFAULT} >= ${env.CHUNK_SIZE_DEFAULT}），否则分块会退化`,
      })
    }
    // 沙箱代理超时必须**罩住**确认等待（`子方案③` §二 在 `SANDBOX_PROXY_TIMEOUT_SEC` 那一行
    // 点名的约束）。反过来的症状很难联想：用户在确认卡上点"确认"时，容器早就放弃那次 fetch 了
    // ⇒ 后端把工具调完了，任务却已经收到超时错误 —— 表现为"点了确认也没用"。
    if (env.SANDBOX_PROXY_TIMEOUT_SEC <= env.MCP_CONFIRM_TIMEOUT_SEC) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SANDBOX_PROXY_TIMEOUT_SEC'],
        message:
          `必须大于 MCP_CONFIRM_TIMEOUT_SEC（当前 ${env.SANDBOX_PROXY_TIMEOUT_SEC} <= ${env.MCP_CONFIRM_TIMEOUT_SEC}）：` +
          '否则用户在确认卡上操作时，容器侧的 fetch 已经超时放弃了',
      })
    }
    // 沙箱对账的宽限期必须**罩住**一轮对账间隔（P0-3-2）：反过来的话，"正在创建"的容器
    // 熬不过下一次检查 ⇒ 一次正常创建会被对账器判成孤儿删掉（症状是"偶尔起来就被删"，
    // 且因为要两个配置凑巧错配才复现，最难查）。
    if (env.SANDBOX_CREATE_GRACE_SEC <= env.SANDBOX_REAP_INTERVAL_SEC) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SANDBOX_CREATE_GRACE_SEC'],
        message:
          `必须大于 SANDBOX_REAP_INTERVAL_SEC（当前 ${env.SANDBOX_CREATE_GRACE_SEC} <= ${env.SANDBOX_REAP_INTERVAL_SEC}）：` +
          '宽限期若短于检查周期，正在创建的沙箱会被对账器判成孤儿',
      })
    }
    // 目录键存活期必须**罩住**容器空闲 TTL（P1-14 §四）：反过来的话容器还在、目录先过期 ⇒
    // 下一次 `/chat` 查不到 owner 而被重钉到**别的实例**，于是"容器在 A、账本指向 B"
    // （症状与"孤儿容器"同族，但更隐蔽：容器没被删，只是一直没人用）。
    if (env.SANDBOX_OWNER_TTL_SEC <= env.SANDBOX_IDLE_TTL_MIN * 60) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SANDBOX_OWNER_TTL_SEC'],
        message:
          `必须大于 SANDBOX_IDLE_TTL_MIN × 60（当前 ${env.SANDBOX_OWNER_TTL_SEC} <= ${env.SANDBOX_IDLE_TTL_MIN * 60}）：` +
          '目录键若比容器空闲回收更早过期，会话会被重新钉到别的实例',
      })
    }
    // 内联文本上限必须 ≤ 单文件上限（P1-9）：反过来的话"能打开的文件永远读不全"
    // （超过单文件上限的文件本来就不该进编辑器，而这个不等式保证内联闸门不会比它更宽）。
    if (env.WORKSPACE_TEXT_INLINE_MAX_MB > env.WORKSPACE_MAX_FILE_MB) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['WORKSPACE_TEXT_INLINE_MAX_MB'],
        message:
          `不能大于 WORKSPACE_MAX_FILE_MB（当前 ${env.WORKSPACE_TEXT_INLINE_MAX_MB} > ${env.WORKSPACE_MAX_FILE_MB}）：` +
          '内联闸门比"可打开"的上限还宽，等于对超限文件也会尝试内联',
      })
    }
    // 行数上限必须 ≥ 文件数上限（P1-9 · P6 · R6）：行数（含墓碑）是活文件数的超集，
    // 反过来的话"文件数还没到上限，行数先到了"—— 活文件上限永远填不满，且现象极难联想。
    if (env.WORKSPACE_MAX_ROWS < env.WORKSPACE_MAX_FILES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['WORKSPACE_MAX_ROWS'],
        message:
          `不能小于 WORKSPACE_MAX_FILES（当前 ${env.WORKSPACE_MAX_ROWS} < ${env.WORKSPACE_MAX_FILES}）：` +
          '行数含墓碑、是活文件数的超集，比它小会让"活文件上限"永远填不满',
      })
    }
  })

type EnvVars = z.infer<typeof envSchema>

// ───────────────────────────── 应用配置视图 ─────────────────────────────

/**
 * 应用配置：**按用途分组**（而非变量名平铺），业务代码只依赖这里。
 * 需要环境变量原始名时看 `infra/.env.example`，两者一一对应。
 */
export interface AppConfig {
  nodeEnv: NodeEnv
  isDevelopment: boolean
  isProduction: boolean
  isTest: boolean
  /** HTTP 监听端口（`BACKEND_PORT`）。⚠️ macOS 本机 3000 被别的项目占用，见 `infra/.env` 注释 */
  port: number
  logLevel: LogLevel
  /** 开发期是否用 pino-pretty 着色输出（`LOG_PRETTY`，默认跟随 NODE_ENV） */
  logPretty: boolean
  /** CORS 来源白名单（`CORS_ORIGINS`）；空数组 = 未配置，由 app.ts 反射请求 Origin（仅开发期可接受） */
  corsOrigins: string[]

  db: { url: string }
  redis: { url: string }
  s3: { endpoint: string; key: string; secret: string; bucket: string }
  /** 凭据/Provider Key 加密主密钥（已解码的 32 字节；不进日志，见 `describeConfig`） */
  credentialMasterKey: Buffer

  /** 会话（P0-1-6；`02` §十） */
  session: {
    /** 会话有效期（秒，由 `SESSION_TTL_HOURS` 换算；Redis 键上就是它） */
    ttlSeconds: number
    /** 「每请求校验 user.status」的缓存窗口（秒） */
    statusCacheTtlSec: number
    /** Cookie 是否加 `Secure`（HTTPS-only）。生产默认 true —— 明文 HTTP 上置 false 要自己认风险 */
    cookieSecure: boolean
  }

  embedding: {
    mode: EmbeddingMode
    apiUrl: string | undefined
    apiKey: string | undefined
    apiModel: string | undefined
    localModelPath: string
    /** `mode=local` 时的推理运行时模块（P0-1-13）；未配置即 local 模式未就绪 */
    localRuntimeModule: string | undefined
    /** 一次请求的文本条数（`子方案①` §4-3 的 `chunk_embed_batch`） */
    batchSize: number
    dim: number
    /** `mode=api` 且三项齐备 —— 假时由 P0-1-13 的 provider 初始化硬报错 */
    apiReady: boolean
  }

  concurrency: { chatbot: number; sandbox: number; pipeline: number }
  /**
   * 沙箱（P0-3；参数总表 = `子方案③` §二）。
   * ⚠️ 消费进度：`idleTtlMin` / `limits` / `image` / `queueKey` / `queueTtlSec` / `reapIntervalSec`
   * / `createGraceSec` 自 **P0-3-2** 起有消费方（`backend/src/sandbox/`）；
   * `egressProxyUrl` / `backendUrl` / `listenHost` / `limits` 的网络·限额半边自 **P0-3-3** 起有消费方；
   * `callbackPort` / `tokenLen` / `proxyTimeoutSec` 自 **P0-3-9b** 起有消费方
   * （`sandbox/proxy.ts` 的两个 MCP 代理端点 + `sandbox/token.ts` 的令牌长度）。
   */
  sandbox: {
    /**
     * 本实例是否是**沙箱宿主**（P1-14 · R1）。
     *
     * 由 `sandbox/roleOverride.ts#applySandboxRoleOverride` 在进程入口**就地改写** ——
     * 路由网关与后端共用一个镜像，网关进程（`DOUBULEA_SANDBOX_ROLE=router`）必须把自己关成
     * `false`，否则它会抢实例名、起对账器、起 listener（全是**别的机器的**活）。
     * ⚠️ 它**不是** env 的直接投影：初值恒为 `true`（"本进程是业务后端"），
     *    真正的判据在 `roleOverride.ts`（显式声明优先，其次推断 Docker 可达 + 配了镜像）。
     */
    enabled: boolean
    /** `release.json` 路径（制品目录 / runtime digest / toolbox+agent 身份来源） */
    releaseFile: string | undefined
    /** 空闲回收（分钟）。判据是**最后一次引擎事件的时间**，不是 CPU 占用 */
    idleTtlMin: number
    /** 最终镜像（= toolkit 层）；值来自 `pnpm sandbox:build` 的打印 */
    image: string | undefined
    /** base 层镜像（toolkit 的 `FROM`） */
    imageBase: string | undefined
    /**
     * 运行时镜像仓库名前缀（P1-17a）：后端扫本机 `doubulea/sandbox-runtime:*` 得到可选运行时。
     * `manager.ts#ensureSandbox` 按会话的 `runtime`（id）在探测结果里找；找不到回退 `image`。
     */
    runtimeRepo: string
    /** 沙箱代理 listener 端口（内网） */
    callbackPort: number
    /** per-container token 长度（字符） */
    tokenLen: number
    /** 容器侧调代理的超时（秒）；恒 > `mcp.confirmTimeoutSec`（schema 里守着） */
    proxyTimeoutSec: number
    /**
     * 沙箱出公网的 egress 代理（§四 3 出口①）。未定时 `ensureSandbox()` 会**显式拒绝**建容器
     * （内部网络上没有它 ⇒ 引擎必然调不到模型池）。
     */
    egressProxyUrl: string | undefined
    /**
     * 出网允许的主机白名单（P1-9 · R11；见 `SANDBOX_EGRESS_ALLOW_HOSTS`）。
     * 后端只声明策略，强制点在 egress 代理侧（`infra/scripts/egress-up.sh` 读 `.env` 消费）。
     */
    egressAllowHosts: string
    /** 容器眼里的后端沙箱代理地址；未定时由专用 bridge 的网关地址 + `callbackPort` 算出（P0-3-3） */
    backendUrl: string | undefined
    /** 沙箱代理 listener 的绑定地址；未定时绑专用 bridge 的网关地址（P0-3-3） */
    listenHost: string | undefined
    /** 沙箱排队队列的 Redis 键（P0-3-2） */
    queueKey: string
    /** 排队项存活时长（秒）= 孤儿判定窗口 = 等待预算（P0-3-2） */
    queueTtlSec: number
    /** 周期对账间隔（秒，P0-3-2）；恒 < `createGraceSec`（schema 里守着） */
    reapIntervalSec: number
    /** `CREATING` 行的宽限期（秒，P0-3-2）；恒 > `reapIntervalSec` */
    createGraceSec: number
    /** 网关回连本实例的地址（`host:port`）；未配置 = `os.hostname() + BACKEND_PORT`（`sandbox/owner.ts`） */
    instanceAdvertiseAddr: string | undefined
    /** 控制面副本 id（P1-25a-4；进 `cp:instance:{id}` 与 `chat.active.controlPlaneId`） */
    controlPlaneId: string
    /** 沙箱 host id（P1-25a-4；进 `sandbox:host:{id}`；host 进程属阶段 b） */
    sandboxHostId: string
    /** builder id（阶段 c 起才有消费方；未配置 = `undefined`） */
    builderId: string | undefined
    /** builder 签名 API 基址（阶段 c 起才有消费方） */
    builderUrl: string | undefined
    /** 控制面可调用的 builder 目标表（P1-25c-2；单台部署也可以只用上面两项） */
    builderTargets: readonly SandboxBuilderTargetConfig[]
    /** 控制面 ↔ builder 的 HMAC 共享密钥；未配置 ⇒ 一切构建端点不可用 */
    builderSigningKey: string | undefined
    /** builder 普通调用超时（毫秒） */
    builderCallTimeoutMs: number
    /** `build:lock` 的 TTL（秒） */
    buildLockTtlSec: number
    /** `build:job` 缓存视图 TTL（秒） */
    buildJobCacheTtlSec: number
    /** host 签名 API 的共享密钥（阶段 b 起启用；不得与 sandbox token 复用） */
    hostSigningKey: string | undefined
    /** 会话→实例目录（`sandbox:owner:*`）的键前缀（P1-14 §三 5） */
    ownerKeyPrefix: string
    /** 目录键存活期（秒，跟容器；恒 > `idleTtlMin × 60`，schema 里守着） */
    ownerTtlSec: number
    /** 实例心跳续期间隔（秒；`0` = 关闭自动发现、退化为静态列表） */
    instanceHeartbeatSec: number
    /** egress 策略周期下发的间隔（秒；P1-25b-5；`0` = 只在变更时下发） */
    egressPushSec: number
    /** 制品 GC 周期（秒；`0` = 关闭周期回收） */
    artifactGcSec: number
    /** `sandbox_runtimes` 的 `superseded` / `failed` 行保留天数 */
    runtimeRetentionDays: number
    /** 单容器限额。`cpu` 是浮点（1.5 核），其余是整数 */
    limits: { memMb: number; cpu: number; pids: number; tmpfsMb: number }
  }
  /** LLM 调用（P0-1-12；`backend/src/llm/client.ts` 是唯一消费方） */
  llm: {
    /** 「到响应头」上限（毫秒）。流式收到头即撤，非流式覆盖全程 */
    requestTimeoutMs: number
    /** 流式响应体「两次数据之间的间隔」上限（毫秒） */
    streamIdleTimeoutMs: number
  }
  /**
   * MCP 客户端（P0-2-1）。三个值都来自环境变量，见 `infra/.env.example` 的 MCP 段。
   * ⚠️ 三个**都已接线**：`requestTimeoutMs` 自 P0-2-1、`toolLimit` 自 P0-2-6、
   *    `confirmTimeoutSec` 自 **P0-2-10**（消费方 `orchestrator/sse.ts#awaitConfirm`，
   *    以及 `shared/src/sse.ts#sseConfirmPayloadSchema.expiresAt` 那个倒计时起点）。
   */
  mcp: {
    /** 单次请求上限（毫秒）：到响应头 / `tools/call` 的等待 */
    requestTimeoutMs: number
    /** 危险调用的确认等待上限（秒）；超时按取消（P0-2-10） */
    confirmTimeoutSec: number
    /** 单个 server 进 function 列表的工具数上限；超限截断并告警（P0-2-6） */
    toolLimit: number
    /** 直接下发给模型的 MCP 工具**总数**上限；超过则走工具网关（P1-19） */
    inlineToolLimit: number
  }
  /**
   * 开放平台（P1-22）：Key 未填时的**全局默认限额**（`open_api_keys` 的同名列可覆盖）。
   *
   * 四个值的消费方只有一个（`plugins/openAuth.ts#effectiveOpenLimits`）—— 于是"Key 没填时到底
   * 用多少"不会在路由、服务、报表三处各算一遍。
   */
  openApi: {
    /** 单 Key 并发 `/chat` 上限（默认 2） */
    maxConcurrency: number
    /** 单 Key 每分钟请求上限（默认 120） */
    rateLimitPerMin: number
    /** 单 Key 日 token 上限（**0 = 不限**） */
    dailyTokenLimit: number
    /** 校验链 Key 快照的缓存 TTL（秒）；0 = 不缓存（每请求查库） */
    keyCacheTtlSec: number
  }
  limits: {
    uploadBodyLimitRaw: string
    uploadBodyLimitBytes: number
    ssePingIntervalSec: number
    contextRounds: number
    toolLoopLimit: number
    artifactUrlTtlMin: number
    /** 产物单文件上限（MB）；超出告警跳过（P0-3-7） */
    artifactMaxFileMb: number
    /** 单轮产物扫描文件数上限（P0-3-7） */
    artifactScanMaxFiles: number
    /** 产物**文件**保留期（天）；与 `artifactUrlTtlMin`（链接时效）是两件事（P0-3-7） */
    artifactRetentionDays: number
    /** /health 单项依赖探活超时（毫秒） */
    healthProbeTimeoutMs: number
  }
  /** 知识库流水线默认值（建库时快照，此后按库独立可改）+ 队列（P0-1-17） */
  pipeline: {
    chunkSize: number
    chunkOverlap: number
    emptyTextThreshold: number
    rrfK: number
    retrievalTopK: number
    retrievalScore: number
    candidatePoolFactor: number
    /** 流水线队列的 Redis 键（见 `PIPELINE_QUEUE_KEY` 的注释：可换键 = 可隔离消费方） */
    queueKey: string
    /** 单张图片上限（字节；见 `IMAGE_MAX_BYTES`） */
    imageMaxBytes: number
    /** 单篇文档最多处理的图片数（见 `IMAGE_MAX_COUNT`） */
    imageMaxCount: number
  }

  /** 本地 OCR（`OCR` 模式解析文档图片时用；见 `pipeline/ocr.ts`） */
  ocr: {
    /** 语言列表（已从 `OCR_LANGS` 的 `+`/`,` 分隔串拆好） */
    langs: string[]
    /** 语言包目录；`null` = 用 tesseract.js 默认（CDN） */
    langPath: string | null
    /** 缓存目录；`null` = 由其默认处理 */
    cachePath: string | null
    /** tesseract `tessedit_pageseg_mode`（见 `OCR_PSM`） */
    psm: number
    /** 交给 tesseract 的目标 DPI（`user_defined_dpi`，见 `OCR_TARGET_DPI`） */
    targetDpi: number
    /** 图像预处理总开关（见 `OCR_PREPROCESS`） */
    preprocess: boolean
    /** 低清图判据（短边像素）；低于它**不跑 OCR**、标记 `unreliable`（见 `IMAGE_OCR_MIN_PX`） */
    minShortSidePx: number
  }

  /**
   * 图片"含义"理解（P1-11，轨道二 · VLM 描述）。
   *
   * ⚠️ **模型选择在知识库级**（`knowledge_bases.caption_model_id`，建/改库时从模型池选），
   * 不是环境变量 —— 这里只剩一个流水线级阈值。见 `子方案/图片OCR与图片理解.md` §十 待决 2（已定案）。
   */
  imageCaption: {
    /** 低清图判据（短边像素）；低于它不交给 VLM（见 `IMAGE_CAPTION_MIN_PX`） */
    minShortSidePx: number
  }

  /**
   * 定时任务（P1-6，2026-10-09 需求变更）。消费方 = `scheduler/scheduledTasks.ts`（进程级后台组件，
   * 由 `index.ts` 生命周期驱动）。
   */
  scheduledTask: {
    /** 调度器 tick 间隔（秒） */
    tickSec: number
    /** 单次运行的墙钟上限（分钟），到点派活后超时即中断 */
    runTimeoutMin: number
    /** 一轮 tick 最多处理多少条到期任务 */
    maxDuePerTick: number
    /** 通知 webhook 的单次请求上限（毫秒） */
    notifyTimeoutMs: number
  }

  /**
   * 长期记忆（P1-8）。开关本身存在 `users` 表上（每人一份），这里只有进程级参数。
   * 消费方 = `services/memory.service.ts` / `orchestrator/memoryExtract.ts`。
   */
  memory: {
    /** 每用户条目上限（见 `MEMORY_MAX_PER_USER`） */
    maxPerUser: number
    /** USER 画像常驻上限的默认/兜底（每用户实际值在 `users.memory_profile_max`；见 `MEMORY_INJECT_MAX`） */
    injectMax: number
    /** 待展示提示的 Redis TTL（秒，见 `MEMORY_NOTICE_TTL_SEC`） */
    noticeTtlSec: number
  }

  /**
   * Code 模式工作区（P1-9）。参数总表 = `子方案/Code模式工作区.md` §十一。
   * 消费方 = `backend/src/workspace/`（工作区服务、watcher、reaper）。
   */
  workspace: {
    /** 宿主 canonical 根目录（见 `WORKSPACE_ROOT`；host 模式下只作本机兜底 / 日志） */
    root: string
    /** 单文件上限（MB，见 `WORKSPACE_MAX_FILE_MB`） */
    maxFileMb: number
    /** 单会话文件数上限（见 `WORKSPACE_MAX_FILES`） */
    maxFiles: number
    /** 单会话行数上限，含墓碑（见 `WORKSPACE_MAX_ROWS`；P1-9 · P6 · R6） */
    maxRows: number
    /** 单会话总字节上限（MB，见 `WORKSPACE_MAX_TOTAL_MB`） */
    maxTotalMb: number
    /** 单会话每分钟写次数上限；`0` = 关闭（见 `WORKSPACE_WRITE_PER_MIN`；P1-9 · P6 · R6） */
    writePerMin: number
    /** 文件级软锁存活期（秒，见 `WORKSPACE_CLAIM_TTL_SEC`） */
    claimTtlSec: number
    /**
     * 工作区保留期（天，见 `WORKSPACE_RETENTION_DAYS`）。
     *
     * ★ 2026-10-28：**不再是** `ARTIFACT_RETENTION_DAYS` 的别名 —— 工作区是临时草稿台，
     *   产物是交付物，两者生命周期不同（详见该 env 的注释）。
     */
    retentionDays: number
    /**
     * 用户手写文件的额外保护期（天，见 `WORKSPACE_RETENTION_PROTECT_USER_EDIT_DAYS`）。
     * `0` = 关闭这条保护。
     */
    retentionProtectUserEditDays: number
    /** 读接口内联文本上限（MB，见 `WORKSPACE_TEXT_INLINE_MAX_MB`） */
    textInlineMaxMb: number
    /** 「按目录下载为 zip」的单包文件数上限（见 `WORKSPACE_ZIP_MAX_FILES`） */
    zipMaxFiles: number
  }

  /**
   * 连续工作空间项目（P1-26c）。消费方 = `workspace/reaper.ts`（项目软删后按保留期回收）。
   */
  project: {
    /** 项目软删后的工作区保留期（天，见 `PROJECT_WORKSPACE_RETENTION_DAYS`） */
    workspaceRetentionDays: number
  }

  /**
   * Skill 导入与宿主目录（P1-24a-1）。消费方 = `services/skillZip.ts`（解包校验）
   * 与 `services/skill.service.ts`；b-1 起再有 `sandbox/manager.ts`（只读挂载）。
   */
  skill: {
    /** 文件数上限（见 `SKILL_MAX_FILES`） */
    maxFiles: number
    /** 单文件解压后字节上限（见 `SKILL_MAX_FILE_BYTES`） */
    maxFileBytes: number
    /** 解压后总字节上限（见 `SKILL_MAX_TOTAL_BYTES`） */
    maxTotalBytes: number
    /** 路径深度上限（见 `SKILL_MAX_PATH_DEPTH`） */
    maxPathDepth: number
    /** 压缩比上限（见 `SKILL_MAX_COMPRESSION_RATIO`） */
    maxCompressionRatio: number
    /** 宿主运行时根目录（见 `SKILL_RUNTIME_ROOT`；b-1 起使用） */
    runtimeRoot: string
    /** 草稿（c-1） */
    draft: {
      /** 保留秒数（滑窗；见 `SKILL_DRAFT_TTL_SEC`） */
      ttlSec: number
      /** 文件数上限（含 `SKILL.md`；见 `SKILL_DRAFT_MAX_FILES`） */
      maxFiles: number
      /** 单文件字节上限（见 `SKILL_DRAFT_MAX_FILE_BYTES`） */
      maxFileBytes: number
      /** `SKILL.md` 正文字符上限（见 `SKILL_DRAFT_MAX_MARKDOWN_CHARS`） */
      maxMarkdownChars: number
    }
    /** 从会话抽取（c-2） */
    extract: {
      /** 进程级并发上限（见 `SKILL_EXTRACT_CONCURRENCY`） */
      concurrency: number
      /** 单次抽取上游调用上限（毫秒，见 `SKILL_EXTRACT_TIMEOUT_MS`） */
      timeoutMs: number
    }
  }

  /**
   * git 凭据（P1-9 · R11）。消费方 = `services/gitCredential.service.ts`（建凭据时的条数闸门）
   * 与 `sandbox/manager.ts`（派活时按用户解密注入容器 tmpfs/env）。
   */
  gitCredential: {
    /** 单用户凭据条数上限（见 `GIT_CREDENTIAL_MAX_PER_USER`） */
    maxPerUser: number
  }

  /** 非致命告警：配置「能用但可能不对」，启动时打 warn（不阻塞开工） */
  warnings: string[]
}

// ───────────────────────────── 校验失败报告 ─────────────────────────────

/** 单条配置问题（键名 + 中文说明），供 CLI 报告与验收脚本断言 */
export interface ConfigIssue {
  key: string
  message: string
}

/** 校验失败：一次性带上**全部**问题（不是遇到第一个就退出） */
export class ConfigError extends Error {
  readonly issues: ConfigIssue[]

  constructor(issues: ConfigIssue[]) {
    super(`配置校验失败（${issues.length} 项）：${issues.map((issue) => issue.key).join(', ')}`)
    this.name = 'ConfigError'
    this.issues = issues
  }
}

/** 变量 → 「去哪儿找答案」提示（只给必填项，避免报告变成噪声） */
const ENV_VAR_HINTS: Readonly<Record<string, string>> = {
  DATABASE_URL:
    'PostgreSQL 连接串，示例 postgresql://doubulea:<pwd>@127.0.0.1:<POSTGRES_PORT>/doubulea?schema=public&options=-c%20TimeZone%3DUTC（⚠️ options 不可删，见 docs/02 §三 已知问题；宿主端口见 infra/.env）',
  REDIS_URL: 'Redis 连接串，示例 redis://127.0.0.1:<REDIS_PORT>',
  S3_ENDPOINT: '对象存储端点，示例 http://127.0.0.1:<MINIO_API_PORT>',
  S3_KEY: 'MinIO/S3 访问密钥（= .env 的 MINIO_ROOT_USER）',
  S3_SECRET: 'MinIO/S3 私钥（= .env 的 MINIO_ROOT_PASSWORD）',
  S3_BUCKET: '桶名，示例 doubulea（不存在时由后端首次使用时创建）',
  CREDENTIAL_MASTER_KEY:
    '32 字节 base64。生成：openssl rand -base64 32 或 node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"',
}

function collectIssues(error: z.ZodError): ConfigIssue[] {
  const issues = new Map<string, ConfigIssue>()
  for (const issue of error.issues) {
    const key = issue.path.length > 0 ? issue.path.join('.') : '(整体配置)'
    // 同一变量可能同时触发「类型错 + 最小值」两条，保留首条即可（消息已足够具体）
    if (!issues.has(key)) issues.set(key, { key, message: issue.message })
  }
  return [...issues.values()]
}

/** 生成失败报告（写入 stderr；此时 logger 尚未建立，故用 console —— 本文件唯一例外） */
export function formatConfigFailure(error: unknown, envFile: EnvFileInfo): string {
  const lines: string[] = []
  const issues = error instanceof ConfigError ? error.issues : []

  if (issues.length === 0) {
    lines.push('✖ 配置加载异常（非校验失败，请把这行连同堆栈一起上报）', '', `  ${String(error)}`, '')
    return lines.join('\n')
  }

  lines.push(`✖ 后端启动中止：配置校验未通过（共 ${issues.length} 项）`, '')
  lines.push(`  环境变量文件：${envFile.path ?? '（未加载任何文件）'}`)
  lines.push(`  加载说明    ：${envFile.note}`)
  lines.push('  模板与说明  ：infra/.env.example')
  lines.push('')
  lines.push('  缺失 / 非法项：')
  for (const issue of issues) {
    lines.push(`    · ${issue.key}`)
    lines.push(`        ${issue.message}`)
    const hint = ENV_VAR_HINTS[issue.key]
    if (hint !== undefined) lines.push(`        提示：${hint}`)
  }
  lines.push('')
  lines.push('  修好上述变量后重新启动即可。此行由 backend/src/config.ts 输出（启动前校验）。')
  return lines.join('\n')
}

// ───────────────────────────── 纯函数：校验 + 构造 ─────────────────────────────

/** 校验环境变量并产出 {@link AppConfig}；失败抛 {@link ConfigError}（不 exit，便于测试与工具复用） */
export function buildConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env)
  if (!parsed.success) throw new ConfigError(collectIssues(parsed.error))

  const vars: EnvVars = parsed.data
  const isDevelopment = vars.NODE_ENV === 'development'
  const warnings: string[] = []
  const corsOrigins = vars.CORS_ORIGINS ?? []

  if (corsOrigins.length === 0 && vars.NODE_ENV === 'production') {
    warnings.push(
      'CORS_ORIGINS 未设置：生产环境会反射任意请求 Origin（等于放开所有站点带 Cookie 调本服务），' +
        '请显式列出前端来源，如 CORS_ORIGINS=https://ops.internal',
    )
  }

  const apiReady =
    vars.EMBEDDING_MODE === 'api' &&
    vars.EMBEDDING_API_URL !== undefined &&
    vars.EMBEDDING_API_KEY !== undefined &&
    vars.EMBEDDING_API_MODEL !== undefined

  // ⚠️ 自「知识库 embedding 改用模型池选定模型」（2026-09-30）起，`EMBEDDING_MODE` /
  //    `EMBEDDING_API_*` / `LOCAL_EMBEDDING_*` / `EMBEDDING_DIM` **不再被入库与检索使用**
  //    （改由建库时选定的模型 + 探测出的维度决定）。这里刻意**不再就它们告警** ——
  //    留着"未配置会硬报错"的旧警告只会把运维引向一个已经作废的配置面。
  //    这些环境变量与 `config.embedding` 暂时保留仅为兼容（`apiReady` 仍被下方装配引用）。
  if (vars.NODE_ENV === 'production' && vars.CREDENTIAL_MASTER_KEY.length < 44) {
    warnings.push('生产环境主密钥长度异常（应恒为 44 字符的 base64）')
  }

  // 会话 Cookie 的 Secure 位：默认跟随 NODE_ENV，但**允许显式关掉** ——
  // 内网生产形态常是「HTTP 直连 + 网关」，此时 Secure 会让浏览器直接丢掉 Cookie（表现为「登录成功却立刻未登录」），
  // 比明文传输更难排查。故给出口子，但生产关掉时必须告警（`02` §十：会话是 HttpOnly Cookie）。
  const cookieSecure = vars.SESSION_COOKIE_SECURE ?? vars.NODE_ENV === 'production'
  if (vars.NODE_ENV === 'production' && !cookieSecure) {
    warnings.push(
      'SESSION_COOKIE_SECURE=false：生产环境会话 Cookie 会在明文 HTTP 上传输（可被同网段嗅探）。' +
        '请改用 HTTPS，或明确接受内网 HTTP 的风险。',
    )
  }

  return {
    nodeEnv: vars.NODE_ENV,
    isDevelopment,
    isProduction: vars.NODE_ENV === 'production',
    isTest: vars.NODE_ENV === 'test',
    port: vars.BACKEND_PORT,
    logLevel: vars.LOG_LEVEL,
    logPretty: vars.LOG_PRETTY ?? isDevelopment,
    corsOrigins,

    db: { url: vars.DATABASE_URL },
    redis: { url: vars.REDIS_URL },
    s3: {
      endpoint: vars.S3_ENDPOINT,
      key: vars.S3_KEY,
      secret: vars.S3_SECRET,
      bucket: vars.S3_BUCKET,
    },
    credentialMasterKey: Buffer.from(vars.CREDENTIAL_MASTER_KEY, 'base64'),

    session: {
      ttlSeconds: vars.SESSION_TTL_HOURS * 3600,
      statusCacheTtlSec: vars.USER_STATUS_CACHE_TTL_SEC,
      cookieSecure,
    },

    embedding: {
      mode: vars.EMBEDDING_MODE,
      apiUrl: vars.EMBEDDING_API_URL,
      apiKey: vars.EMBEDDING_API_KEY,
      apiModel: vars.EMBEDDING_API_MODEL,
      localModelPath: vars.LOCAL_EMBEDDING_MODEL_PATH,
      localRuntimeModule: vars.LOCAL_EMBEDDING_RUNTIME_MODULE,
      batchSize: vars.EMBEDDING_BATCH_SIZE,
      dim: vars.EMBEDDING_DIM,
      apiReady,
    },

    concurrency: {
      chatbot: vars.CHATBOT_CONCURRENCY,
      sandbox: vars.SANDBOX_CONCURRENCY,
      pipeline: vars.PIPELINE_CONCURRENCY,
    },
    sandbox: {
      // ⚠️ 初值恒为 `true`：角色判据在 `sandbox/roleOverride.ts`，由进程入口改写（见该模块文件头）
      enabled: true,
      releaseFile: vars.SANDBOX_RELEASE_FILE,
      idleTtlMin: vars.SANDBOX_IDLE_TTL_MIN,
      image: vars.SANDBOX_IMAGE,
      imageBase: vars.SANDBOX_IMAGE_BASE,
      runtimeRepo: vars.SANDBOX_RUNTIME_REPO,
      callbackPort: vars.SANDBOX_CALLBACK_PORT,
      tokenLen: vars.SANDBOX_TOKEN_LEN,
      proxyTimeoutSec: vars.SANDBOX_PROXY_TIMEOUT_SEC,
      egressProxyUrl: vars.SANDBOX_EGRESS_PROXY_URL,
      egressAllowHosts: vars.SANDBOX_EGRESS_ALLOW_HOSTS,
      backendUrl: vars.SANDBOX_BACKEND_URL,
      listenHost: vars.SANDBOX_LISTEN_HOST,
      queueKey: vars.SANDBOX_QUEUE_KEY,
      queueTtlSec: vars.SANDBOX_QUEUE_TTL_SEC,
      reapIntervalSec: vars.SANDBOX_REAP_INTERVAL_SEC,
      createGraceSec: vars.SANDBOX_CREATE_GRACE_SEC,
      instanceAdvertiseAddr: vars.SANDBOX_INSTANCE_ADVERTISE_ADDR,
      // 身份与注册键（设计稿 §四）：P1-25e-3 起 `controlPlaneId` 是网关唯一上游身份。
      // `SANDBOX_INSTANCE_ID` 仅作向后兼容别名（见该变量的注释）。
      controlPlaneId:
        vars.CONTROL_PLANE_ID ??
        vars.SANDBOX_INSTANCE_ID ??
        defaultIdentityId({ hostname: hostname(), suffix: 'pid', pid: process.pid }),
      sandboxHostId: vars.SANDBOX_HOST_ID,
      builderId: vars.SANDBOX_BUILDER_ID,
      builderUrl: vars.SANDBOX_BUILDER_URL,
      builderTargets: parseSandboxBuilderTargets(vars.SANDBOX_BUILDER_TARGETS, vars.SANDBOX_BUILDER_ID, vars.SANDBOX_BUILDER_URL),
      builderSigningKey: vars.SANDBOX_BUILDER_SIGNING_KEY,
      builderCallTimeoutMs: vars.SANDBOX_BUILDER_CALL_TIMEOUT_MS,
      buildLockTtlSec: vars.SANDBOX_BUILD_LOCK_TTL_SEC,
      buildJobCacheTtlSec: vars.SANDBOX_BUILD_JOB_CACHE_TTL_SEC,
      hostSigningKey: vars.SANDBOX_HOST_SIGNING_KEY,
      ownerKeyPrefix: vars.SANDBOX_OWNER_KEY_PREFIX,
      ownerTtlSec: vars.SANDBOX_OWNER_TTL_SEC,
      instanceHeartbeatSec: vars.SANDBOX_INSTANCE_HEARTBEAT_SEC,
      egressPushSec: vars.SANDBOX_EGRESS_PUSH_SEC,
      artifactGcSec: vars.SANDBOX_ARTIFACT_GC_SEC,
      runtimeRetentionDays: vars.SANDBOX_RUNTIME_RETENTION_DAYS,
      limits: {
        memMb: vars.SANDBOX_MEM_LIMIT_MB,
        cpu: vars.SANDBOX_CPU_LIMIT,
        pids: vars.SANDBOX_PIDS_LIMIT,
        tmpfsMb: vars.SANDBOX_TMPFS_MB,
      },
    },
    llm: {
      requestTimeoutMs: vars.LLM_REQUEST_TIMEOUT_MS,
      streamIdleTimeoutMs: vars.LLM_STREAM_IDLE_TIMEOUT_MS,
    },
    mcp: {
      requestTimeoutMs: vars.MCP_REQUEST_TIMEOUT_MS,
      confirmTimeoutSec: vars.MCP_CONFIRM_TIMEOUT_SEC,
      toolLimit: vars.MCP_TOOL_LIMIT,
      inlineToolLimit: vars.MCP_INLINE_TOOL_LIMIT,
    },
    openApi: {
      maxConcurrency: vars.OPEN_API_MAX_CONCURRENCY,
      rateLimitPerMin: vars.OPEN_API_RATE_LIMIT_PER_MIN,
      dailyTokenLimit: vars.OPEN_API_DAILY_TOKEN_LIMIT,
      keyCacheTtlSec: vars.OPEN_API_KEY_CACHE_TTL_SEC,
    },
    limits: {
      uploadBodyLimitRaw: vars.UPLOAD_BODY_LIMIT.raw,
      uploadBodyLimitBytes: vars.UPLOAD_BODY_LIMIT.bytes,
      ssePingIntervalSec: vars.SSE_PING_INTERVAL_SEC,
      contextRounds: vars.CONTEXT_ROUNDS,
      toolLoopLimit: vars.TOOL_LOOP_LIMIT,
      artifactUrlTtlMin: vars.ARTIFACT_URL_TTL_MIN,
      artifactMaxFileMb: vars.ARTIFACT_MAX_FILE_MB,
      artifactScanMaxFiles: vars.ARTIFACT_SCAN_MAX_FILES,
      artifactRetentionDays: vars.ARTIFACT_RETENTION_DAYS,
      healthProbeTimeoutMs: vars.HEALTH_TIMEOUT_MS,
    },
    pipeline: {
      chunkSize: vars.CHUNK_SIZE_DEFAULT,
      chunkOverlap: vars.CHUNK_OVERLAP_DEFAULT,
      emptyTextThreshold: vars.EMPTY_TEXT_THRESHOLD,
      rrfK: vars.RRF_K,
      retrievalTopK: vars.RETRIEVAL_TOPK_DEFAULT,
      retrievalScore: vars.RETRIEVAL_SCORE_DEFAULT,
      candidatePoolFactor: vars.CANDIDATE_POOL_FACTOR,
      queueKey: vars.PIPELINE_QUEUE_KEY,
      imageMaxBytes: vars.IMAGE_MAX_BYTES.bytes,
      imageMaxCount: vars.IMAGE_MAX_COUNT,
    },
    ocr: {
      // `chi_sim+eng` / `chi_sim,eng` 两种写法都拆开（tesseract 历史上两种都用过）
      langs: vars.OCR_LANGS.split(/[+,]/u)
        .map((lang) => lang.trim())
        .filter((lang) => lang !== ''),
      langPath: vars.OCR_LANG_PATH ?? null,
      cachePath: vars.OCR_CACHE_PATH ?? null,
      psm: vars.OCR_PSM,
      targetDpi: vars.OCR_TARGET_DPI,
      preprocess: vars.OCR_PREPROCESS,
      minShortSidePx: vars.IMAGE_OCR_MIN_PX,
    },
    imageCaption: {
      minShortSidePx: vars.IMAGE_CAPTION_MIN_PX,
    },
    scheduledTask: {
      tickSec: vars.SCHEDULED_TASK_TICK_SEC,
      runTimeoutMin: vars.SCHEDULED_TASK_RUN_TIMEOUT_MIN,
      maxDuePerTick: vars.SCHEDULED_TASK_MAX_DUE_PER_TICK,
      notifyTimeoutMs: vars.NOTIFY_TIMEOUT_MS,
    },
    memory: {
      maxPerUser: vars.MEMORY_MAX_PER_USER,
      injectMax: vars.MEMORY_INJECT_MAX,
      noticeTtlSec: vars.MEMORY_NOTICE_TTL_SEC,
    },
    workspace: {
      root: vars.WORKSPACE_ROOT,
      maxFileMb: vars.WORKSPACE_MAX_FILE_MB,
      maxFiles: vars.WORKSPACE_MAX_FILES,
      maxRows: vars.WORKSPACE_MAX_ROWS,
      maxTotalMb: vars.WORKSPACE_MAX_TOTAL_MB,
      writePerMin: vars.WORKSPACE_WRITE_PER_MIN,
      claimTtlSec: vars.WORKSPACE_CLAIM_TTL_SEC,
      // ★ 2026-10-28：不再复用 `ARTIFACT_RETENTION_DAYS`（见 WORKSPACE_RETENTION_DAYS 注释）
      retentionDays: vars.WORKSPACE_RETENTION_DAYS,
      retentionProtectUserEditDays: vars.WORKSPACE_RETENTION_PROTECT_USER_EDIT_DAYS,
      textInlineMaxMb: vars.WORKSPACE_TEXT_INLINE_MAX_MB,
      zipMaxFiles: vars.WORKSPACE_ZIP_MAX_FILES,
    },
    project: {
      workspaceRetentionDays: vars.PROJECT_WORKSPACE_RETENTION_DAYS,
    },

    skill: {
      maxFiles: vars.SKILL_MAX_FILES,
      maxFileBytes: vars.SKILL_MAX_FILE_BYTES,
      maxTotalBytes: vars.SKILL_MAX_TOTAL_BYTES,
      maxPathDepth: vars.SKILL_MAX_PATH_DEPTH,
      maxCompressionRatio: vars.SKILL_MAX_COMPRESSION_RATIO,
      /**
       * 宿主 Skill 副本根。**显式配置优先**；缺省 = `{WORKSPACE_ROOT}/../skills`（同一父目录下的兄弟）。
       *
       * 选"兄弟目录"而不是"`{WORKSPACE_ROOT}/.skills`"：后者会被工作区树 / 索引 / 冷备当成会话内容，
       * 而这里装的是**平台生成、可再生的副本**（不该进工作区，也不该随工作区保留期活动刷新）。
       * `dirname` 用 `node:path` 而不是字符串切分：`WORKSPACE_ROOT` 末尾带 `/` 时切出来会是空串。
       */
      runtimeRoot:
        vars.SKILL_RUNTIME_ROOT === ''
          ? join(dirname(vars.WORKSPACE_ROOT), 'skills')
          : vars.SKILL_RUNTIME_ROOT,
      draft: {
        ttlSec: vars.SKILL_DRAFT_TTL_SEC,
        maxFiles: vars.SKILL_DRAFT_MAX_FILES,
        maxFileBytes: vars.SKILL_DRAFT_MAX_FILE_BYTES,
        maxMarkdownChars: vars.SKILL_DRAFT_MAX_MARKDOWN_CHARS,
      },
      extract: {
        concurrency: vars.SKILL_EXTRACT_CONCURRENCY,
        timeoutMs: vars.SKILL_EXTRACT_TIMEOUT_MS,
      },
    },

    gitCredential: {
      maxPerUser: vars.GIT_CREDENTIAL_MAX_PER_USER,
    },

    warnings,
  }
}

/**
 * 脱敏后的配置摘要（**唯一允许用于打印的形态**）。
 * 密钥类只报「是否已设置 + 长度」，其余原样 —— `02` §十 不变式：密钥零下发，日志同理。
 */
export function describeConfig(value: AppConfig): Record<string, unknown> {
  return {
    nodeEnv: value.nodeEnv,
    port: value.port,
    logLevel: value.logLevel,
    logPretty: value.logPretty,
    corsOrigins: value.corsOrigins.length > 0 ? value.corsOrigins : '（未设置：开发期反射请求 Origin）',
    db: { url: maskUrl(value.db.url) },
    redis: { url: maskUrl(value.redis.url) },
    s3: {
      endpoint: value.s3.endpoint,
      bucket: value.s3.bucket,
      key: `${value.s3.key.length} 字符`,
      secret: `${value.s3.secret.length} 字符`,
    },
    credentialMasterKey: `已设置（${value.credentialMasterKey.length} 字节）`,
    session: {
      ttlHours: value.session.ttlSeconds / 3600,
      statusCacheTtlSec: value.session.statusCacheTtlSec,
      cookieSecure: value.session.cookieSecure,
    },
    embedding: {
      mode: value.embedding.mode,
      apiUrl: value.embedding.apiUrl ?? null,
      apiKey: value.embedding.apiKey === undefined ? null : '已设置',
      apiModel: value.embedding.apiModel ?? null,
      apiReady: value.embedding.apiReady,
      localModelPath: value.embedding.localModelPath,
      localRuntimeModule: value.embedding.localRuntimeModule ?? null,
      batchSize: value.embedding.batchSize,
      dim: value.embedding.dim,
    },
    concurrency: value.concurrency,
    sandbox: {
      releaseFile: value.sandbox.releaseFile ?? null,
      idleTtlMin: value.sandbox.idleTtlMin,
      image: value.sandbox.image ?? null,
      imageBase: value.sandbox.imageBase ?? null,
      // 运行时镜像仓库名前缀（P1-17a）：不含凭据、原样打印
      runtimeRepo: value.sandbox.runtimeRepo,
      // egress 代理是**地址**，不脱敏（不含凭据）；未配置就如实报 null（P0-3-3 定案前它本来可以空着）
      egressProxyUrl: value.sandbox.egressProxyUrl ?? null,
      // 出网白名单是**策略**不是凭据，原样打印（运维要靠它看"这台到底放行了什么"）
      egressAllowHosts: value.sandbox.egressAllowHosts,
      backendUrl: value.sandbox.backendUrl ?? null,
      listenHost: value.sandbox.listenHost ?? null,
      callbackPort: value.sandbox.callbackPort,
      tokenLen: value.sandbox.tokenLen,
      proxyTimeoutSec: value.sandbox.proxyTimeoutSec,
      // P0-3-2 起有消费方的四个（队列键不脱敏：它是 Redis 键名，不含凭据）
      queueKey: value.sandbox.queueKey,
      queueTtlSec: value.sandbox.queueTtlSec,
      reapIntervalSec: value.sandbox.reapIntervalSec,
      createGraceSec: value.sandbox.createGraceSec,
      // 多机（P1-14）：控制面 id / 回连地址不脱敏（不含凭据，运维要靠日志看"这台是哪台"）
      instanceAdvertiseAddr: value.sandbox.instanceAdvertiseAddr ?? null,
      // 新身份（P1-25a-4）：id 不脱敏；**签名密钥只报"是否已设置"**（与 key/secret 同纪律）
      controlPlaneId: value.sandbox.controlPlaneId,
      sandboxHostId: value.sandbox.sandboxHostId,
      builderId: value.sandbox.builderId ?? null,
      builderUrl: value.sandbox.builderUrl ?? null,
      builderTargets: value.sandbox.builderTargets.map((target) => `${target.builderId}@${target.builderUrl}`),
      builderSigningKey: value.sandbox.builderSigningKey === undefined ? null : '已设置',
      builderCallTimeoutMs: value.sandbox.builderCallTimeoutMs,
      buildLockTtlSec: value.sandbox.buildLockTtlSec,
      buildJobCacheTtlSec: value.sandbox.buildJobCacheTtlSec,
      hostSigningKey: value.sandbox.hostSigningKey === undefined ? null : '已设置',
      ownerKeyPrefix: value.sandbox.ownerKeyPrefix,
      ownerTtlSec: value.sandbox.ownerTtlSec,
      instanceHeartbeatSec: value.sandbox.instanceHeartbeatSec,
      egressPushSec: value.sandbox.egressPushSec,
      artifactGcSec: value.sandbox.artifactGcSec,
      runtimeRetentionDays: value.sandbox.runtimeRetentionDays,
      limits: value.sandbox.limits,
    },
    llm: value.llm,
    mcp: value.mcp,
    openApi: value.openApi,
    scheduledTask: value.scheduledTask,
    memory: value.memory,
    workspace: value.workspace,
    project: value.project,
    gitCredential: value.gitCredential,
    limits: {
      uploadBodyLimit: `${value.limits.uploadBodyLimitRaw}（${value.limits.uploadBodyLimitBytes} 字节）`,
      ssePingIntervalSec: value.limits.ssePingIntervalSec,
      contextRounds: value.limits.contextRounds,
      toolLoopLimit: value.limits.toolLoopLimit,
      artifactUrlTtlMin: value.limits.artifactUrlTtlMin,
      artifactMaxFileMb: value.limits.artifactMaxFileMb,
      artifactScanMaxFiles: value.limits.artifactScanMaxFiles,
      artifactRetentionDays: value.limits.artifactRetentionDays,
      healthProbeTimeoutMs: value.limits.healthProbeTimeoutMs,
    },
    pipeline: value.pipeline,
    ocr: value.ocr,
    imageCaption: value.imageCaption,
    warnings: value.warnings,
  }
}

/** 连接串里的密码换成 `***`（日志可读，又不泄露口令） */
function maskUrl(raw: string): string {
  try {
    const url = new URL(raw)
    if (url.password !== '') url.password = '***'
    return url.toString()
  } catch {
    return '(无法解析)'
  }
}

// ───────────────────────────── 启动即校验（模块级单例）─────────────────────────────

/** 实际加载的环境变量文件（启动日志与 `--check-config` 都会带上） */
export const envFile: EnvFileInfo = loadEnvFile()

function bootstrap(): AppConfig {
  try {
    return buildConfig(process.env)
  } catch (error) {
    // ⚠️ 此处必须在 logger 之前拿到话事权：logger 自身依赖 config.logLevel，
    //    所以失败报告只能用 stderr（console.error）。这是本文件唯一的 console 用法。
    // eslint-disable-next-line no-console
    console.error(formatConfigFailure(error, envFile))
    process.exit(1)
  }
}

/** 强类型配置单例 —— 被 import 即完成校验，失败则进程已退出（`06` P0-1-3 验收门槛） */
export const config: AppConfig = bootstrap()

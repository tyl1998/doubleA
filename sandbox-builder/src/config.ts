/**
 * `sandbox-builder` 自己的 env schema（P1-25c-1；设计稿 §7.1–§7.4 / §六「builder 自己的 env schema」）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么 builder 单独一份 config，而不是复用 backend / sandbox-host
 * ─────────────────────────────────────────────────────────────────────
 * builder **不连 PG、不连 Redis、不接容器流量**，只做三件事：领一条已签名的构建请求、在本机
 * buildx 上 build + push manifest list、把 top digest 回传。`backend/src/config.ts` 一加载就会拼
 * `DATABASE_URL` / Prisma；`sandbox-host` 的 config 则全是容器物化与回调。共用任何一份都会让
 * 构建面悄悄长出用不到的高权限能力 ⇒ 本文件只收 builder 真正需要的 env。
 *
 * ★ 解析与校验**分离**（{@link parseBuilderConfig} / {@link loadBuilderConfig}）：
 *   前者接收一个 env 对象（回归脚本直接喂夹具；唯一副作用是**给了密钥文件时才读它**），
 *   后者只负责传 `process.env`。这样 `build-api:regression` 不需要真环境变量也能跑真实判定。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * ★ `builderProfileDigest` 是这一份文件的核心（设计稿 §7.3 第三条规则）
 * ═══════════════════════════════════════════════════════════════════════
 * 同一 `variant + baseDigest` 在两台**源配置不同**的 builder 上会产出不同 digest。若共用 job，
 * 控制面就会把错误 digest 写进 catalog。⇒ 本文件把"会影响产物的源配置"收敛成
 * {@link BuilderProfile}，并只用一个函数 {@link builderProfileDigest} 计算摘要；控制面在
 * `capabilities.profileDigest` 里拿到它、算进幂等键。**改这里 = 换 profile = 不许复用旧 job。**
 */

import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs'
import { hostname as osHostname } from 'node:os'
import { join, relative, sep } from 'node:path'

import { releasePlatformSchema } from '@doubulea/shared'

import { z } from 'zod'

// ───────────────────────────── 平台 ─────────────────────────────

/**
 * builder 的缺省平台（`linux/arm64` 这类）＝ **本机架构 + 固定 linux**。
 *
 * ⚠️ 不用 `process.platform`：runtime / toolbox / base 都是 Linux 镜像，builder 在 macOS 上
 *    （Docker Desktop / OrbStack 的 linux VM）构建的仍是 `linux/*`；上报 `darwin/arm64` 会让
 *    控制面按 release.json 的 `linux/*` 求交得到"一个平台都不覆盖"。
 */
export function nativeBuildPlatform(arch: string = process.arch): string {
  const architecture = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : arch
  return `linux/${architecture}`
}

/** 平台的 zod 形态（与 `release.json.platforms` 同一份） */
function parsePlatformList(raw: string): string[] {
  return raw
    .split(',')
    .map((platform) => platform.trim())
    .filter((platform) => platform !== '')
}

// ───────────────────────────── profile ─────────────────────────────

/**
 * 会影响产物的源配置（**只收这些**；新增一项必须同批进 {@link BUILDER_PROFILE_KEYS}）。
 *
 * 刻意**不收** `MAX_CONCURRENCY` / 端口 / 日志级别：那些不改变镜像字节，进 profile 会让
 * "只是调了并发"变成一次全量重建（catalog 里多一份同内容、不同 digest 的桶）。
 */
export const BUILDER_PROFILE_KEYS = [
  'aptMirror',
  'aptMinBps',
  'baseRepo',
  'nodeDistMirror',
  'nodeImage',
  'npmRegistry',
  'pypiIndexUrl',
  'runtimeRepo',
  'rustDistMirror',
  'uvIndexUrl',
] as const

export type BuilderProfile = { readonly [K in (typeof BUILDER_PROFILE_KEYS)[number]]: string }

/** profile 的摘要（`sha256:<64 hex>`；控制面把它算进幂等键，builder 用它拒收选错台的请求） */
export function builderProfileDigest(profile: BuilderProfile): string {
  const canonical = JSON.stringify(BUILDER_PROFILE_KEYS.map((key) => [key, profile[key]]))
  return `sha256:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`
}

// ───────────────────────────── env ─────────────────────────────

/**
 * builder 的 env（**全部来自环境变量**；`infra/.env.example` 里有一份模板）。
 *
 * ⚠️ 签名密钥**没有默认值**：没有密钥的 builder 无法验证"这是控制面发来的"，也就不该接任何构建。
 *   （与 host 的取舍一致：空密钥 ⇒ 所有签名端点 403，只允许探活 / 等密钥下发。）
 */
export const builderEnvSchema = z.object({
  /** builder 的注册 id（控制面按它选台；缺省 = `hostname():p<pid>`） */
  SANDBOX_BUILDER_ID: z.string().trim().min(1).max(120).optional(),
  /** 签名 API 监听端口（控制面 `builderClient` 拼 `builderApiUrl` 用） */
  SANDBOX_BUILDER_PORT: z.coerce.number().int().positive().max(65_535).default(7400),
  /** 监听地址（默认只听回环；多机部署改成 `0.0.0.0` 由运维显式决定） */
  SANDBOX_BUILDER_BIND: z.string().trim().min(1).max(255).default('127.0.0.1'),
  /** 控制面可达的主机名 / IP（缺省 = 本机 hostname） */
  SANDBOX_BUILDER_ADVERTISE_HOST: z.string().trim().min(1).max(255).optional(),
  /** HMAC 共享密钥（与 host 同一个签名信封，只是 `x-host-id` 放的是 builder id） */
  SANDBOX_BUILDER_SIGNING_KEY: z.string().trim().min(1).max(4096).optional(),
  /** 密钥文件（两者都给 ⇒ 文件优先，便于挂 Secret） */
  SANDBOX_BUILDER_SIGNING_KEY_FILE: z.string().trim().min(1).max(1024).optional(),
  /** 本机**真正能构建 / push** 的平台（逗号分隔；缺省 = 本机平台。如实上报，单平台 ⇒ catalog 只登记 partial） */
  SANDBOX_BUILDER_PLATFORMS: z.string().trim().max(1024).optional(),
  /** 并发上限：`1` = 串行（避免 apt/pip/npm 缓存互踩，设计稿 §7.3） */
  SANDBOX_BUILDER_MAX_CONCURRENCY: z.coerce.number().int().positive().max(32).default(1),
  /** 构建墙钟上限（毫秒；超时按 `failed` 回真实原因，不挂死队列） */
  SANDBOX_BUILDER_BUILD_TIMEOUT_MS: z.coerce.number().int().positive().max(86_400_000).default(30 * 60_000),
  /** 单条 job 的日志保留行数（完整日志由控制面持久化；这里只做日志尾与实时流） */
  SANDBOX_BUILDER_LOG_MAX_LINES: z.coerce.number().int().positive().max(200_000).default(4_000),

  /** runtime 构建上下文的根（镜像内 = `/opt/doubulea/runtime`；含 Dockerfile / install-*.sh / selfcheck.sh） */
  SANDBOX_BUILDER_RUNTIME_CONTEXT: z.string().trim().min(1).max(1024).default('/opt/doubulea/runtime'),
  /** builder 自己的状态根（metadata 临时文件等；缺省 `/var/lib/doubulea-builder`） */
  SANDBOX_BUILDER_STATE_ROOT: z.string().trim().min(1).max(1024).default('/var/lib/doubulea-builder'),
  /** base 仓库（拼 `{baseRepo}@{request.baseDigest}`；**必须按 digest 引用**） */
  SANDBOX_BUILDER_BASE_REPO: z.string().trim().min(1).max(255).default('doubulea/sandbox-base'),
  /** runtime 输出仓库（请求里的 `repo` 缺省时用它） */
  SANDBOX_BUILDER_RUNTIME_REPO: z.string().trim().min(1).max(255).default('doubulea/sandbox-runtime'),
  /** registry 前缀（`registry.example.com/team`；拼在 base / runtime repo 前面） */
  SANDBOX_BUILDER_REGISTRY: z.string().trim().max(255).default(''),
  /** docker CLI 位置 */
  SANDBOX_BUILDER_DOCKER_BIN: z.string().trim().min(1).max(1024).default('docker'),
  /**
   * docker 凭据目录（`DOCKER_CONFIG`）。部署方把 registry 的只读 / 写入凭据挂在这里；
   * builder **不把凭据写进镜像**（设计稿 §10.1 / §12）。
   */
  SANDBOX_BUILDER_DOCKER_CONFIG: z.string().trim().min(1).max(1024).optional(),
  SANDBOX_BUILDER_LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  SANDBOX_BUILDER_MODE: z.enum(['serve', 'check']).default('serve'),

  // ── 影响产物的源配置（进 profileDigest） ──────────────────────────────
  SANDBOX_NPM_REGISTRY: z.string().trim().min(1).max(512).default('https://registry.npmjs.org'),
  SANDBOX_APT_MIRROR: z.string().trim().max(512).default(''),
  SANDBOX_APT_MIN_BPS: z.string().trim().min(1).max(32).default('32'),
  SANDBOX_NODE_DIST_MIRROR: z.string().trim().max(512).default(''),
  SANDBOX_RUST_DIST_MIRROR: z.string().trim().max(512).default(''),
  SANDBOX_UV_INDEX_URL: z.string().trim().max(512).default(''),
  SANDBOX_PYPI_INDEX_URL: z.string().trim().max(512).default(''),
  SANDBOX_NODE_IMAGE: z.string().trim().min(1).max(255).default('node:22-bookworm-slim'),
})
export type BuilderEnv = z.infer<typeof builderEnvSchema>

export interface BuilderConfig {
  builderId: string
  port: number
  bind: string
  advertiseHost: string
  builderApiUrl: string
  signingKeyPem: string | undefined
  signingKeySource: 'env' | 'file' | undefined
  platforms: string[]
  maxConcurrency: number
  buildTimeoutMs: number
  logMaxLines: number
  runtimeContext: string
  stateRoot: string
  dockerBin: string
  dockerConfigDir: string | undefined
  logLevel: BuilderEnv['SANDBOX_BUILDER_LOG_LEVEL']
  mode: BuilderEnv['SANDBOX_BUILDER_MODE']
  profile: BuilderProfile
  sourcesNote: Record<string, string>
}

export interface BuilderConfigIssue {
  field: string
  message: string
}

export type BuilderConfigResult =
  | { ok: true; config: BuilderConfig; warnings: BuilderConfigIssue[] }
  | { ok: false; issues: BuilderConfigIssue[] }

/** `hostname():p<pid>`（与 `CONTROL_PLANE_ID` / `SANDBOX_HOST_ID` 同规则：同宿主多副本不共享身份） */
export function defaultBuilderId(input: { hostname?: string; pid?: number } = {}): string {
  return `${input.hostname ?? osHostname()}:p${String(input.pid ?? process.pid)}`
}

/** repo 前缀拼接（`registry` 为空 ⇒ 原样；否则去尾斜杠再拼） */
export function builderRepoRef(registry: string, repo: string): string {
  const prefix = registry.trim().replace(/\/+$/u, '')
  return prefix === '' ? repo : `${prefix}/${repo.replace(/^\/+/u, '')}`
}

/** `registry.example.com/team/x` / `localhost:5000/x` 这种第一段像 registry 的写法（首段无 ⇒ Docker Hub） */
export function hasRegistrySegment(repo: string): boolean {
  const first = repo.split('/')[0] ?? ''
  return first.includes('.') || first.includes(':') || first === 'localhost'
}

/** 解析（纯函数；不读文件 / 不碰 process.env） */
export function parseBuilderConfig(env: Record<string, string | undefined>): BuilderConfigResult {
  const parsed = builderEnvSchema.safeParse(env)
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => ({ field: issue.path.join('.') || '(root)', message: issue.message })),
    }
  }
  const value = parsed.data

  let signingKeyPem: string | undefined
  let signingKeySource: 'env' | 'file' | undefined
  if (value.SANDBOX_BUILDER_SIGNING_KEY_FILE !== undefined) {
    try {
      signingKeyPem = readFileSync(value.SANDBOX_BUILDER_SIGNING_KEY_FILE, 'utf8').trim()
      signingKeySource = 'file'
    } catch (error) {
      return {
        ok: false,
        issues: [{ field: 'SANDBOX_BUILDER_SIGNING_KEY_FILE', message: error instanceof Error ? error.message : String(error) }],
      }
    }
  } else if (value.SANDBOX_BUILDER_SIGNING_KEY !== undefined) {
    signingKeyPem = value.SANDBOX_BUILDER_SIGNING_KEY
    signingKeySource = 'env'
  }

  const platforms = value.SANDBOX_BUILDER_PLATFORMS === undefined || value.SANDBOX_BUILDER_PLATFORMS.trim() === ''
    ? [nativeBuildPlatform()]
    : parsePlatformList(value.SANDBOX_BUILDER_PLATFORMS)
  for (const platform of platforms) {
    const checked = releasePlatformSchema.safeParse(platform)
    if (!checked.success) {
      return { ok: false, issues: [{ field: 'SANDBOX_BUILDER_PLATFORMS', message: `invalid platform: ${platform}` }] }
    }
  }

  const advertiseHost = value.SANDBOX_BUILDER_ADVERTISE_HOST ?? osHostname()
  const profile: BuilderProfile = {
    aptMirror: value.SANDBOX_APT_MIRROR,
    aptMinBps: value.SANDBOX_APT_MIN_BPS,
    baseRepo: builderRepoRef(value.SANDBOX_BUILDER_REGISTRY, value.SANDBOX_BUILDER_BASE_REPO),
    nodeDistMirror: value.SANDBOX_NODE_DIST_MIRROR,
    nodeImage: value.SANDBOX_NODE_IMAGE,
    npmRegistry: value.SANDBOX_NPM_REGISTRY,
    pypiIndexUrl: value.SANDBOX_PYPI_INDEX_URL,
    runtimeRepo: builderRepoRef(value.SANDBOX_BUILDER_REGISTRY, value.SANDBOX_BUILDER_RUNTIME_REPO),
    rustDistMirror: value.SANDBOX_RUST_DIST_MIRROR,
    uvIndexUrl: value.SANDBOX_UV_INDEX_URL,
  }

  const warnings: BuilderConfigIssue[] = []
  if (value.SANDBOX_BUILDER_DOCKER_CONFIG === undefined) {
    warnings.push({ field: 'SANDBOX_BUILDER_DOCKER_CONFIG', message: '未显式指定 docker 凭据目录（依赖 DOCKER_CONFIG / 默认 ~/.docker）' })
  }
  if (!hasRegistrySegment(profile.baseRepo)) {
    warnings.push({
      field: 'SANDBOX_BUILDER_REGISTRY',
      message: `未配置 registry：base 基线 ${profile.baseRepo} 会按 Docker Hub 解析（按 digest 引用时会去 docker.io 拉取；单机请设 SANDBOX_BUILDER_REGISTRY=localhost:5000）`,
    })
  }
  if (platforms.length === 1) {
    warnings.push({ field: 'SANDBOX_BUILDER_PLATFORMS', message: '只上报一个平台：多平台请求只会登记 partial（§5.2 / §12）' })
  }

  return {
    ok: true,
    config: {
      builderId: value.SANDBOX_BUILDER_ID ?? defaultBuilderId(),
      port: value.SANDBOX_BUILDER_PORT,
      bind: value.SANDBOX_BUILDER_BIND,
      advertiseHost,
      builderApiUrl: `http://${advertiseHost}:${String(value.SANDBOX_BUILDER_PORT)}`,
      signingKeyPem,
      signingKeySource,
      platforms,
      maxConcurrency: value.SANDBOX_BUILDER_MAX_CONCURRENCY,
      buildTimeoutMs: value.SANDBOX_BUILDER_BUILD_TIMEOUT_MS,
      logMaxLines: value.SANDBOX_BUILDER_LOG_MAX_LINES,
      runtimeContext: value.SANDBOX_BUILDER_RUNTIME_CONTEXT,
      stateRoot: value.SANDBOX_BUILDER_STATE_ROOT,
      dockerBin: value.SANDBOX_BUILDER_DOCKER_BIN,
      dockerConfigDir: value.SANDBOX_BUILDER_DOCKER_CONFIG,
      logLevel: value.SANDBOX_BUILDER_LOG_LEVEL,
      mode: value.SANDBOX_BUILDER_MODE,
      profile,
      sourcesNote: {
        npm: value.SANDBOX_NPM_REGISTRY,
        apt: value.SANDBOX_APT_MIRROR === '' ? 'offical-default' : value.SANDBOX_APT_MIRROR,
        nodeDist: value.SANDBOX_NODE_DIST_MIRROR === '' ? 'official-default' : value.SANDBOX_NODE_DIST_MIRROR,
        rustDist: value.SANDBOX_RUST_DIST_MIRROR === '' ? 'official-default' : value.SANDBOX_RUST_DIST_MIRROR,
        uv: value.SANDBOX_UV_INDEX_URL === '' ? 'official-default' : value.SANDBOX_UV_INDEX_URL,
        pypi: value.SANDBOX_PYPI_INDEX_URL === '' ? 'official-default' : value.SANDBOX_PYPI_INDEX_URL,
        nodeImage: value.SANDBOX_NODE_IMAGE,
      },
    },
    warnings,
  }
}

/** 读 `process.env`（副作用只有这一处） */
export function loadBuilderConfig(env: Record<string, string | undefined> = process.env): BuilderConfigResult {
  return parseBuilderConfig(env)
}

/** `--check-config` / 启动日志用（**不打印密钥 / 凭据**） */
export function describeBuilderConfig(config: BuilderConfig): Record<string, string> {
  return {
    builderId: config.builderId,
    port: String(config.port),
    bind: config.bind,
    builderApiUrl: config.builderApiUrl,
    platforms: config.platforms.join(','),
    maxConcurrency: String(config.maxConcurrency),
    buildTimeoutMs: String(config.buildTimeoutMs),
    runtimeContext: config.runtimeContext,
    stateRoot: config.stateRoot,
    dockerBin: config.dockerBin,
    dockerConfigDir: config.dockerConfigDir === undefined ? '（默认）' : '已设置',
    signingKey: config.signingKeyPem === undefined ? '未设置（所有签名端点 403）' : `已设置（${config.signingKeySource ?? 'unknown'}）`,
    profileDigest: builderProfileDigest(config.profile),
    profile: BUILDER_PROFILE_KEYS.map((key) => `${key}=${config.profile[key]}`).join(' '),
    sources: Object.entries(config.sourcesNote).map(([key, value]) => `${key}=${value}`).join(' '),
  }
}

// ═════════════════════════════ 构建上下文摘要 ═════════════════════════════

export interface BuildContextDigest {
  digest: string
  files: number
  bytes: number
}

/**
 * runtime 构建上下文的摘要（**唯一口径**；控制面算 `buildContextDigest` 时必须逐字一样）。
 *
 * 口径 = 对 context root 下**全部普通文件**按相对路径排序，逐条喂
 * `path\0mode\0size\0bytes\0`；符号链接只记录链接目标（不跟随，避免把宿主机上的大树卷进来）。
 * 目的只有一个：**改 Dockerfile / install-*.sh / selfcheck / apt-source 必须产生新 key**；
 * 不含目标平台（设计稿 §5.2：平台覆盖整体变化就是整体重建）。
 */
export function computeBuildContextDigest(root: string): BuildContextDigest {
  if (!existsSync(root)) throw new Error(`runtime 构建上下文不存在：${root}`)
  const entries: string[] = []
  let files = 0
  let bytes = 0
  walk(root, root, entries)
  const hash = createHash('sha256')
  for (const entry of entries) {
    const absolute = join(root, entry)
    const stat = lstatSync(absolute)
    if (stat.isSymbolicLink()) {
      hash.update(`symlink\0${entry}\0${readlinkTarget(absolute)}\0`)
      files += 1
      continue
    }
    const content = readFileSync(absolute)
    hash.update(`file\0${entry}\0${stat.mode.toString(8)}\0${String(content.length)}\0`)
    hash.update(content)
    hash.update('\0')
    files += 1
    bytes += content.length
  }
  return { digest: `sha256:${hash.digest('hex')}`, files, bytes }
}

function walk(root: string, current: string, out: string[]): void {
  for (const name of readdirSync(current).sort()) {
    const absolute = join(current, name)
    const stat = lstatSync(absolute)
    if (stat.isDirectory()) {
      walk(root, absolute, out)
      continue
    }
    out.push(relative(root, absolute).split(sep).join('/'))
  }
}

function readlinkTarget(path: string): string {
  try {
    return readlinkSync(path)
  } catch {
    return '?'
  }
}
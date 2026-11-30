/**
 * 控制面 → `sandbox-builder` 的签名客户端（P1-25c-2）。
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §7.2（先选 builder、再算键抢锁）/ §7.3（Build API）
 *       / §9（签名信封）与实施计划 P1-25c-2。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 三条纪律
 * ─────────────────────────────────────────────────────────────────────
 *   ① **签名串只有一份**：`shared#canonicalHostRequest` + `hostEnvelopeHeaders`，`x-host-id` 放
 *      builder id（builder 的 `server.ts` 用同一份验）；两边各写一份的下场是"请求发出去了、builder 回 401"。
 *   ② **builder 不连 PG / Redis**：控制面把任务落 `build_jobs`，这里只做 HTTP。builder 重启后
 *      控制面用 `builderJobId` 重新拉快照即可。
 *   ③ **在线 = capabilities 调得通**：没有注册表可读，`SANDBOX_BUILDER_TARGETS` 是控制面的
 *      目标表，真实在线/平台/profile 由 builder 自报（设计稿 §7.3 / §7.4）。
 *
 * ⚠️ 不 import `runtimeBuild.ts`（避免循环）：这里只暴露"调 builder"的最小面。
 */

import { createHmac, randomBytes, randomUUID } from 'node:crypto'

import {
  BUILD_API_CONTRACT_VERSION,
  BUILD_API_ROUTES,
  builderBuildRequestSchema,
  builderCancelResultSchema,
  builderCapabilitiesSchema,
  builderJobSnapshotSchema,
  canonicalHostRequest,
  hostEnvelopeHeaders,
  type BuilderBuildRequest,
  type BuilderBuildResult,
  type BuilderCancelResult,
  type BuilderCapabilities,
  type BuilderJobSnapshot,
} from '@doubulea/shared'

import { config, type SandboxBuilderTargetConfig } from '../config.js'
import { getLogger } from '../infra/logger.js'

/** 一台**在线**的 builder：配置目标 + 它自报的 capabilities */
export interface OnlineBuilder extends SandboxBuilderTargetConfig {
  capabilities: BuilderCapabilities
}

/** builder 调用失败（`reason` 来自 builder 的 `{ok:false,error.reason}`，或客户端侧分类） */
export class BuilderCallError extends Error {
  readonly status: number
  readonly reason: string
  readonly builderId: string
  override readonly cause?: unknown

  constructor(input: { builderId: string; status: number; reason: string; message: string; cause?: unknown }) {
    super(input.message)
    this.name = 'BuilderCallError'
    this.status = input.status
    this.reason = input.reason
    this.builderId = input.builderId
    this.cause = input.cause
  }
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>

/** 配置里的 builder 目标（`SANDBOX_BUILDER_TARGETS` / 单台 `ID+URL`） */
export function configuredBuilderTargets(): readonly SandboxBuilderTargetConfig[] {
  return config.sandbox.builderTargets
}

/** 是否有可配置目标（`canBuild` 的快速否定；不发起网络） */
export function hasConfiguredBuilder(): boolean {
  return config.sandbox.builderTargets.length > 0 && config.sandbox.builderSigningKey !== undefined
}

/**
 * 拉全部配置目标的 capabilities；失败的**跳过并 warn**（一台坏不拖垮其余台）。
 *
 * ⚠️ 返回值按 `builderId` 稳定排序：调度选择必须可复现（回归直接断言顺序）。
 */
export async function listOnlineBuilders(options: {
  targets?: readonly SandboxBuilderTargetConfig[]
  fetchImpl?: FetchLike
  timeoutMs?: number
} = {}): Promise<OnlineBuilder[]> {
  const targets = options.targets ?? configuredBuilderTargets()
  const secret = config.sandbox.builderSigningKey
  if (secret === undefined || targets.length === 0) return []
  const settled = await Promise.allSettled(
    targets.map(async (target) => {
      const capabilities = await getBuilderCapabilities(target, {
        secret,
        fetchImpl: options.fetchImpl,
        timeoutMs: options.timeoutMs ?? Math.min(5_000, config.sandbox.builderCallTimeoutMs),
      })
      return { ...target, capabilities }
    }),
  )
  const online: OnlineBuilder[] = []
  settled.forEach((result, index) => {
    const target = targets[index]
    if (target === undefined) return
    if (result.status === 'fulfilled') online.push(result.value)
    else {
      getLogger().warn(
        { builderId: target.builderId, builderUrl: target.builderUrl, err: result.reason },
        'builder capabilities 不可用（跳过这台）',
      )
    }
  })
  return online.sort((left, right) => left.builderId.localeCompare(right.builderId))
}

/**
 * `GET /builder/capabilities` 的**未解析**形态（观测面板用）。
 *
 * ⚠️ 观测要能看见 `buildApi` 偏斜的 builder：老 builder 回旧 `contractVersion` 时，严格解析会把
 *    整台判成"离线"。调用方用 `shared#sandboxBuilderCapabilitiesLooseSchema` 自行解析。
 */
export async function getBuilderCapabilitiesLoose(
  target: SandboxBuilderTargetConfig,
  options: { secret: string; fetchImpl?: FetchLike; timeoutMs?: number },
): Promise<unknown> {
  return callBuilderJson(target, {
    method: 'GET',
    path: BUILD_API_ROUTES.capabilities,
    body: undefined,
    secret: options.secret,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
  })
}

export async function getBuilderCapabilities(
  target: SandboxBuilderTargetConfig,
  options: { secret: string; fetchImpl?: FetchLike; timeoutMs?: number },
): Promise<BuilderCapabilities> {
  return builderCapabilitiesSchema.parse(await getBuilderCapabilitiesLoose(target, options))
}

/** 启动构建（builder 侧按幂等键去重；控制面已经先抢过 `build:lock`） */
export async function createBuilderBuild(
  target: SandboxBuilderTargetConfig,
  request: BuilderBuildRequest,
  options: { secret: string; fetchImpl?: FetchLike; timeoutMs?: number },
): Promise<BuilderBuildResult> {
  const payload = builderBuildRequestSchema.parse(request)
  const data = await callBuilderJson(target, {
    method: 'POST',
    path: BUILD_API_ROUTES.createRuntimeBuild,
    body: payload,
    secret: options.secret,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
  })
  return builderJobSnapshotSchema.parse(data)
}

export async function getBuilderJob(
  target: SandboxBuilderTargetConfig,
  builderJobId: string,
  options: { secret: string; fetchImpl?: FetchLike; timeoutMs?: number },
): Promise<BuilderJobSnapshot> {
  const data = await callBuilderJson(target, {
    method: 'GET',
    path: buildJobPath(BUILD_API_ROUTES.jobSnapshot, builderJobId),
    body: undefined,
    secret: options.secret,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
  })
  return builderJobSnapshotSchema.parse(data)
}

export async function cancelBuilderJob(
  target: SandboxBuilderTargetConfig,
  builderJobId: string,
  options: { secret: string; fetchImpl?: FetchLike; timeoutMs?: number },
): Promise<BuilderCancelResult> {
  const data = await callBuilderJson(target, {
    method: 'POST',
    path: buildJobPath(BUILD_API_ROUTES.jobCancel, builderJobId),
    body: undefined,
    secret: options.secret,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
  })
  return builderCancelResultSchema.parse(data)
}

/**
 * 拉一次完整日志（NDJSON，`follow` **不带** ⇒ builder 回放当前全部行并结束）。
 *
 * 控制面在任务终态时抓一次落 `build_jobs.log_tail`：builder 只保留内存态，重启后日志就没了；
 * 失败/取消也抓，排障看的是"最后到底在做什么"。
 */
export async function getBuilderLogs(
  target: SandboxBuilderTargetConfig,
  builderJobId: string,
  options: { secret: string; fetchImpl?: FetchLike; timeoutMs?: number },
): Promise<string[]> {
  const path = `${buildJobPath(BUILD_API_ROUTES.jobLogs, builderJobId)}?since=0`
  const headers = signBuilderRequest({
    secret: options.secret,
    builderId: target.builderId,
    method: 'GET',
    path,
    body: '',
  })
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init))
  let response: Response
  try {
    response = await fetchImpl(`${target.builderUrl}${path}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(options.timeoutMs ?? config.sandbox.builderCallTimeoutMs),
    })
  } catch (error) {
    throw new BuilderCallError({
      builderId: target.builderId,
      status: 0,
      reason: 'unreachable',
      message: `${target.builderUrl}${path} 不可达：${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    })
  }
  const text = await response.text()
  if (!response.ok) {
    throw new BuilderCallError({
      builderId: target.builderId,
      status: response.status,
      reason: 'bad-status',
      message: `builder 日志端点 HTTP ${String(response.status)}`,
    })
  }
  const lines: string[] = []
  for (const raw of text.split('\n')) {
    const trimmed = raw.trim()
    if (trimmed === '') continue
    try {
      const decoded = JSON.parse(trimmed) as { line?: unknown; end?: unknown }
      if (typeof decoded.line === 'string') lines.push(decoded.line)
    } catch {
      // 坏行忽略：日志流不该让整次快照失败（builder 的 NDJSON 契约里 end 也是对象）
    }
  }
  return lines
}

/** `BUILD_API_ROUTES` 的 `:id` 模板 → 具体路径（只用 shared 的路径表，不在调用点手拼） */
export function buildJobPath(template: string, builderJobId: string): string {
  return template.replace(':id', encodeURIComponent(builderJobId))
}

/**
 * 一个 JSON 调用：签名 → fetch → 解 `{ok,data}` / `{ok,error}`。
 *
 * 非 2xx / 无信封 / JSON 坏 / 契约版本不符都抛 {@link BuilderCallError}；
 * 调用方按 `reason` 决定"重试 / 报给用户 / 另选一台"。
 */
async function callBuilderJson(
  target: SandboxBuilderTargetConfig,
  input: {
    method: 'GET' | 'POST'
    path: string
    body: unknown
    secret: string
    fetchImpl?: FetchLike
    timeoutMs?: number
  },
): Promise<unknown> {
  const body = input.body === undefined ? '' : JSON.stringify(input.body)
  const headers = signBuilderRequest({
    secret: input.secret,
    builderId: target.builderId,
    method: input.method,
    path: input.path,
    body,
  })
  const fetchImpl: FetchLike = input.fetchImpl ?? ((url, init) => fetch(url, init))
  let response: Response
  try {
    response = await fetchImpl(`${target.builderUrl}${input.path}`, {
      method: input.method,
      headers: {
        ...headers,
        ...(input.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(input.body === undefined ? {} : { body }),
      signal: AbortSignal.timeout(input.timeoutMs ?? config.sandbox.builderCallTimeoutMs),
    })
  } catch (error) {
    throw new BuilderCallError({
      builderId: target.builderId,
      status: 0,
      reason: 'unreachable',
      message: `${target.builderUrl}${input.path} 不可达：${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    })
  }
  const text = await response.text()
  let decoded: unknown
  try {
    decoded = text === '' ? undefined : JSON.parse(text)
  } catch {
    throw new BuilderCallError({
      builderId: target.builderId,
      status: response.status,
      reason: 'bad-response',
      message: `builder 响应不是 JSON（HTTP ${String(response.status)}）`,
    })
  }
  const envelope = decoded as { ok?: unknown; data?: unknown; error?: { reason?: unknown; message?: unknown } } | undefined
  if (envelope?.ok === true) {
    if (!response.ok) {
      throw new BuilderCallError({
        builderId: target.builderId,
        status: response.status,
        reason: 'bad-status',
        message: `builder 回了 ok=true 但 HTTP ${String(response.status)}`,
      })
    }
    return envelope.data
  }
  const reason = typeof envelope?.error?.reason === 'string' ? envelope.error.reason : 'unknown'
  const message = typeof envelope?.error?.message === 'string' ? envelope.error.message : `HTTP ${String(response.status)}`
  throw new BuilderCallError({
    builderId: target.builderId,
    status: response.status,
    reason,
    message,
  })
}

/** 签名（纯函数；回归直接对 builder 的验签逐字比对） */
export function signBuilderRequest(input: {
  secret: string
  builderId: string
  method: string
  path: string
  body: string
  now?: number
  requestId?: string
  nonce?: string
}): Record<string, string> {
  const timestamp = String(input.now ?? Date.now())
  const nonce = input.nonce ?? randomBytes(16).toString('hex')
  const requestId = input.requestId ?? randomUUID()
  const signature = createHmac('sha256', input.secret)
    .update(
      canonicalHostRequest({
        method: input.method,
        path: input.path,
        timestamp,
        nonce,
        requestId,
        body: input.body,
      }),
      'utf8',
    )
    .digest('hex')
  return hostEnvelopeHeaders({
    hostId: input.builderId,
    timestamp: Number(timestamp),
    nonce,
    requestId,
    signature,
  })
}

/** 契约版本（进 build_jobs 审计；builder 不匹配时 `builderRequestVerdict` 会拒） */
export const CONTROL_PLANE_BUILD_CONTRACT_VERSION = BUILD_API_CONTRACT_VERSION
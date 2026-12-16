/**
 * `sandbox-host` 的签名客户端（P1-25b-6）—— 控制面执行面调用的**唯一出口**。
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §3.2（控制面不碰 docker.sock）/ §3.3（Host API 硬契约）
 *       / §9（签名与重放）/ §十二（契约偏斜）；实施计划 P1-25b-6。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 三条纪律（改任何一条都要先回看设计稿）
 * ─────────────────────────────────────────────────────────────────────
 *   ① **签名串只有一份**：`shared#canonicalHostRequest` + `hostEnvelopeHeaders`；host 侧验签与本文件
 *      签发用的是同一份规范化串。两边各写一份的下场是"请求发出去了，但 host 回 401"。
 *   ② **只认 host 注册值里的 `hostApiUrl`**：控制面不配置 host 地址表（那是 `sandbox:host:{hostId}`
 *      的职责）；测试可以注入 `fetch` / `host`，生产路径一律从注册键解析。
 *   ③ **响应信封只解一次**：`{ok:true,data}` / `{ok:false,error}`（host 的 `server.ts` 统一形态）。
 *      非 2xx / 签名错 / 契约错都抛 {@link HostCallError}，调用方按 `reason` 决定"重试 / 报给用户"。
 *
 * ⚠️ **不 import `manager.ts` / `docker.ts`**：本文件只跟 HTTP 与 Redis 说话；把 manager 拖进来会
 *    形成循环（manager 调本文件），也让"控制面不碰 Docker"这条边界在 import 图上失守。
 */

import { createHmac } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

import {
  HOST_API_CONTRACT_VERSION,
  HOST_API_ROUTES,
  canonicalHostRequest,
  hostAttachFrameSchema,
  hostAttachInputFrameSchema,
  hostContainerListResultSchema,
  hostCreateResultSchema,
  hostEgressPolicyResultSchema,
  hostExecFrameSchema,
  hostEnvelopeHeaders,
  hostSidecarListResultSchema,
  hostArtifactGcResultSchema,
  hostArtifactListResultSchema,
  hostArtifactPullResultSchema,
  hostHealthSchema,
  hostSignedEnvelopeFields,
  hostWorkspaceBackupRequestSchema,
  hostWorkspaceBackupResultSchema,
  hostWorkspaceFlushResultSchema,
  hostWorkspaceGcResultSchema,
  hostWorkspaceRestoreRequestSchema,
  hostWorkspaceRestoreResultSchema,
  hostWorkspaceRootRequestSchema,
  hostWorkspaceRootResultSchema,
  hostWorkspaceStatResultSchema,
  hostWorkspaceListRequestSchema,
  hostWorkspaceListResultSchema,
  hostWorkspaceWriteBytesRequestSchema,
  hostWorkspaceWriteResultSchema,
  hostWorkspaceDeleteRequestSchema,
  hostWorkspaceDeleteResultSchema,
  hostWorkspaceMoveRequestSchema,
  hostWorkspaceMoveResultSchema,
  hostSkillProbeRequestSchema,
  hostSkillProbeResultSchema,
  hostSkillApplyRequestSchema,
  hostSkillApplyResultSchema,
  parseSandboxHostRegistration,
  sandboxHostKey,
  type HostArtifactPullRequest,
  type HostArtifactPullResult,
  type HostContainerListResult,
  type HostExecRequest,
  type HostCreateResult,
  type SandboxHostRegistration,
  type SandboxSpec,
  type HostSidecarListResult,
  type HostEgressPolicyResult,
  type HostArtifactGcRequest,
  type HostArtifactGcResult,
  type HostArtifactListResult,
  type HostHealth,
  type HostWorkspaceBackupRequest,
  type HostWorkspaceBackupResult,
  type HostWorkspaceFlushResult,
  type HostWorkspaceGcPlan,
  type HostWorkspaceGcResult,
  type HostWorkspaceRestoreRequest,
  type HostWorkspaceRestoreResult,
  type HostWorkspaceRootResult,
  type HostWorkspaceRoot,
  type HostWorkspaceWriteResult,
  type HostWorkspaceDeleteResult,
  type HostWorkspaceMoveResult,
  type HostWorkspaceListResult,
  type HostWorkspaceStatResult,
  type HostSkillProbeResult,
  type HostSkillApplyResult,
  type HostSkillOperationInput,
} from '@doubulea/shared'

import { config } from '../config.js'
import { getLogger } from '../infra/logger.js'
import { ensureRedisConnected, readRegistrationRaw } from '../infra/redis.js'
import { scanHostRegistrationKeys } from './egressPush.service.js'

/** JSON 调用的超时（毫秒）。attach 是长连接、**不走**这个上限 */
export const HOST_CALL_TIMEOUT_MS = 60_000

/** host 调用失败（`reason` 直接来自 host 的 `{ok:false,error.reason}`，或客户端侧的分类） */
export class HostCallError extends Error {
  readonly status: number
  readonly reason: string
  readonly hostId: string
  override readonly cause?: unknown

  constructor(input: { hostId: string; status: number; reason: string; message: string; cause?: unknown }) {
    super(input.message)
    this.name = 'HostCallError'
    this.status = input.status
    this.reason = input.reason
    this.hostId = input.hostId
    this.cause = input.cause
  }
}

/** 一个可调用的 host（注册值的最小投影） */
export interface HostTarget {
  hostId: string
  hostApiUrl: string
  registration?: SandboxHostRegistration
}

/** 签名（**纯函数**；回归直接对 host 的验签算法逐字比对） */
export function signHostRequest(input: {
  secret: string
  method: string
  path: string
  body: string
  hostId: string
  now: number
  requestId: string
  nonce: string
}): Record<string, string> {
  const timestamp = String(input.now)
  const signature = createHmac('sha256', input.secret)
    .update(
      canonicalHostRequest({
        method: input.method,
        path: input.path,
        timestamp,
        nonce: input.nonce,
        requestId: input.requestId,
        body: input.body,
      }),
      'utf8',
    )
    .digest('hex')
  return hostEnvelopeHeaders({
    hostId: input.hostId,
    timestamp: input.now,
    nonce: input.nonce,
    requestId: input.requestId,
    signature,
  })
}

/** 生成一次请求的信封随机量（只做"同一次请求去重"与防重放，不参与归属） */
export function newHostRequestIds(now: number = Date.now()): { requestId: string; nonce: string } {
  const suffix = `${now.toString(36)}-${Math.random().toString(16).slice(2, 10)}`
  return { requestId: `cp-${suffix}`, nonce: suffix }
}

/** 读 registration（读不到 / 值坏 ⇒ `undefined`；**不抛**） */
export async function readHostRegistration(hostId: string): Promise<SandboxHostRegistration | undefined> {
  const raw = await readRegistrationRaw(sandboxHostKey(hostId)).catch(() => null)
  return parseSandboxHostRegistration(raw)
}

/** 把一个 hostId 变成可调用目标（注册值不可读 ⇒ `undefined`） */
export async function resolveHostTarget(hostId: string): Promise<HostTarget | undefined> {
  const registration = await readHostRegistration(hostId)
  if (registration === undefined) return undefined
  return { hostId, hostApiUrl: registration.hostApiUrl, registration }
}

/** 列出所有 host（不做新鲜度过滤；调用方按 `isSandboxHostRegistrationCurrent` 判） */
export async function listHostRegistrations(): Promise<HostTarget[]> {
  const redis = await ensureRedisConnected()
  const keys = await scanHostRegistrationKeys(redis)
  const out: HostTarget[] = []
  for (const { hostId, key } of keys) {
    const raw = await readRegistrationRaw(key)
    const registration = parseSandboxHostRegistration(raw)
    if (registration === undefined) continue
    out.push({ hostId, hostApiUrl: registration.hostApiUrl, registration })
  }
  return out.sort((left, right) => left.hostId.localeCompare(right.hostId))
}

/**
 * 发一条 JSON 调用（签名 + 信封 + 解 `{ok,data}`）。
 *
 * @param path 含查询串的 request-target（签名覆盖它）
 */
export async function callHostJson<T>(input: {
  host: HostTarget
  method: 'GET' | 'POST'
  path: string
  body?: unknown
  /** 注入用（回归脚本不联网） */
  fetch?: typeof fetch
  now?: number
  signingKey?: string
  timeoutMs?: number
}): Promise<T> {
  const signingKey = (input.signingKey ?? config.sandbox.hostSigningKey ?? '').trim()
  if (signingKey === '') {
    throw new HostCallError({ hostId: input.host.hostId, status: 0, reason: 'no-signing-key', message: '未配置 SANDBOX_HOST_SIGNING_KEY' })
  }
  const now = input.now ?? Date.now()
  const { requestId, nonce } = newHostRequestIds(now)
  const bodyText = input.body === undefined ? '' : JSON.stringify(input.body)
  const headers = {
    ...(bodyText === '' ? {} : { 'content-type': 'application/json' }),
    ...signHostRequest({ secret: signingKey, method: input.method, path: input.path, body: bodyText, hostId: input.host.hostId, now, requestId, nonce }),
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? HOST_CALL_TIMEOUT_MS)
  timer.unref?.()
  try {
    const response = await (input.fetch ?? fetch)(`${input.host.hostApiUrl}${input.path}`, {
      method: input.method,
      headers,
      ...(bodyText === '' ? {} : { body: bodyText }),
      signal: controller.signal,
    })
    const text = await response.text()
    return parseHostEnvelope<T>({ hostId: input.host.hostId, status: response.status, ok: response.ok, text })
  } catch (error) {
    if (error instanceof HostCallError) throw error
    throw new HostCallError({
      hostId: input.host.hostId,
      status: 0,
      reason: error instanceof Error && error.name === 'AbortError' ? 'timeout' : 'unreachable',
      message: error instanceof Error ? error.message : String(error),
      cause: error,
    })
  } finally {
    clearTimeout(timer)
  }
}

/** `{ok:true,data}` / `{ok:false,error}` → `data` / {@link HostCallError}（**唯一解包处**） */
export function parseHostEnvelope<T>(input: { hostId: string; status: number; ok: boolean; text: string }): T {
  let decoded: unknown
  try {
    decoded = JSON.parse(input.text)
  } catch {
    throw new HostCallError({
      hostId: input.hostId,
      status: input.status,
      reason: 'invalid-json',
      message: `host 返回的不是 JSON（status ${String(input.status)}）：${input.text.slice(0, 200)}`,
    })
  }
  if (typeof decoded !== 'object' || decoded === null) {
    throw new HostCallError({ hostId: input.hostId, status: input.status, reason: 'invalid-envelope', message: 'host 返回的信封不是对象' })
  }
  const envelope = decoded as { ok?: unknown; data?: unknown; error?: { reason?: unknown; message?: unknown } }
  if (envelope.ok === true) return envelope.data as T
  const reason = typeof envelope.error?.reason === 'string' ? envelope.error.reason : `status-${String(input.status)}`
  const message = typeof envelope.error?.message === 'string' ? envelope.error.message : `host 调用失败（status ${String(input.status)}）`
  throw new HostCallError({ hostId: input.hostId, status: input.status, reason, message })
}

/**
 * 发一条**原始字节**调用（`zip` / `preview`）：成功体不是 JSON 信封，而是 `application/zip` / 文件字节。
 * 失败仍是 JSON 信封（host `server.ts` 统一），所以非 2xx 时按 {@link parseHostEnvelope} 解出 reason。
 */
export async function callHostRaw(input: {
  host: HostTarget
  method: 'GET' | 'POST'
  path: string
  body?: unknown
  timeoutMs?: number
  signingKey?: string
  now?: number
  fetch?: typeof fetch
}): Promise<{ body: Buffer; contentType: string | null; headers: Headers }> {
  const signingKey = (input.signingKey ?? config.sandbox.hostSigningKey ?? '').trim()
  if (signingKey === '') {
    throw new HostCallError({ hostId: input.host.hostId, status: 0, reason: 'no-signing-key', message: '未配置 SANDBOX_HOST_SIGNING_KEY' })
  }
  const now = input.now ?? Date.now()
  const { requestId, nonce } = newHostRequestIds(now)
  const bodyText = input.body === undefined ? '' : JSON.stringify(input.body)
  const headers = {
    ...(bodyText === '' ? {} : { 'content-type': 'application/json' }),
    ...signHostRequest({ secret: signingKey, method: input.method, path: input.path, body: bodyText, hostId: input.host.hostId, now, requestId, nonce }),
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? HOST_CALL_TIMEOUT_MS)
  timer.unref?.()
  try {
    const response = await (input.fetch ?? fetch)(`${input.host.hostApiUrl}${input.path}`, {
      method: input.method,
      headers,
      ...(bodyText === '' ? {} : { body: bodyText }),
      signal: controller.signal,
    })
    const buffer = Buffer.from(await response.arrayBuffer())
    if (!response.ok) {
      parseHostEnvelope<never>({
        hostId: input.host.hostId,
        status: response.status,
        ok: false,
        text: buffer.toString('utf8'),
      })
    }
    return { body: buffer, contentType: response.headers.get('content-type'), headers: response.headers }
  } catch (error) {
    if (error instanceof HostCallError) throw error
    throw new HostCallError({
      hostId: input.host.hostId,
      status: 0,
      reason: error instanceof Error && error.name === 'AbortError' ? 'timeout' : 'unreachable',
      message: error instanceof Error ? error.message : String(error),
      cause: error,
    })
  } finally {
    clearTimeout(timer)
  }
}

// ═════════════════════════════ 生命周期 ═════════════════════════════

/** `POST /host/containers/create`（`spec.requestId` 与信封 requestId **必须同一份**） */
export async function createContainerOnHost(input: {
  host: HostTarget
  spec: SandboxSpec
  requestId: string
  fetch?: typeof fetch
  now?: number
}): Promise<HostCreateResult> {
  const data = await callHostJson<unknown>({
    host: input.host,
    method: 'POST',
    path: HOST_API_ROUTES.createContainer,
    body: { contractVersion: HOST_API_CONTRACT_VERSION, requestId: input.requestId, spec: input.spec },
    ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
    ...(input.now === undefined ? {} : { now: input.now }),
  })
  return hostCreateResultSchema.parse(data)
}

/** `start` / `stop` / `remove`（按 containerId 幂等） */
export async function containerActionOnHost(input: {
  host: HostTarget
  action: 'start' | 'stop' | 'remove'
  containerId: string
  requestId: string
  force?: boolean
}): Promise<void> {
  const path =
    input.action === 'start' ? HOST_API_ROUTES.startContainer : input.action === 'stop' ? HOST_API_ROUTES.stopContainer : HOST_API_ROUTES.removeContainer
  await callHostJson({
    host: input.host,
    method: 'POST',
    path,
    body: {
      contractVersion: HOST_API_CONTRACT_VERSION,
      containerId: input.containerId,
      requestId: input.requestId,
      ...(input.force === true ? { force: true } : {}),
    },
  })
}

/** `GET /host/containers/list`（单会话核对 / 全量） */
export async function listContainersOnHost(input: {
  host: HostTarget
  conversationId?: string
}): Promise<HostContainerListResult> {
  const query = new URLSearchParams({ contractVersion: String(HOST_API_CONTRACT_VERSION) })
  if (input.conversationId !== undefined) query.set('conversationId', input.conversationId)
  const data = await callHostJson<unknown>({
    host: input.host,
    method: 'GET',
    path: `${HOST_API_ROUTES.listContainers}?${query.toString()}`,
  })
  return hostContainerListResultSchema.parse(data)
}

/** `POST /host/capacity/release`（创建失败回滚 / 取消排队） */
export async function releaseCapacityOnHost(input: {
  host: HostTarget
  conversationId: string
  ticket?: string
}): Promise<{ released: boolean; freed: boolean }> {
  const data = await callHostJson<{ released?: unknown; freed?: unknown }>({
    host: input.host,
    method: 'POST',
    path: HOST_API_ROUTES.capacityRelease,
    body: {
      contractVersion: HOST_API_CONTRACT_VERSION,
      conversationId: input.conversationId,
      ...(input.ticket === undefined ? {} : { ticket: input.ticket }),
    },
  })
  return { released: data.released === true, freed: data.freed === true }
}

/** `POST /host/artifacts/pull`（host 没有该 digest 时先拉，再 create） */
export async function pullArtifactOnHost(input: {
  host: HostTarget
  request: Omit<HostArtifactPullRequest, 'contractVersion'>
}): Promise<HostArtifactPullResult> {
  const data = await callHostJson<unknown>({
    host: input.host,
    method: 'POST',
    path: HOST_API_ROUTES.artifactPull,
    body: { contractVersion: HOST_API_CONTRACT_VERSION, ...input.request },
    timeoutMs: 10 * 60_000,
  })
  return hostArtifactPullResultSchema.parse(data)
}

/** `POST /host/egress/policy`（b-6 起复用这里；b-5 的现签实现仍可并存） */
export async function pushEgressPolicyToHost(input: {
  host: HostTarget
  policy: { contractVersion: number; revision: number; allow: string[]; deny: string[]; modelHosts: string[] }
}): Promise<HostEgressPolicyResult> {
  const data = await callHostJson<unknown>({ host: input.host, method: 'POST', path: HOST_API_ROUTES.egressPolicy, body: input.policy })
  return hostEgressPolicyResultSchema.parse(data)
}

/**
 * `GET /host/sidecars` 的**未解析**形态（管理页明细用）。
 *
 * ⚠️ 管理页要能看见**契约偏斜**的 host 的字段：老 host 回旧 `contractVersion` 时，严格解析会把
 *    整块判成"读不到"。调用方用 `shared#sandboxHostLive*Schema`（去掉版本字面量）自行解析。
 */
export async function listSidecarsLoose(host: HostTarget, options: { timeoutMs?: number } = {}): Promise<unknown> {
  return callHostJson<unknown>({ host, method: 'GET', path: HOST_API_ROUTES.sidecars, timeoutMs: options.timeoutMs })
}

/** `GET /host/sidecars`（严格解析；调度 / 回归用） */
export async function listSidecarsOnHost(host: HostTarget): Promise<HostSidecarListResult> {
  return hostSidecarListResultSchema.parse(await listSidecarsLoose(host))
}

/** `GET /host/health` 的未解析形态（`/host/health` 免签名，但带信封头无害） */
export async function getHostHealthLoose(host: HostTarget, options: { timeoutMs?: number } = {}): Promise<unknown> {
  return callHostJson<unknown>({ host, method: 'GET', path: HOST_API_ROUTES.health, timeoutMs: options.timeoutMs })
}

/** `GET /host/health`（严格解析） */
export async function getHostHealth(host: HostTarget): Promise<HostHealth> {
  return hostHealthSchema.parse(await getHostHealthLoose(host))
}

/** `GET /host/artifacts/list` 的未解析形态（管理页明细用；理由同 {@link listSidecarsLoose}） */
export async function listArtifactsLoose(host: HostTarget): Promise<unknown> {
  return callHostJson<unknown>({ host, method: 'GET', path: HOST_API_ROUTES.artifactList })
}

/** `GET /host/artifacts/list`（严格解析） */
export async function listArtifactsOnHost(host: HostTarget): Promise<HostArtifactListResult> {
  return hostArtifactListResultSchema.parse(await listArtifactsLoose(host))
}

/**
 * `POST /host/artifacts/gc`（P1-25f-1）—— 控制面只下发**额外存活集**；host 合并 manifest 与容器
 * label 后自行回收。旧 host 没有该路径 ⇒ 501（调用方据此跳过，不误删）。
 */
export async function gcArtifactsOnHost(input: {
  host: HostTarget
  request?: Omit<HostArtifactGcRequest, 'contractVersion'>
}): Promise<HostArtifactGcResult> {
  const data = await callHostJson<unknown>({
    host: input.host,
    method: 'POST',
    path: HOST_API_ROUTES.artifactGc,
    body: { contractVersion: HOST_API_CONTRACT_VERSION, ...(input.request ?? {}) },
    timeoutMs: 5 * 60_000,
  })
  return hostArtifactGcResultSchema.parse(data)
}

// ═════════════════════════════ workspace 数据面（P1-25d） ═════════════════════════════

/**
 * `POST /host/workspace/root`：宿主根 / 本工作区目录 / 是否为空（d-3 控制面切换）。
 *
 * `kind=workspace` 传 `workspaceId`；`kind=skill` 仍按**会话**传 `conversationId`（P1-26b 定案）。
 */
export async function workspaceRootOnHost(input: {
  host: HostTarget
  workspaceId?: string
  conversationId?: string
  kind?: HostWorkspaceRoot
}): Promise<HostWorkspaceRootResult> {
  const body = {
    contractVersion: HOST_API_CONTRACT_VERSION,
    ...(input.kind === undefined ? {} : { kind: input.kind }),
    ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
    ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
  }
  hostWorkspaceRootRequestSchema.parse(body)
  const data = await callHostJson<unknown>({ host: input.host, method: 'POST', path: HOST_API_ROUTES.workspaceRoot, body })
  return hostWorkspaceRootResultSchema.parse(data)
}

/** `POST /host/workspace/stat`（严格解析） */
export async function statWorkspaceOnHost(input: {
  host: HostTarget
  workspaceId: string
  path: string
}): Promise<HostWorkspaceStatResult> {
  const data = await callHostJson<unknown>({
    host: input.host,
    method: 'POST',
    path: HOST_API_ROUTES.workspaceStat,
    body: { contractVersion: HOST_API_CONTRACT_VERSION, workspaceId: input.workspaceId, path: input.path },
  })
  return hostWorkspaceStatResultSchema.parse(data)
}

/** `POST /host/workspace/list`（严格解析） */
export async function listWorkspaceOnHost(input: {
  host: HostTarget
  workspaceId: string
  path?: string
  recursive?: boolean
  includeVersions?: boolean
  maxEntries?: number
}): Promise<HostWorkspaceListResult> {
  const body = {
    contractVersion: HOST_API_CONTRACT_VERSION,
    workspaceId: input.workspaceId,
    ...(input.path === undefined ? {} : { path: input.path }),
    ...(input.recursive === undefined ? {} : { recursive: input.recursive }),
    ...(input.includeVersions === undefined ? {} : { includeVersions: input.includeVersions }),
    ...(input.maxEntries === undefined ? {} : { maxEntries: input.maxEntries }),
  }
  hostWorkspaceListRequestSchema.parse(body)
  const data = await callHostJson<unknown>({ host: input.host, method: 'POST', path: HOST_API_ROUTES.workspaceList, body })
  return hostWorkspaceListResultSchema.parse(data)
}

/** `POST /host/workspace/write-bytes`（二进制 / 上传） */
export async function writeWorkspaceBytesOnHost(input: {
  host: HostTarget
  workspaceId: string
  path: string
  data: Buffer
  baseVersion: string | null
  overwrite?: boolean
}): Promise<HostWorkspaceWriteResult> {
  const body = {
    contractVersion: HOST_API_CONTRACT_VERSION,
    workspaceId: input.workspaceId,
    path: input.path,
    contentBase64: input.data.toString('base64'),
    baseVersion: input.baseVersion,
    ...(input.overwrite === true ? { overwrite: true } : {}),
  }
  hostWorkspaceWriteBytesRequestSchema.parse(body)
  const data = await callHostJson<unknown>({
    host: input.host,
    method: 'POST',
    path: HOST_API_ROUTES.workspaceWriteBytes,
    body,
    timeoutMs: 10 * 60_000,
  })
  return hostWorkspaceWriteResultSchema.parse(data)
}

/** `POST /host/workspace/delete`（删前 host 归档当前字节） */
export async function deleteWorkspaceOnHost(input: {
  host: HostTarget
  workspaceId: string
  path: string
  recursive?: boolean
}): Promise<HostWorkspaceDeleteResult> {
  const body = {
    contractVersion: HOST_API_CONTRACT_VERSION,
    workspaceId: input.workspaceId,
    path: input.path,
    ...(input.recursive === true ? { recursive: true } : {}),
  }
  hostWorkspaceDeleteRequestSchema.parse(body)
  const data = await callHostJson<unknown>({ host: input.host, method: 'POST', path: HOST_API_ROUTES.workspaceDelete, body })
  return hostWorkspaceDeleteResultSchema.parse(data)
}

/** `POST /host/workspace/move`（目标已存在 ⇒ host 回 409 `target-exists`） */
export async function moveWorkspaceOnHost(input: {
  host: HostTarget
  workspaceId: string
  from: string
  to: string
}): Promise<HostWorkspaceMoveResult> {
  const body = { contractVersion: HOST_API_CONTRACT_VERSION, workspaceId: input.workspaceId, from: input.from, to: input.to }
  hostWorkspaceMoveRequestSchema.parse(body)
  const data = await callHostJson<unknown>({ host: input.host, method: 'POST', path: HOST_API_ROUTES.workspaceMove, body })
  return hostWorkspaceMoveResultSchema.parse(data)
}

/** `POST /host/workspace/preview`：当前文件 / 历史 hash 的**原始字节**（恰好一个） */
export async function previewWorkspaceOnHost(input: {
  host: HostTarget
  workspaceId: string
  path?: string
  hash?: string
  timeoutMs?: number
}): Promise<{ body: Buffer; version: string | null; binary: boolean; size: number | null; contentType: string | null }> {
  if ((input.path === undefined) === (input.hash === undefined)) {
    throw new Error('previewWorkspaceOnHost 必须恰好给 path / hash 之一')
  }
  const body = {
    contractVersion: HOST_API_CONTRACT_VERSION,
    workspaceId: input.workspaceId,
    ...(input.path === undefined ? {} : { path: input.path }),
    ...(input.hash === undefined ? {} : { hash: input.hash }),
  }
  const raw = await callHostRaw({
    host: input.host,
    method: 'POST',
    path: HOST_API_ROUTES.workspacePreview,
    body,
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
  })
  const sizeHeader = raw.headers.get('x-workspace-size')
  return {
    body: raw.body,
    version: raw.headers.get('x-workspace-version'),
    binary: raw.headers.get('x-workspace-binary') === 'true',
    size: sizeHeader === null ? null : Number(sizeHeader),
    contentType: raw.contentType,
  }
}

/** `POST /host/workspace/zip`：目录打包（原始字节响应；文件名在响应头里） */
export async function zipWorkspaceOnHost(input: {
  host: HostTarget
  workspaceId: string
  path?: string
  timeoutMs?: number
  fetch?: typeof fetch
}): Promise<{ fileName: string; body: Buffer; entries: number }> {
  const raw = await callHostRaw({
    host: input.host,
    method: 'POST',
    path: HOST_API_ROUTES.workspaceZip,
    body: { contractVersion: HOST_API_CONTRACT_VERSION, workspaceId: input.workspaceId, ...(input.path === undefined ? {} : { path: input.path }) },
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
  })
  const encoded = raw.headers.get('x-workspace-file-name')
  const fileName = encoded === null ? 'workspace.zip' : decodeURIComponent(encoded)
  return { fileName, body: raw.body, entries: Number(raw.headers.get('x-workspace-entries') ?? '0') }
}

/** `POST /host/skills/probe`：Skill 副本状态（d-3：副本在 host，控制面不碰 FS） */
export async function probeSkillsOnHost(input: {
  host: HostTarget
  conversationId: string
  paths: readonly string[]
  includeManifest?: boolean
  listPaths?: readonly string[]
}): Promise<HostSkillProbeResult> {
  const body = {
    contractVersion: HOST_API_CONTRACT_VERSION,
    conversationId: input.conversationId,
    paths: [...input.paths],
    ...(input.includeManifest === true ? { includeManifest: true } : {}),
    ...(input.listPaths === undefined ? {} : { listPaths: [...input.listPaths] }),
  }
  hostSkillProbeRequestSchema.parse(body)
  const data = await callHostJson<unknown>({ host: input.host, method: 'POST', path: HOST_API_ROUTES.skillsProbe, body })
  return hostSkillProbeResultSchema.parse(data)
}

/** `POST /host/skills/apply`：有序批量写（失败带 `failedAt` / `error`，控制面据此重试） */
export async function applySkillsOnHost(input: {
  host: HostTarget
  conversationId: string
  operations: readonly HostSkillOperationInput[]
  timeoutMs?: number
}): Promise<HostSkillApplyResult> {
  const body = { contractVersion: HOST_API_CONTRACT_VERSION, conversationId: input.conversationId, operations: [...input.operations] }
  hostSkillApplyRequestSchema.parse(body)
  const data = await callHostJson<unknown>({
    host: input.host,
    method: 'POST',
    path: HOST_API_ROUTES.skillsApply,
    body,
    timeoutMs: input.timeoutMs ?? 5 * 60_000,
  })
  return hostSkillApplyResultSchema.parse(data)
}

/** `POST /host/workspace/flush`（turn 结束 / 停容器 / drain / 退出） */
export async function flushWorkspaceOnHost(input: {
  host: HostTarget
  workspaceId?: string
  timeoutMs?: number
}): Promise<HostWorkspaceFlushResult> {
  const data = await callHostJson<unknown>({
    host: input.host,
    method: 'POST',
    path: HOST_API_ROUTES.workspaceFlush,
    body: {
      contractVersion: HOST_API_CONTRACT_VERSION,
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
    },
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
  })
  return hostWorkspaceFlushResultSchema.parse(data)
}

/** `POST /host/workspace/backup`（控制面下发上传计划，host 内容寻址上传并回执） */
export async function backupWorkspaceOnHost(input: {
  host: HostTarget
  request: Omit<HostWorkspaceBackupRequest, 'contractVersion'>
}): Promise<HostWorkspaceBackupResult> {
  hostWorkspaceBackupRequestSchema.parse({ contractVersion: HOST_API_CONTRACT_VERSION, ...input.request })
  const data = await callHostJson<unknown>({
    host: input.host,
    method: 'POST',
    path: HOST_API_ROUTES.workspaceBackup,
    body: { contractVersion: HOST_API_CONTRACT_VERSION, ...input.request },
  })
  return hostWorkspaceBackupResultSchema.parse(data)
}

/** `POST /host/workspace/restore`（换机 / 目录被清时按计划从 S3 拉回） */
export async function restoreWorkspaceOnHost(input: {
  host: HostTarget
  request: Omit<HostWorkspaceRestoreRequest, 'contractVersion'>
}): Promise<HostWorkspaceRestoreResult> {
  hostWorkspaceRestoreRequestSchema.parse({ contractVersion: HOST_API_CONTRACT_VERSION, ...input.request })
  const data = await callHostJson<unknown>({
    host: input.host,
    method: 'POST',
    path: HOST_API_ROUTES.workspaceRestore,
    body: { contractVersion: HOST_API_CONTRACT_VERSION, ...input.request },
  })
  return hostWorkspaceRestoreResultSchema.parse(data)
}

/** `POST /host/workspace/gc`（控制面下发清理计划，host 删字节 + S3 并回执） */
export async function gcWorkspaceOnHost(input: {
  host: HostTarget
  workspaces: readonly HostWorkspaceGcPlan[]
}): Promise<HostWorkspaceGcResult> {
  const data = await callHostJson<unknown>({
    host: input.host,
    method: 'POST',
    path: HOST_API_ROUTES.workspaceGc,
    body: { contractVersion: HOST_API_CONTRACT_VERSION, workspaces: input.workspaces },
  })
  return hostWorkspaceGcResultSchema.parse(data)
}

// ═════════════════════════════ exec（流式） ═════════════════════════════

export interface HostExecResult {
  stdout: Buffer
  stderr: Buffer
  exitCode: number | null
  timedOut: boolean
}

/**
 * 在 host 上跑一条容器内命令（流式帧 → 收全 stdout/stderr；调用方要的是"跑完的结果"）。
 *
 * ⚠️ 与 `docker.ts#execInSandbox` 同形状，**唯一区别**是执行面在 host。
 */
export async function execOnHost(input: {
  host: HostTarget
  request: Omit<HostExecRequest, 'contractVersion'>
  signingKey?: string
  now?: number
}): Promise<HostExecResult> {
  const signingKey = (input.signingKey ?? config.sandbox.hostSigningKey ?? '').trim()
  if (signingKey === '') throw new HostCallError({ hostId: input.host.hostId, status: 0, reason: 'no-signing-key', message: '未配置 SANDBOX_HOST_SIGNING_KEY' })
  const now = input.now ?? Date.now()
  const { requestId, nonce } = newHostRequestIds(now)
  const body = JSON.stringify({ contractVersion: HOST_API_CONTRACT_VERSION, ...input.request, requestId: input.request.requestId })
  const headers = {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
    ...signHostRequest({ secret: signingKey, method: 'POST', path: HOST_API_ROUTES.exec, body, hostId: input.host.hostId, now, requestId, nonce }),
  }
  const timeoutMs = input.request.timeoutMs ?? 60_000
  return await new Promise<HostExecResult>((resolve, reject) => {
    const chunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let exitCode: number | null = null
    let timedOut = false
    let settled = false
    const finish = (error?: unknown): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error !== undefined) reject(error instanceof Error ? error : new Error(String(error)))
      else resolve({ stdout: Buffer.concat(chunks), stderr: Buffer.concat(errChunks), exitCode, timedOut })
    }
    const request = httpRequest({ method: 'POST', host: new URL(input.host.hostApiUrl).hostname, port: new URL(input.host.hostApiUrl).port, path: HOST_API_ROUTES.exec, headers }, (response) => {
      const status = response.statusCode ?? 502
      if (status !== 200) {
        // host 的失败分支是 **JSON 信封**（不是 NDJSON）⇒ 不能按帧解析成"空 stdout + exitCode=null"
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let reason = `status-${String(status)}`
          let message = text.slice(0, 300)
          try {
            const parsed = JSON.parse(text) as { error?: { reason?: unknown; message?: unknown } }
            if (typeof parsed.error?.reason === 'string') reason = parsed.error.reason
            if (typeof parsed.error?.message === 'string') message = parsed.error.message
          } catch {
            // 非 JSON 的失败体原样截断即可
          }
          finish(new HostCallError({ hostId: input.host.hostId, status, reason, message }))
        })
        return
      }
      let buffer = ''
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => {
        buffer += chunk
        for (;;) {
          const newline = buffer.indexOf('\n')
          if (newline < 0) break
          const line = buffer.slice(0, newline).trim()
          buffer = buffer.slice(newline + 1)
          if (line === '') continue
          try {
            const frame = hostExecFrameSchema.parse(JSON.parse(line))
            if (frame.kind === 'stdout') chunks.push(Buffer.from(frame.data, 'utf8'))
            else if (frame.kind === 'stderr') errChunks.push(Buffer.from(frame.data, 'utf8'))
            else exitCode = frame.exitCode
          } catch {
            // 坏帧忽略（同 host 侧上行帧的纪律：不让一条坏帧断掉整条流）
          }
        }
      })
      response.on('end', () => finish())
      response.on('error', (error) => finish(error))
    })
    const timer = setTimeout(() => {
      timedOut = true
      request.destroy(new Error(`host exec 超时（${String(timeoutMs)}ms）`))
    }, timeoutMs)
    timer.unref?.()
    request.on('error', (error) => {
      if (timedOut) finish()
      else finish(error)
    })
    request.end(body)
  })
}

// ═════════════════════════════ attach（双工 NDJSON） ═════════════════════════════

/** 与控制面 `SandboxStdio` **同形状**（bridge 只认这几个成员） */
export interface HostAttachStdio {
  stream: EventEmitter & { write: (chunk: string | Buffer, callback?: (error?: Error | null) => void) => boolean; destroy: () => void }
  stdout: PassThrough
  stderr: PassThrough
  detach: () => void
}

/**
 * 打开一条到 host 的双工 attach。
 *
 * 上行：bridge 写进 `stream.write(record)` 的是**引擎的 JSONL 字节** ⇒ 这里包成 `{kind:'input',data:<base64>}`；
 * 下行：host 的 `{kind:'data'}` 帧 base64 解回 stdout/stderr，`{kind:'exit'}` 结束两条流并让 stream 发 `end`。
 *
 * ★ lease 每次连接重新生成：host 的 `AttachSessionRegistry` 对**新 lease** 一律准入并顶掉上一代；
 *   若复用固定 lease 而进程重启（token 归零），host 会按 `fencing-stale` 拒绝 —— 那正是 b-4 的判据在起作用。
 */
export async function openHostAttach(input: {
  host: HostTarget
  containerId: string
  signingKey?: string
  now?: number
}): Promise<HostAttachStdio> {
  const signingKey = (input.signingKey ?? config.sandbox.hostSigningKey ?? '').trim()
  if (signingKey === '') throw new HostCallError({ hostId: input.host.hostId, status: 0, reason: 'no-signing-key', message: '未配置 SANDBOX_HOST_SIGNING_KEY' })
  const now = input.now ?? Date.now()
  const { requestId, nonce } = newHostRequestIds(now)
  const leaseId = `cp-${now.toString(36)}-${Math.random().toString(16).slice(2, 12)}`
  const query = new URLSearchParams({
    contractVersion: String(HOST_API_CONTRACT_VERSION),
    containerId: input.containerId,
    leaseId,
    fencingToken: '1',
  })
  const path = `${HOST_API_ROUTES.attach}?${query.toString()}`
  const headers = {
    'content-type': 'application/x-ndjson',
    ...signHostRequest({ secret: signingKey, method: 'POST', path, body: '', hostId: input.host.hostId, now, requestId, nonce }),
  }

  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const emitter = new EventEmitter() as HostAttachStdio['stream']
  let detached = false

  const request = httpRequest(
    { method: 'POST', host: new URL(input.host.hostApiUrl).hostname, port: new URL(input.host.hostApiUrl).port, path, headers },
    (response) => {
      const status = response.statusCode ?? 502
      if (status !== 200) {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          emitter.emit('error', new HostCallError({ hostId: input.host.hostId, status, reason: 'attach-rejected', message: text.slice(0, 300) }))
          stdout.end()
          stderr.end()
          emitter.emit('end')
        })
        return
      }
      let buffer = ''
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => {
        buffer += chunk
        for (;;) {
          const newline = buffer.indexOf('\n')
          if (newline < 0) break
          const line = buffer.slice(0, newline).trim()
          buffer = buffer.slice(newline + 1)
          if (line === '') continue
          let frame: ReturnType<typeof hostAttachFrameSchema.parse>
          try {
            frame = hostAttachFrameSchema.parse(JSON.parse(line))
          } catch {
            continue
          }
          if (frame.kind === 'data') {
            const bytes = Buffer.from(frame.data, 'base64')
            if (frame.stream === 'stderr') stderr.write(bytes)
            else stdout.write(bytes)
          } else if (frame.kind === 'exit') {
            stdout.end()
            stderr.end()
            emitter.emit('end')
          } else if (frame.kind === 'rejected') {
            emitter.emit('error', new HostCallError({ hostId: input.host.hostId, status: 409, reason: frame.reason, message: `host attach 被拒：${frame.reason}` }))
            stdout.end()
            stderr.end()
            emitter.emit('end')
          }
        }
      })
      response.on('end', () => {
        stdout.end()
        stderr.end()
        emitter.emit('end')
      })
      response.on('error', (error) => emitter.emit('error', error))
    },
  )
  request.on('error', (error) => emitter.emit('error', error))

  const write = (chunk: string | Buffer, callback?: (error?: Error | null) => void): boolean => {
    if (detached) {
      callback?.(null)
      return false
    }
    const data = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    const frame = hostAttachInputFrameSchema.parse({ kind: 'input', data: data.toString('base64') })
    try {
      const ok = request.write(`${JSON.stringify(frame)}\n`)
      callback?.(null)
      return ok
    } catch (error) {
      callback?.(error instanceof Error ? error : new Error(String(error)))
      return false
    }
  }
  const destroy = (): void => {
    if (detached) return
    detached = true
    try {
      request.end(`${JSON.stringify(hostAttachInputFrameSchema.parse({ kind: 'cancel', reason: 'client' }))}\n`)
    } catch {
      request.destroy()
    }
    setTimeout(() => request.destroy(), 200).unref?.()
    stdout.end()
    stderr.end()
    emitter.emit('end')
  }
  Object.assign(emitter, { write, destroy })
  return { stream: emitter, stdout, stderr, detach: destroy }
}

/**
 * 由容器 id 反查它**此刻**属于哪台 host（`sandbox.instanceId` 在 host 模式下 = hostId）。
 *
 * ⚠️ 只在 host 模式使用；`legacy` 路径不调它（控制面直连 Docker，不需要反查）。
 */
export async function resolveHostIdForContainer(containerId: string): Promise<string | undefined> {
  const { getPrisma } = await import('../infra/prisma.js')
  const row = await getPrisma().sandbox.findFirst({
    where: { containerId, status: { in: ['CREATING', 'RUNNING'] } },
    orderBy: { createdAt: 'desc' },
    select: { instanceId: true },
  })
  return row?.instanceId
}

/** 诊断：把一次失败转成一行能贴进日志的文本（**不**打印 body / 秘密） */
export function describeHostCallFailure(error: unknown): string {
  if (error instanceof HostCallError) return `${error.reason}（status ${String(error.status)}）：${error.message}`
  return error instanceof Error ? error.message : String(error)
}

/** 供日志 / 回归：当前配置的签名密钥是否可用（**不回显密钥**） */
export function hostSigningKeyConfigured(): boolean {
  return (config.sandbox.hostSigningKey ?? '') !== ''
}

/** 只给回归用：把单个信封头拆出来（避免脚本自己写第二份读取逻辑） */
export function hostEnvelopeOf(headers: Record<string, string | string[] | undefined>): {
  hostId?: string
  timestamp?: string
  nonce?: string
  requestId?: string
  signature?: string
} {
  const pick = (name: string): string | undefined => {
    const value = headers[name]
    return typeof value === 'string' ? value : Array.isArray(value) ? value[0] : undefined
  }
  return {
    hostId: pick(hostSignedEnvelopeFields.hostIdHeader),
    timestamp: pick(hostSignedEnvelopeFields.timestampHeader),
    nonce: pick(hostSignedEnvelopeFields.nonceHeader),
    requestId: pick(hostSignedEnvelopeFields.requestIdHeader),
    signature: pick(hostSignedEnvelopeFields.signatureHeader),
  }
}

/** 供回归 / 排障：读一次 host 列表（失败只 warn 并回空表，与 egress 下发同一口径） */
export async function listHostTargetsSafe(): Promise<HostTarget[]> {
  try {
    return await listHostRegistrations()
  } catch (error) {
    getLogger().warn({ detail: describeHostCallFailure(error) }, '读取 sandbox:host 注册表失败（按无 host 处理）')
    return []
  }
}

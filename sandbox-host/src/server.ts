/**
 * Host API 服务（P1-25b-2；设计稿 §3.3「Host API 硬契约」/ §9「签名 + 重放」）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 本批（b-2）暴露哪些端点 —— 以及哪些**故意不暴露**
 * ─────────────────────────────────────────────────────────────────────
 * | 端点 | b-2 | 说明 |
 * |---|---|---|
 * | `GET /host/health` | ✅ | 就绪度 / 平台 / 版本；**不签名**（探活必须能在密钥下发前工作） |
 * | `GET /host/catalog` | ✅ | 本机扫描出的 catalog 摘要 |
 * | `GET /host/artifacts/list` | ✅ | 本机已安装的 runtime / toolbox / agent |
 * | `POST /host/artifacts/pull` | ✅ | 唯一拉取入口（pull → 验 digest → 物化 → 上报） |
 * | `POST /host/capacity/release` | ✅ | b-3：释放名额 / 取消排队（幂等，回 `{released, freed}`） |
 * | `GET /host/capacity` | ✅ | b-3：名额 + 队列**同源**（`CapacityLedger`） |
 * | `POST /host/containers/create` | ✅ | b-3：幂等 create（label 复用 / 容量排队 / 四维不匹配先删后建） |
 * | `POST /host/containers/start\|stop\|remove` | ✅ | b-3：都幂等（不存在也算成功） |
 * | `GET /host/containers/list` | ✅ | b-3：本机带 label 的容器清单（§8.3 向控制面上报） |
 * | `POST /host/containers/attach` | ✅ | b-4：**双工** NDJSON（上行帧 = 请求体流，下行帧 = 响应体流，见 {@link handleAttach}） |
 * | `POST /host/containers/exec` | ✅ | b-4：流式 stdout/stderr/exit（`docker exec`，非主进程命令） |
 * | `POST /host/egress/policy` | ✅ | b-5：控制面下发策略 → 原子落盘（侧车热重载）+ 回报 `appliedRevision` |
 * | `GET /host/sidecars` | ✅ | b-5：侧车（egress / relay / docker-cli）状态（管理页 / 排障） |
 * | `ALL /api/sandbox/*` | ✅ | b-5：**容器回调中转** → gateway 内部回调入口（附 host 签名，见 `callback/relay.ts`） |
 * | workspace read/write/edit/list/stat/zip/archive/preview/quota | ✅ | d-1：CAS 版本 = 内容哈希；zip/preview 走原始字节响应 |
 * | workspace flush/backup/restore/gc | ✅ | d-2：内容寻址冷备 / 计划上传恢复 / 清理回执 |
 *
 * ★ **501 而不是 404**：路径在 `HOST_API_ROUTES` 里是**契约的一部分**，一个不存在的路径会让控制面
 *   以为"版本不一致"，而 501 明确告诉它"这台 host 还没有这个能力"。
 *
 * ★ 签名中间件只加在**需要它**的端点上（`prepareSignedRoute`），`/host/health` 例外 ——
 *   否则"密钥还没下发"的节点连探活都做不了（而 `bootstrap` 正是要在那种节点上跑）。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

import {
  HOST_API_CONTRACT_VERSION,
  HOST_API_ROUTES,
  classifySandboxCallback,
  hostArtifactGcRequestSchema,
  hostArtifactGcResultSchema,
  hostArtifactListResultSchema,
  hostArtifactPullRequestSchema,
  hostCapacityReleaseResultSchema,
  hostCapacityReleaseSchema,
  hostCapacitySchema,
  hostCatalogResultSchema,
  hostContainerListRequestSchema,
  hostContainerListResultSchema,
  hostAttachFrameSchema,
  hostAttachInputFrameSchema,
  hostAttachOpenQuerySchema,
  hostContainerRefSchema,
  hostCreateRequestIdsMatch,
  hostCreateRequestSchema,
  hostCreateResultSchema,
  hostEgressPolicyResultSchema,
  hostEgressPolicySchema,
  hostExecFrameSchema,
  hostExecRequestSchema,
  hostHealthSchema,
  hostWorkspaceArchiveRequestSchema,
  hostWorkspaceArchiveResultSchema,
  hostWorkspaceBackupRequestSchema,
  hostWorkspaceBackupResultSchema,
  hostWorkspaceFlushRequestSchema,
  hostWorkspaceFlushResultSchema,
  hostWorkspaceGcRequestSchema,
  hostWorkspaceGcResultSchema,
  hostWorkspaceRestoreRequestSchema,
  hostWorkspaceRestoreResultSchema,
  hostWorkspaceEditRequestSchema,
  hostWorkspaceEditResultSchema,
  hostWorkspaceListRequestSchema,
  hostWorkspaceListResultSchema,
  hostWorkspacePathSchema,
  hostWorkspacePreviewRequestSchema,
  hostWorkspaceQuotaRequestSchema,
  hostWorkspaceQuotaSchema,
  hostWorkspaceReadResultSchema,
  hostWorkspaceStatResultSchema,
  hostWorkspaceWriteRequestSchema,
  hostWorkspaceWriteResultSchema,
  hostWorkspaceRootRequestSchema,
  hostWorkspaceRootResultSchema,
  hostWorkspaceWriteBytesRequestSchema,
  hostWorkspaceDeleteRequestSchema,
  hostWorkspaceDeleteResultSchema,
  hostWorkspaceMoveRequestSchema,
  hostWorkspaceMoveResultSchema,
  hostSkillProbeRequestSchema,
  hostSkillProbeResultSchema,
  hostSkillApplyRequestSchema,
  hostSkillApplyResultSchema,
  hostWorkspaceZipRequestSchema,
  HOST_WORKSPACE_RAW_HEADERS,
  readHostEnvelopeHeaders,
  sandboxHostMatchesPlatform,
  type HostArtifactListResult,
  type HostArtifactPullRequest,
  type HostCatalogResult,
  type HostAttachFrame,
  type HostAttachInputFrame,
  type HostHealth,
} from '@doubulea/shared'

import { ArtifactGcError, type ArtifactGc } from './artifacts/gc.js'
import { isDynamicRuntimeVariant } from './artifacts/dynamicRuntimes.js'
import type { ArtifactManager } from './artifacts/manager.js'
import type { BootstrapOutcome } from './bootstrap.js'
import { forwardSandboxCallback } from './callback/relay.js'
import { createCallbackReader, selectCallbackTarget, type CallbackReader } from './callback/targets.js'
import type { EgressPolicyManager } from './egressPolicy.js'
import type { HostConfig } from './config.js'
import { AttachSessionRegistry, openDockerAttach, runDockerExec } from './docker/attach.js'
import type { DockerLifecycle, LifecycleFailure } from './docker/lifecycle.js'
import { ReplayGuard } from './replayGuard.js'
import { verifyHostSignature } from './signing.js'
import type { SidecarManager } from './sidecarManager.js'
import { WorkspaceError, type WorkspaceService } from './workspace/service.js'
import { WorkspacePathError } from './workspace/paths.js'

/** 一条路由的失败响应（`code` 直接进 HTTP 状态） */
export interface HostError {
  status: number
  /** 机器可读的原因（`sandbox-host/src/**` 自用；不扩 `shared#ERROR_CODES`——那不是控制面的错误码域） */
  reason: string
  message: string
  /** 附加数据（b-5：`egress/policy` 被拒时回"当前已应用的 revision"，控制面据此显示滞后而不是失败） */
  data?: Record<string, unknown>
}

export interface HostServerOptions {
  config: HostConfig
  /** 本进程的版本（`/host/health.version`；取 package.json 的 version，缺省 `0.1.0`） */
  version?: string
  /** 制品管理（`/host/artifacts/*`）；缺省 ⇒ 这两个端点回 503（不能拉 = 没就绪） */
  manager?: ArtifactManager
  /** 制品 GC（`POST /host/artifacts/gc`）；缺省 ⇒ 该端点回 501（不是 500：那是"这台不配套"） */
  gc?: ArtifactGc
  /** 当前 bootstrap 的结局（`/host/catalog` / `/host/health` 的 ready / detail 来源） */
  readiness?: () => { ready: boolean; detail: string | undefined; catalog: HostArtifactListResult; manifest?: BootstrapOutcome['manifest'] } | undefined
  /**
   * 容器生命周期（b-3）。缺省 ⇒ `containers/*` 与 `capacity` 回 501（**不是** 500：那会被控制面当成 host 坏了）。
   */
  lifecycle?: DockerLifecycle
  /** 容器数（缺省走 `lifecycle.containerCount()`，没有 lifecycle 时 0） */
  containerCount?: () => number
  /** 磁盘水位（b-5 之前恒 `null`） */
  disk?: () => { usedBytes: number | null; freeBytes: number | null }
  /** egress 策略管理器（`POST /host/egress/policy`）；缺省 ⇒ 该端点回 501 */
  egressPolicy?: EgressPolicyManager
  /** 侧车管理器（`GET /host/sidecars` 与注册值的 `sidecarsRunning`）；缺省 ⇒ 该端点回 501 */
  sidecars?: SidecarManager
  /** workspace 数据面（d-1）；缺省 ⇒ workspace 端点回 501（不是 500） */
  workspace?: WorkspaceService
  /**
   * 回调用的只读 Redis（`sandbox.token:*` / `chat.active:*`）。缺省按 `config.callback.redisUrl ?? redisUrl` 现连；
   * **回归脚本注入内存实现**（不连 Redis）。
   */
  callbackReader?: CallbackReader
  /** 时钟注入（回归脚本用） */
  now?: () => number
  /** 重放窗口（毫秒；缺省 5 分钟） */
  replayWindowMs?: number
  /** attach 的 docker 注入（回归脚本给内存实现；缺省真 `docker attach`） */
  attachTransport?: AttachTransport
  /** `exec` 的默认超时（毫秒；请求体没给 `timeoutMs` 时用它） */
  defaultExecTimeoutMs?: number
  /** 日志（可选；`main.ts` 传 pino，回归脚本不传） */
  log?: (level: 'info' | 'warn', fields: Record<string, unknown>, message: string) => void
  /** exec 结束的回调（观测用；不含 argv 内容 —— 命令里可能有路径） */
  onExecDone?: (info: { containerId: string; argvCount: number; exitCode: number | null; timedOut: boolean; cancelled: string | null }) => void
}

/**
 * 容器令牌头（与 `backend/src/sandbox/spec.ts#SANDBOX_TOKEN_HEADER` 逐字相同 —— host **不 import backend**，
 * 所以这里是一份显式常量；两处都只认这一个头名）。
 */
const SANDBOX_TOKEN_HEADER = 'x-sandbox-token'

/** attach 验签用的"空体"（见 `handle` 里的说明：上行是流，body 不参与签名） */
const EMPTY_BODY = Buffer.alloc(0)

/** NDJSON 流的内容类型（attach 双向、exec 下行都用它） */
const STREAM_CONTENT_TYPE = 'application/x-ndjson; charset=utf-8'

/** exec 的默认墙钟上限（代码常量、不进 env：与 v1 `ARTIFACT_EXEC_TIMEOUT_MS` 同一量级） */
const DEFAULT_EXEC_TIMEOUT_MS = 60_000

/** 上行帧解析（坏行 ⇒ `undefined`；**由调用方决定**是忽略还是断连 —— 本文件忽略） */
function parseInputFrame(line: string): HostAttachInputFrame | undefined {
  let decoded: unknown
  try {
    decoded = JSON.parse(line)
  } catch {
    return undefined
  }
  const parsed = hostAttachInputFrameSchema.safeParse(decoded)
  return parsed.success ? parsed.data : undefined
}

/** 会话表里连接的结构类型（与 `docker/attach.ts#AttachedConnection` 同一形状；这里不 import 是为了不把 docker 类型带进 transport 接口） */
interface AttachedConnectionHandle {
  writeFrame: (frame: { data: string }) => Promise<boolean>
  closeStdin: () => void
  cancel: (reason: string) => void
  destroy: () => void
}

/** 容器存在 / 在跑（attach 的前置判据；`lifecycle` 缺省 ⇒ 当作不存在，回 `rejected{unknown-container}`） */
async function inspectContainer(options: HostServerOptions, containerId: string): Promise<{ exists: boolean; running: boolean; detail?: string }> {
  const lifecycle = options.lifecycle
  if (lifecycle === undefined) return { exists: false, running: false, detail: 'no-lifecycle' }
  return await lifecycle.containerState(containerId)
}

/** 真实现：`docker/attach.ts` 的两个入口（transport 只为注入而生，生产行为一字不差） */
function defaultAttachTransport(options: HostServerOptions): AttachTransport {
  return {
    inspect: (containerId) => inspectContainer(options, containerId),
    openAttach: async (input) =>
      await openDockerAttach({
        containerId: input.containerId,
        inspect: (containerId) => inspectContainer(options, containerId),
        options: {
          ...(options.config.dockerBin === undefined ? {} : { dockerBin: options.config.dockerBin }),
          ...(options.config.attachChunkBytes === undefined ? {} : { chunkBytes: options.config.attachChunkBytes }),
          ...(options.config.attachCancelGraceMs === undefined ? {} : { killGraceMs: options.config.attachCancelGraceMs }),
          onFrame: input.onFrame,
          onClose: input.onClose,
        },
      }),
    exec: (input) =>
      runDockerExec({
        ...input,
        ...(options.config.dockerBin === undefined ? {} : { dockerBin: options.config.dockerBin }),
      }),
  }
}


/**
 * attach / exec 的传输层（**唯一替换点**：回归脚本不连真 docker，生产走 `docker/attach.ts`）。
 *
 * ⚠️ 分开注入而**不是**在 `attach.ts` 里塞测试分支：那里只有"怎么跟 docker 说话"，
 *   而"lease / fencing / 路由 / HTTP 帧"全在本文件 —— 两层各自能被单独核查。
 */
export interface AttachTransport {
  inspect: (containerId: string) => Promise<{ exists: boolean; running: boolean; detail?: string }>
  openAttach: (input: {
    containerId: string
    onFrame: (frame: HostAttachFrame) => void
    onClose: (info: { exitCode: number | null; signal: string | null; cancelled: string | null; error: string | null }) => void
  }) => Promise<
    | { ok: true; connection: { writeFrame: (frame: { data: string }) => Promise<boolean>; closeStdin: () => void; cancel: (reason: string) => void; destroy: () => void } }
    | { ok: false; reason: 'unknown-container' | 'stopped' | 'docker-unavailable' | 'docker-failed'; detail: string }
  >
  exec: (input: Parameters<typeof runDockerExec>[0]) => ReturnType<typeof runDockerExec>
}

/** 处理结果（**统一信封**：`{ ok: true, data }` / `{ ok: false, error }`） */
export type HostRouteResult =
  | { ok: true; data: unknown; status?: number }
  | { ok: true; raw: { body: Buffer; contentType: string; headers?: Record<string, string> } }
  | { ok: false; error: HostError }

export interface HostServer {
  readonly server: Server
  listen(): Promise<{ host: string; port: number }>
  close(): Promise<void>
  /** 当前活着的 attach 连接数（健康检查 / 回归断言） */
  attachCount(): number
}

/**
 * 起服务（**唯一的 `listen` 入口**；`main.ts` 与回归脚本都走它）。
 *
 * 路由表从 `HOST_API_ROUTES` 取，**不在这里手写第二个路径字符串** ——
 * 契约改了一个路径，这里自动跟着改（否则 host 与契约悄悄分叉）。
 */
export function createHostServer(options: HostServerOptions): HostServer {
  const now = options.now ?? Date.now
  const replayGuard = new ReplayGuard({ now, ...(options.replayWindowMs === undefined ? {} : { windowMs: options.replayWindowMs }) })
  const version = options.version ?? '0.1.0'
  const sessions = new AttachSessionRegistry()
  /** attach / exec 是否可用：没有 lifecycle（或注入了 transport）就视为可用 —— 它们不依赖容量账本 */
  const attachAvailable = options.attachTransport !== undefined || options.lifecycle !== undefined
  const transport: AttachTransport = options.attachTransport ?? defaultAttachTransport(options)

  // ── 回调的 Redis（**只读两把键**：`sandbox.token:*` 与 `chat.active:*`；见 `conversationIdOf`）─────────
  const callbackRedisUrl = options.config.callback.redisUrl ?? options.config.redisUrl
  const callbackReader = options.callbackReader ?? (callbackRedisUrl === undefined ? undefined : createCallbackReader({ redisUrl: callbackRedisUrl }))

  /** 容器令牌 → 会话 id（读不到 ⇒ `undefined`：回调照转，只是不走粘性） */
  async function conversationIdOf(raw: string | string[] | undefined): Promise<string | undefined> {
    const token = Array.isArray(raw) ? raw[0] : raw
    if (token === undefined || token.trim() === '' || callbackReader === undefined) return undefined
    try {
      const conversationId = await callbackReader.tokenConversationId(token.trim())
      return conversationId === null || conversationId.trim() === '' ? undefined : conversationId.trim()
    } catch {
      return undefined
    }
  }

  /** 这一跳要送给哪台控制面（`callback/targets.ts`：确认类按 `chat.active.controlPlaneId`，其余默认） */
  async function selectBaseUrl(input: { method: string; pathname: string; conversationId: string | undefined }): Promise<string | undefined> {
    const target = await selectCallbackTarget({
      method: input.method,
      pathname: input.pathname,
      defaultUrl: options.config.callback.url,
      map: options.config.callback.controlPlanes,
      conversationId: input.conversationId,
      ...(callbackReader === undefined ? {} : { readActive: (id: string) => callbackReader.readChatActive(id) }),
    })
    if (target !== undefined && target.reason !== 'default' && target.reason !== 'sticky') {
      options.log?.('warn', { event: `callback-${target.reason}`, conversationId: input.conversationId, path: input.pathname }, '确认类回调没有可粘的控制面 —— 走默认地址')
    }
    return target?.url
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      // 流式端点（attach / exec）的响应头**在那之前就发出了** —— 再 `writeHead` 会 `ERR_HTTP_HEADERS_SENT`
      // （而这个 throw 又落回这里，形成"错误处理再崩一次"）。流一旦开了，只能把它**收掉**。
      if (res.headersSent) {
        try {
          res.end()
        } catch {
          // 已经断了
        }
        return
      }
      if (error instanceof RequestBodyTooLarge) {
        send(res, 413, { ok: false, error: { status: 413, reason: 'body-too-large', message: `请求体超过上限（${String(error.limit)} 字节）` } })
        return
      }
      send(res, 500, { ok: false, error: { status: 500, reason: 'internal', message: error instanceof Error ? error.message : String(error) } })
    })
  })

  /**
   * ⚠️ **必须关掉 `requestTimeout`**（Node 18+ 默认 300000ms）：attach 的请求体是**长连接上行流**
   * （一轮生成可能跑几十分钟、几十次工具调用），5 分钟时 Node 会按"请求体还没收完"把流 abort 掉。
   * 症状（2026-12-09 实测）：`.dev-logs/backend.log` 在整 5 分钟后出现 `引擎桥断开：引擎已退出
   * （连接出错：aborted）`，容器本身还 running（StdinOnce=false 已修），但这一轮直接报
   * `UPSTREAM_ERROR` —— 看起来就是"跑着跑着就断"。
   *
   * `0` = 关闭这个总时限；`headersTimeout` / `keepAliveTimeout` 保持默认（它们只约束建连，
   * 与本问题无关）。若将来要防恶意长请求，改成大于最长一轮的有限值，别恢复默认 300s。
   */
  server.requestTimeout = 0

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${options.config.advertiseHost}`)
    const pathname = url.pathname
    currentUrl = `${pathname}${url.search}`
    const method = (req.method ?? 'GET').toUpperCase()
    const routeKey = `${method} ${pathname}`

    // ── 容器回调中转（b-5）：**容器发给 host listener 的 `/api/sandbox/*`** ─────────────────────
    //    ⚠️ 这一族的客户端是**容器里的扩展**（`x-sandbox-token`），不是控制面 —— 所以它们
    //    **不走 host 的签名信封**（容器没有、也不该有 host 密钥），鉴权在控制面（token）那一步。
    //    这不是扩大暴露面：能打到 host listener 的东西本来就在同一个沙箱网里（与 v1 的 listener 同族），
    //    而 host 只**转发**白名单路径（`shared#classifySandboxCallback`），从不自己判定谁能调什么。
    if (classifySandboxCallback(method, pathname).kind !== 'reject') {
      const body = await readBody(req)
      // 确认类回调要按 `chat.active.controlPlaneId` 选控制面 ⇒ 先解出会话（`x-sandbox-token` ⇒ Redis）
      const conversationId = await conversationIdOf(req.headers[SANDBOX_TOKEN_HEADER])
      const rejection = await forwardSandboxCallback(
        {
          baseUrl: selectBaseUrl,
          hostId: options.config.hostId,
          signingKey: options.config.signingKeyPem,
          timeoutMs: options.config.callback.timeoutMs,
          now,
        },
        { method, url: `${pathname}${url.search}`, headers: req.headers, body, res, conversationId },
      )
      if (rejection !== undefined) send(res, rejection.status, { ok: false, error: rejection })
      return
    }

    // ── 流式端点（b-4）：**它们不是"读请求体 → 回 JSON"**，所以先于统一信封的分发 ──────────
    //    ⚠️ 签名仍然走同一套（查询串进规范化串 ⇒ attach 的 lease/fencing 不能被中间人改）；
    //    区别只在"请求体是上行流、响应体是下行流"。
    //    ⚠️ attach 的请求体**就是上行流**，不能先 `readBody`（那会等到控制面把整轮输入都写完才动手）。
    //       签名信封不覆盖 body（`readBody` 还没读），所以规范化串里用**空体哈希** —— 两侧同一套
    //       `canonicalHostRequest`，控制面签 attach 时也传 `body: ''`。
    if (routeKey === `POST ${HOST_API_ROUTES.attach}`) {
      const rejearly = verifyEnvelope({ req, body: EMPTY_BODY, method, path: `${pathname}${url.search}` })
      if (rejearly !== undefined) {
        send(res, rejearly.status, { ok: false, error: rejearly })
        return
      }
      await handleAttach({ req, res, url })
      return
    }
    if (routeKey === `POST ${HOST_API_ROUTES.exec}`) {
      const body = await readBody(req)
      const rejection = verifyEnvelope({ req, body, method, path: `${pathname}${url.search}` })
      if (rejection !== undefined) {
        send(res, rejection.status, { ok: false, error: rejection })
        return
      }
      await handleExec({ body, res })
      return
    }

    // ── 签名（`/host/health` 例外：探活要能在密钥下发前工作） ────────────────
    const body = await readBody(req, pathname.startsWith('/host/workspace/') || pathname.startsWith('/host/skills/') ? options.config.workspace.bodyMaxBytes : undefined)
    // ⚠️ 只有 **health** 免签名（探活要能在密钥下发前工作）；其余路径（含 501 的占位端点）一律要信封——
    //    否则"未实现的端点"就成了一个**不需要密钥**的信息面（谁都能探出这台 host 的批次）。
    if (pathname !== HOST_API_ROUTES.health) {
      const rejected = verifyEnvelope({ req, body, method, path: `${pathname}${url.search}` })
      if (rejected !== undefined) {
        send(res, rejected.status, { ok: false, error: rejected })
        return
      }
    }

    const outcome = await dispatch({ routeKey, body })
    if (outcome.ok && 'raw' in outcome) {
      sendBytes(res, 200, outcome.raw)
      return
    }
    send(res, outcome.ok ? (outcome.status ?? 200) : outcome.error.status, outcome.ok ? { ok: true, data: outcome.data } : { ok: false, error: outcome.error })
  }

  function verifyEnvelope(input: { req: IncomingMessage; body: Buffer; method: string; path: string }): HostError | undefined {
    const config = options.config
    if (config.signingKeyPem === undefined) {
      return { status: 403, reason: 'no-signing-key', message: '本 host 没有签名密钥：拒绝一切签名 API（只能探活 / 等密钥下发）' }
    }
    const headers = readHostEnvelopeHeaders({ ...input.req.headers })
    if (headers.hostId === undefined || headers.timestamp === undefined || headers.nonce === undefined || headers.requestId === undefined) {
      return { status: 401, reason: 'missing-envelope', message: '缺 x-host-id / x-host-timestamp / x-host-nonce / x-host-request-id' }
    }
    if (headers.hostId !== config.hostId) {
      return { status: 401, reason: 'host-id-mismatch', message: `信封里的 hostId=${headers.hostId} 不是本机（${config.hostId}）` }
    }
    const verdict = verifyHostSignature({
      secret: config.signingKeyPem,
      signature: headers.signature,
      request: { method: input.method, path: input.path, timestamp: headers.timestamp, nonce: headers.nonce, requestId: headers.requestId, body: input.body },
    })
    if (!verdict.ok) return { status: 401, reason: verdict.reason, message: `验签失败：${verdict.reason}` }
    // ⚠️ 重放判定**必须在验签之后**（否则伪造签名可以灌满 nonce 表 —— 见 replayGuard.ts 的注释）
    const replay = replayGuard.check({ nonce: headers.nonce, timestamp: headers.timestamp })
    if (!replay.ok) return { status: 409, reason: replay.reason, message: `拒绝重放：${replay.reason}` }
    return undefined
  }

  async function dispatch(input: { routeKey: string; body: Buffer }): Promise<HostRouteResult> {
    const { routeKey, body } = input

    // ⚠️ 每个分支都 `await`：直接 `return promise` 会让 `handle` 的 try/catch（`dispatch` 的异常）落空 ——
    //    promise 在 `send` 之后才 reject 时，异常会变成 unhandledRejection，响应已经发出去了。
    if (routeKey === `GET ${HOST_API_ROUTES.health}`) {
      return { ok: true, data: health() }
    }
    if (routeKey === `GET ${HOST_API_ROUTES.catalog}`) {
      return catalog()
    }
    if (routeKey === `GET ${HOST_API_ROUTES.artifactList}`) {
      return artifactList()
    }
    if (routeKey === `POST ${HOST_API_ROUTES.artifactPull}`) {
      return await pullArtifact(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.artifactGc}`) {
      return await gcArtifacts(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.capacityRelease}`) {
      return releaseCapacity(body)
    }
    if (routeKey === `GET ${HOST_API_ROUTES.capacity}`) {
      return capacity()
    }
    if (routeKey === `POST ${HOST_API_ROUTES.egressPolicy}`) {
      return applyEgressPolicy(body)
    }
    if (routeKey === `GET ${HOST_API_ROUTES.sidecars}`) {
      return await sidecarStatus()
    }
    if (routeKey === `POST ${HOST_API_ROUTES.workspaceRoot}`) {
      return await workspaceRoot(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.workspaceRead}`) {
      return await workspaceRead(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.workspaceWrite}`) {
      return await workspaceWrite(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.workspaceWriteBytes}`) {
      return await workspaceWriteBytes(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.workspaceDelete}`) {
      return await workspaceDelete(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.workspaceMove}`) {
      return await workspaceMove(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.workspaceEdit}`) {
      return await workspaceEdit(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.workspaceList}`) {
      return await workspaceList(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.workspaceStat}`) {
      return await workspaceStat(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.workspaceZip}`) {
      return await workspaceZip(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.workspaceArchive}`) {
      return await workspaceArchive(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.workspacePreview}`) {
      return await workspacePreview(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.workspaceQuota}`) {
      return await workspaceQuota(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.workspaceFlush}`) {
      return await workspaceFlush(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.workspaceBackup}`) {
      return await workspaceBackup(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.workspaceRestore}`) {
      return await workspaceRestore(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.workspaceGc}`) {
      return await workspaceGc(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.skillsProbe}`) {
      return await skillProbe(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.skillsApply}`) {
      return await skillApply(body)
    }
    if (routeKey === `GET ${HOST_API_ROUTES.listContainers}`) {
      return await listContainers()
    }
    if (routeKey === `POST ${HOST_API_ROUTES.createContainer}`) {
      return await createContainer(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.startContainer}`) {
      return await startContainer(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.stopContainer}`) {
      return await stopContainer(body)
    }
    if (routeKey === `POST ${HOST_API_ROUTES.removeContainer}`) {
      return await removeContainer(body)
    }
    if (routeKey.startsWith('POST ') || routeKey.startsWith('GET ') || routeKey.startsWith('DELETE ')) {
      const path = routeKey.slice(routeKey.indexOf(' ') + 1)
      if (KNOWN_ROUTE_PATHS.has(path)) {
        return notImplemented(routeKey)
      }
    }
    return { ok: false, error: { status: 404, reason: 'not-found', message: `没有这条路径：${routeKey}` } }
  }

  /**
   * `POST /host/egress/policy`（§9）：控制面下发 → 原子落盘 → 回报 `appliedRevision`。
   *
   * ⚠️ **`ready=false` 的 host 也要收策略**（§3.3 冷启动第 2 步：egress 还没起来就得先有策略），
   *   所以这里**不看** `readiness()`。revision 倒退 ⇒ 不覆盖（见 `egressPolicy.ts`）。
   */
  function applyEgressPolicy(body: Buffer): HostRouteResult {
    const manager = options.egressPolicy
    if (manager === undefined) return notImplemented(`POST ${HOST_API_ROUTES.egressPolicy}`)
    const parsed = parseBody(body, hostEgressPolicySchema)
    if (!parsed.ok) return parsed.result
    const applied = manager.apply(parsed.value)
    if (!applied.ok) {
      // 形状已在上面过过 schema，这里只剩"revision 倒退"与"写盘失败"两种
      const status = applied.reason === 'stale-revision' ? 409 : 500
      return { ok: false, error: { status, reason: applied.reason ?? 'apply-failed', message: applied.detail ?? '策略未应用', data: { appliedRevision: applied.appliedRevision } } }
    }
    return { ok: true, data: hostEgressPolicyResultSchema.parse({ contractVersion: HOST_API_CONTRACT_VERSION, appliedRevision: applied.appliedRevision }) }
  }

  /** `GET /host/sidecars`（b-5）：egress 由 host 起停、relay / docker-cli 只如实上报 */
  async function sidecarStatus(): Promise<HostRouteResult> {
    const manager = options.sidecars
    if (manager === undefined) return notImplemented(`GET ${HOST_API_ROUTES.sidecars}`)
    const infra = options.readiness?.()?.manifest?.infra
    if (infra === undefined) {
      return { ok: false, error: { status: 503, reason: 'manifest-unavailable', message: '没有 manifest ⇒ 不知道侧车该是什么 digest' } }
    }
    const probe = await manager.probeUnmanaged()
    const managed = probe.actions
    const running = await manager.running()
    // egress 行用**它自己的**状态（不受 relay / docker-cli 影响 —— 那两项由 running() 一并聚合）
    const egressState = await manager.egressStatus()
    const egressDigest = infra.egress
    const sidecars = [
      {
        artifact: 'egress' as const,
        managed: true,
        status: egressState.status,
        digest: egressDigest,
        ...(egressState.detail === undefined ? {} : { detail: egressState.detail }),
      },
      ...managed.map((item) => ({
        artifact: item.artifact,
        managed: false,
        // 用**容器运行态**（不是"镜像在不在"）：镜像在磁盘上但容器 Exited ⇒ `stopped`，不能报 `running`
        status: (item.state ?? 'missing') as 'running' | 'stopped' | 'missing',
        digest: infra[item.artifact as 'relay' | 'dockerCli'],
        detail: item.detail,
      })),
    ]
    return {
      ok: true,
      data: {
        contractVersion: HOST_API_CONTRACT_VERSION,
        sidecars,
        sidecarsRunning: running.sidecarsRunning,
      },
    }
  }

  // ═════════════════════════════ workspace（d-1） ═════════════════════════════

  /** workspace 端点统一前置：没配服务 ⇒ 501；业务失败 ⇒ 明确状态码 + reason（不是 500） */
  async function withWorkspace(routeKey: string, fn: (service: WorkspaceService) => Promise<HostRouteResult>): Promise<HostRouteResult> {
    const service = options.workspace
    if (service === undefined) return notImplemented(routeKey)
    try {
      return await fn(service)
    } catch (error) {
      return fromWorkspaceFailure(error)
    }
  }

  function fromWorkspaceFailure(error: unknown): HostRouteResult {
    if (error instanceof WorkspaceError || error instanceof WorkspacePathError) {
      return {
        ok: false,
        error: {
          status: error.status,
          reason: error.reason,
          message: error.message,
          ...('data' in error && error.data !== undefined ? { data: error.data } : {}),
        },
      }
    }
    throw error
  }

  async function workspaceRoot(body: Buffer): Promise<HostRouteResult> {
    return await withWorkspace(`POST ${HOST_API_ROUTES.workspaceRoot}`, async (service) => {
      const parsed = parseBody(body, hostWorkspaceRootRequestSchema)
      if (!parsed.ok) return parsed.result
      const data = await service.rootInfo({ conversationId: parsed.value.conversationId, kind: parsed.value.kind })
      return { ok: true, data: hostWorkspaceRootResultSchema.parse(data) }
    })
  }

  async function workspaceWriteBytes(body: Buffer): Promise<HostRouteResult> {
    return await withWorkspace(`POST ${HOST_API_ROUTES.workspaceWriteBytes}`, async (service) => {
      const parsed = parseBody(body, hostWorkspaceWriteBytesRequestSchema)
      if (!parsed.ok) return parsed.result
      const data = await service.writeBytes({
        conversationId: parsed.value.conversationId,
        path: parsed.value.path,
        contentBase64: parsed.value.contentBase64,
        baseVersion: parsed.value.baseVersion,
        overwrite: parsed.value.overwrite,
      })
      return { ok: true, data: hostWorkspaceWriteResultSchema.parse(data) }
    })
  }

  async function workspaceDelete(body: Buffer): Promise<HostRouteResult> {
    return await withWorkspace(`POST ${HOST_API_ROUTES.workspaceDelete}`, async (service) => {
      const parsed = parseBody(body, hostWorkspaceDeleteRequestSchema)
      if (!parsed.ok) return parsed.result
      const data = await service.remove({
        conversationId: parsed.value.conversationId,
        path: parsed.value.path,
        recursive: parsed.value.recursive,
      })
      return { ok: true, data: hostWorkspaceDeleteResultSchema.parse(data) }
    })
  }

  async function workspaceMove(body: Buffer): Promise<HostRouteResult> {
    return await withWorkspace(`POST ${HOST_API_ROUTES.workspaceMove}`, async (service) => {
      const parsed = parseBody(body, hostWorkspaceMoveRequestSchema)
      if (!parsed.ok) return parsed.result
      const data = await service.move({
        conversationId: parsed.value.conversationId,
        from: parsed.value.from,
        to: parsed.value.to,
      })
      return { ok: true, data: hostWorkspaceMoveResultSchema.parse(data) }
    })
  }

  async function skillProbe(body: Buffer): Promise<HostRouteResult> {
    return await withWorkspace(`POST ${HOST_API_ROUTES.skillsProbe}`, async (service) => {
      const parsed = parseBody(body, hostSkillProbeRequestSchema)
      if (!parsed.ok) return parsed.result
      const data = await service.skillProbe({
        conversationId: parsed.value.conversationId,
        paths: parsed.value.paths,
        includeManifest: parsed.value.includeManifest,
        listPaths: parsed.value.listPaths,
      })
      return { ok: true, data: hostSkillProbeResultSchema.parse(data) }
    })
  }

  async function skillApply(body: Buffer): Promise<HostRouteResult> {
    return await withWorkspace(`POST ${HOST_API_ROUTES.skillsApply}`, async (service) => {
      const parsed = parseBody(body, hostSkillApplyRequestSchema)
      if (!parsed.ok) return parsed.result
      const data = await service.skillApply({
        conversationId: parsed.value.conversationId,
        operations: parsed.value.operations,
      })
      return { ok: true, data: hostSkillApplyResultSchema.parse(data) }
    })
  }

  async function workspaceRead(body: Buffer): Promise<HostRouteResult> {
    return await withWorkspace(`POST ${HOST_API_ROUTES.workspaceRead}`, async (service) => {
      const parsed = parseBody(body, hostWorkspacePathSchema)
      if (!parsed.ok) return parsed.result
      const data = await service.read({ conversationId: parsed.value.conversationId, path: parsed.value.path })
      return { ok: true, data: hostWorkspaceReadResultSchema.parse(data) }
    })
  }

  async function workspaceWrite(body: Buffer): Promise<HostRouteResult> {
    return await withWorkspace(`POST ${HOST_API_ROUTES.workspaceWrite}`, async (service) => {
      const parsed = parseBody(body, hostWorkspaceWriteRequestSchema)
      if (!parsed.ok) return parsed.result
      const data = await service.write({
        conversationId: parsed.value.conversationId,
        path: parsed.value.path,
        content: parsed.value.content,
        baseVersion: parsed.value.baseVersion,
      })
      return { ok: true, data: hostWorkspaceWriteResultSchema.parse(data) }
    })
  }

  async function workspaceEdit(body: Buffer): Promise<HostRouteResult> {
    return await withWorkspace(`POST ${HOST_API_ROUTES.workspaceEdit}`, async (service) => {
      const parsed = parseBody(body, hostWorkspaceEditRequestSchema)
      if (!parsed.ok) return parsed.result
      const data = await service.edit({
        conversationId: parsed.value.conversationId,
        path: parsed.value.path,
        baseVersion: parsed.value.baseVersion,
        edits: parsed.value.edits,
      })
      return { ok: true, data: hostWorkspaceEditResultSchema.parse(data) }
    })
  }

  async function workspaceList(body: Buffer): Promise<HostRouteResult> {
    return await withWorkspace(`POST ${HOST_API_ROUTES.workspaceList}`, async (service) => {
      const parsed = parseBody(body, hostWorkspaceListRequestSchema)
      if (!parsed.ok) return parsed.result
      const data = await service.list({
        conversationId: parsed.value.conversationId,
        path: parsed.value.path,
        recursive: parsed.value.recursive,
        includeVersions: parsed.value.includeVersions,
        maxEntries: parsed.value.maxEntries,
      })
      return { ok: true, data: hostWorkspaceListResultSchema.parse({ contractVersion: HOST_API_CONTRACT_VERSION, ...data }) }
    })
  }

  async function workspaceStat(body: Buffer): Promise<HostRouteResult> {
    return await withWorkspace(`POST ${HOST_API_ROUTES.workspaceStat}`, async (service) => {
      const parsed = parseBody(body, hostWorkspacePathSchema)
      if (!parsed.ok) return parsed.result
      const data = await service.stat({ conversationId: parsed.value.conversationId, path: parsed.value.path })
      return { ok: true, data: hostWorkspaceStatResultSchema.parse(data) }
    })
  }

  async function workspaceZip(body: Buffer): Promise<HostRouteResult> {
    return await withWorkspace(`POST ${HOST_API_ROUTES.workspaceZip}`, async (service) => {
      const parsed = parseBody(body, hostWorkspaceZipRequestSchema)
      if (!parsed.ok) return parsed.result
      const zipped = await service.zip({ conversationId: parsed.value.conversationId, path: parsed.value.path })
      return {
        ok: true,
        raw: {
          body: zipped.body,
          contentType: 'application/zip',
          headers: {
            [HOST_WORKSPACE_RAW_HEADERS.fileName]: encodeURIComponent(zipped.fileName),
            [HOST_WORKSPACE_RAW_HEADERS.entries]: String(zipped.entries),
          },
        },
      }
    })
  }

  async function workspaceArchive(body: Buffer): Promise<HostRouteResult> {
    return await withWorkspace(`POST ${HOST_API_ROUTES.workspaceArchive}`, async (service) => {
      const parsed = parseBody(body, hostWorkspaceArchiveRequestSchema)
      if (!parsed.ok) return parsed.result
      const data = await service.archive({ conversationId: parsed.value.conversationId, path: parsed.value.path })
      return { ok: true, data: hostWorkspaceArchiveResultSchema.parse(data) }
    })
  }

  async function workspacePreview(body: Buffer): Promise<HostRouteResult> {
    return await withWorkspace(`POST ${HOST_API_ROUTES.workspacePreview}`, async (service) => {
      const parsed = parseBody(body, hostWorkspacePreviewRequestSchema)
      if (!parsed.ok) return parsed.result
      const preview = await service.preview({
        conversationId: parsed.value.conversationId,
        path: parsed.value.path,
        hash: parsed.value.hash,
      })
      return {
        ok: true,
        raw: {
          body: preview.body,
          contentType: preview.contentType,
          headers: {
            [HOST_WORKSPACE_RAW_HEADERS.version]: preview.version,
            [HOST_WORKSPACE_RAW_HEADERS.binary]: preview.binary ? 'true' : 'false',
            [HOST_WORKSPACE_RAW_HEADERS.size]: String(preview.size),
          },
        },
      }
    })
  }

  async function workspaceFlush(body: Buffer): Promise<HostRouteResult> {
    return await withWorkspace(`POST ${HOST_API_ROUTES.workspaceFlush}`, async (service) => {
      const parsed = parseBody(body, hostWorkspaceFlushRequestSchema)
      if (!parsed.ok) return parsed.result
      const data = await service.flush(parsed.value)
      return { ok: true, data: hostWorkspaceFlushResultSchema.parse(data) }
    })
  }

  async function workspaceBackup(body: Buffer): Promise<HostRouteResult> {
    return await withWorkspace(`POST ${HOST_API_ROUTES.workspaceBackup}`, async (service) => {
      const parsed = parseBody(body, hostWorkspaceBackupRequestSchema)
      if (!parsed.ok) return parsed.result
      return { ok: true, data: hostWorkspaceBackupResultSchema.parse(await service.backupPlan(parsed.value)) }
    })
  }

  async function workspaceRestore(body: Buffer): Promise<HostRouteResult> {
    return await withWorkspace(`POST ${HOST_API_ROUTES.workspaceRestore}`, async (service) => {
      const parsed = parseBody(body, hostWorkspaceRestoreRequestSchema)
      if (!parsed.ok) return parsed.result
      return { ok: true, data: hostWorkspaceRestoreResultSchema.parse(await service.restorePlan(parsed.value)) }
    })
  }

  async function workspaceGc(body: Buffer): Promise<HostRouteResult> {
    return await withWorkspace(`POST ${HOST_API_ROUTES.workspaceGc}`, async (service) => {
      const parsed = parseBody(body, hostWorkspaceGcRequestSchema)
      if (!parsed.ok) return parsed.result
      return { ok: true, data: hostWorkspaceGcResultSchema.parse(await service.collectGc(parsed.value.conversations)) }
    })
  }

  async function workspaceQuota(body: Buffer): Promise<HostRouteResult> {
    return await withWorkspace(`POST ${HOST_API_ROUTES.workspaceQuota}`, async (service) => {
      const parsed = parseBody(body, hostWorkspaceQuotaRequestSchema)
      if (!parsed.ok) return parsed.result
      const data = await service.quota({ conversationId: parsed.value.conversationId })
      return { ok: true, data: hostWorkspaceQuotaSchema.parse(data) }
    })
  }

  function health(): HostHealth {
    const ready = options.readiness?.()
    const disk = options.disk?.() ?? { usedBytes: null, freeBytes: null }
    // ⚠️ 走 schema：`detail` 的 200 字符上限、`hostId` 的形状都在 shared 里定义（单一来源）
    // b-5：`egressRevision` 是**附加字段**（schema 是 passthrough ⇒ 老控制面忽略它）
    return hostHealthSchema.parse({
      contractVersion: HOST_API_CONTRACT_VERSION,
      hostId: options.config.hostId,
      version,
      ready: ready?.ready ?? false,
      ...(ready?.detail === undefined ? {} : { detail: ready.detail }),
      hostPlatform: options.config.hostPlatform,
      diskUsedBytes: disk.usedBytes,
      diskFreeBytes: disk.freeBytes,
      containerCount: options.containerCount?.() ?? options.lifecycle?.containerCount() ?? 0,
      egressRevision: options.egressPolicy?.appliedRevision() ?? null,
    })
  }

  function catalog(): HostRouteResult {
    const ready = options.readiness?.()
    const manifest = ready?.manifest
    const releaseBuckets = manifest === undefined
      ? []
      : Object.entries(manifest.runtimes).map(([variant, digest]) => ({
          variant,
          baseDigest: manifest.sandbox.base.digest,
          builderProfileDigest: 'release',
          digest,
        }))
    // 动态 runtime 的桶（非 manifest 变体）：host 侧登记过、且确实拉取成功的那些。
    const dynamicBuckets =
      manifest === undefined
        ? []
        : (options.manager?.dynamicRuntimeEntries() ?? [])
            .filter((entry) => manifest.runtimes[entry.variant] === undefined)
            .map((entry) => ({
              variant: entry.variant,
              baseDigest: entry.baseDigest,
              builderProfileDigest: entry.builderProfileDigest,
              digest: entry.digest,
            }))
    const result: HostCatalogResult = {
      contractVersion: HOST_API_CONTRACT_VERSION,
      hostPlatform: options.config.hostPlatform,
      supportedPlatforms: manifest === undefined ? [options.config.hostPlatform] : manifest.platforms.filter((platform) => sandboxHostMatchesPlatform([platform], options.config.hostPlatform)),
      builderProfiles: manifest === undefined ? [] : ['release'],
      buckets: [...releaseBuckets, ...dynamicBuckets],
    }
    // 空数组 ⇒ schema 的 `.min(1)` 会拒绝；本机平台至少要有一项（否则连"我是什么平台"都答不出来）
    if (result.supportedPlatforms.length === 0) result.supportedPlatforms = [options.config.hostPlatform]
    return { ok: true, data: hostCatalogResultSchema.parse(result) }
  }

  function artifactList(): HostRouteResult {
    if (options.manager === undefined) return { ok: false, error: { status: 503, reason: 'artifact-manager-unavailable', message: '本 host 还没有 manifest（bootstrap 未完成）' } }
    return { ok: true, data: hostArtifactListResultSchema.parse(options.manager.list()) }
  }

  async function pullArtifact(body: Buffer): Promise<HostRouteResult> {
    const manager = options.manager
    if (manager === undefined) return { ok: false, error: { status: 503, reason: 'artifact-manager-unavailable', message: '本 host 还没有 manifest（bootstrap 未完成）' } }

    let decoded: unknown
    try {
      decoded = JSON.parse(body.toString('utf8'))
    } catch {
      return { ok: false, error: { status: 400, reason: 'invalid-json', message: '请求体不是 JSON' } }
    }
    const parsed = hostArtifactPullRequestSchema.safeParse(decoded)
    if (!parsed.success) {
      return {
        ok: false,
        error: { status: 400, reason: 'invalid-request', message: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ') },
      }
    }
    const request: HostArtifactPullRequest = parsed.data
    const manifest = options.readiness?.()?.manifest
    // ★ manifest 基线只接受**已登记**的 digest；**动态 runtime**（非 manifest 变体）由控制面签名
    //   请求携带 digest/base 登记（`sandbox_runtimes` 不回写 manifest，见设计稿 §5.2）。
    //    仓库仍由 host 按自己的白名单前缀推断，不采纳请求体里的 `repo`。
    const expected = manager.digestFor(request.artifact.kind, request.artifact.variant)
    let dynamicBaseDigest: string | undefined
    if (expected === undefined) {
      const variant = request.artifact.variant
      if (request.artifact.kind !== 'runtime' || variant === undefined || !isDynamicRuntimeVariant(variant)) {
        return { ok: false, error: { status: 400, reason: 'unknown-artifact', message: `${request.artifact.kind}${variant === undefined ? '' : `/${variant}`} 没有登记在 manifest 里，也不是合法的动态 runtime 变体` } }
      }
      const manifestBase = manifest?.sandbox.base.digest
      if (request.artifact.baseDigest !== undefined && manifestBase !== undefined && request.artifact.baseDigest !== manifestBase) {
        return {
          ok: false,
          error: { status: 409, reason: 'base-mismatch', message: `动态 runtime 的 base ${request.artifact.baseDigest} 与本机 manifest 的 ${manifestBase} 不一致（旧 base 的运行时不能装到新 base）` },
        }
      }
      dynamicBaseDigest = request.artifact.baseDigest ?? manifestBase
      if (dynamicBaseDigest === undefined) {
        return { ok: false, error: { status: 400, reason: 'invalid-request', message: '动态 runtime 拉取必须带 baseDigest（或本机已有 manifest）' } }
      }
      if (manager.repoFor('runtime', variant) === undefined) {
        return { ok: false, error: { status: 400, reason: 'unknown-artifact', message: `runtime/${variant} 没有可用仓库（manifest.build.repos 缺 runtime）` } }
      }
    } else if (expected !== request.artifact.digest) {
      return {
        ok: false,
        error: { status: 409, reason: 'digest-not-in-manifest', message: `manifest 里 ${request.artifact.kind} 的 digest 是 ${expected}，请求的是 ${request.artifact.digest}` },
      }
    }
    // ⚠️ 仓库名由 host 按**自己的**白名单推断（`manager.repoFor` ⇒ `manifest.build.repos` / 前缀），
    //    **不采纳**请求体里的 `repo`：否则控制面（或拿到控制面密钥的东西）能指定任意仓库，
    //    而 host 的 registry 只读凭据覆盖的正是"制品仓库前缀"（§9「凭据分离」）。
    const pulled = await manager.install({
      kind: request.artifact.kind,
      digest: request.artifact.digest,
      ...(request.artifact.variant === undefined ? {} : { variant: request.artifact.variant }),
    })
    if (pulled.state === 'ready' && dynamicBaseDigest !== undefined && request.artifact.variant !== undefined) {
      manager.registerDynamicRuntime({
        variant: request.artifact.variant,
        digest: request.artifact.digest,
        baseDigest: dynamicBaseDigest,
        builderProfileDigest: request.artifact.builderProfileDigest ?? 'dynamic',
      })
    }
    return {
      ok: true,
      status: pulled.state === 'ready' ? 200 : 502,
      data: {
        contractVersion: HOST_API_CONTRACT_VERSION,
        state: pulled.state,
        kind: pulled.kind,
        digest: pulled.digest,
        materializedPath: pulled.materializedPath,
        progress: pulled.progress,
        error: pulled.error,
      },
    }
  }

  /**
   * `POST /host/artifacts/gc`（P1-25f-1）—— 控制面只给**额外存活集**；删什么由 host 按本机引用计数决定。
   *
   * ⚠️ 没有 GC 执行面 ⇒ 501（不是 500）：旧 host 就是"这台还不支持收 GC 计划"，控制面据此跳过它。
   */
  async function gcArtifacts(body: Buffer): Promise<HostRouteResult> {
    const gc = options.gc
    if (gc === undefined) return notImplemented(`POST ${HOST_API_ROUTES.artifactGc}`)
    const parsed = parseBody(body, hostArtifactGcRequestSchema)
    if (!parsed.ok) return parsed.result
    try {
      const result = await gc.collect({
        ...(parsed.value.dryRun === undefined ? {} : { dryRun: parsed.value.dryRun }),
        ...(parsed.value.keep === undefined ? {} : { keep: parsed.value.keep }),
      })
      return { ok: true, data: hostArtifactGcResultSchema.parse(result) }
    } catch (error) {
      if (error instanceof ArtifactGcError) {
        return { ok: false, error: { status: error.status, reason: error.reason, message: error.message } }
      }
      throw error
    }
  }

  function releaseCapacity(body: Buffer): HostRouteResult {
    const lifecycle = options.lifecycle
    if (lifecycle === undefined) return notImplemented(`POST ${HOST_API_ROUTES.capacityRelease}`)
    const parsed = parseBody(body, hostCapacityReleaseSchema)
    if (!parsed.ok) return parsed.result
    const outcome = lifecycle.releaseCapacity({
      conversationId: parsed.value.conversationId,
      ...(parsed.value.ticket === undefined ? {} : { ticket: parsed.value.ticket }),
    })
    return {
      ok: true,
      data: hostCapacityReleaseResultSchema.parse({ contractVersion: HOST_API_CONTRACT_VERSION, released: outcome.released, freed: outcome.freed }),
    }
  }

  function capacity(): HostRouteResult {
    const lifecycle = options.lifecycle
    if (lifecycle === undefined) return notImplemented(`GET ${HOST_API_ROUTES.capacity}`)
    return { ok: true, data: hostCapacitySchema.parse(lifecycle.capacity()) }
  }

  async function listContainers(): Promise<HostRouteResult> {
    const lifecycle = options.lifecycle
    if (lifecycle === undefined) return notImplemented(`GET ${HOST_API_ROUTES.listContainers}`)
    // 查询参数（可选）：`conversationId` 用于"单会话核对"（见 shared#hostContainerListRequestSchema）
    const query = hostContainerListRequestSchema.safeParse(Object.fromEntries(new URL(currentUrl, 'http://host').searchParams))
    if (!query.success) return invalidRequest(query.error.issues)
    const listed = await lifecycle.listContainers(query.data.conversationId === undefined ? {} : { conversationId: query.data.conversationId })
    if (!listed.ok) return fromLifecycleFailure(listed.error)
    return {
      ok: true,
      data: hostContainerListResultSchema.parse({ contractVersion: HOST_API_CONTRACT_VERSION, containers: listed.value.containers }),
    }
  }

  async function createContainer(body: Buffer): Promise<HostRouteResult> {
    const lifecycle = options.lifecycle
    if (lifecycle === undefined) return notImplemented(`POST ${HOST_API_ROUTES.createContainer}`)
    const parsed = parseBody(body, hostCreateRequestSchema)
    if (!parsed.ok) return parsed.result
    // 两份 `requestId` 必须一致（不一致说明"上次的规格 + 这次的请求 id"被拼在一起 ⇒ 去重会命中错的）
    if (!hostCreateRequestIdsMatch(parsed.value)) {
      return { ok: false, error: { status: 400, reason: 'request-id-mismatch', message: 'requestId 与 spec.requestId 不一致' } }
    }
    const created = await lifecycle.create({ spec: parsed.value.spec, requestId: parsed.value.requestId })
    if (!created.ok) return fromLifecycleFailure(created.error)
    return { ok: true, data: hostCreateResultSchema.parse(created.value) }
  }

  async function startContainer(body: Buffer): Promise<HostRouteResult> {
    return containerRefAction(body, 'start')
  }
  async function stopContainer(body: Buffer): Promise<HostRouteResult> {
    return containerRefAction(body, 'stop')
  }
  async function removeContainer(body: Buffer): Promise<HostRouteResult> {
    return containerRefAction(body, 'remove')
  }

  async function containerRefAction(body: Buffer, action: 'start' | 'stop' | 'remove'): Promise<HostRouteResult> {
    const lifecycle = options.lifecycle
    if (lifecycle === undefined) return notImplemented(`POST ${HOST_API_ROUTES[`${action}Container`]}`)
    const parsed = parseBody(body, hostContainerRefSchema)
    if (!parsed.ok) return parsed.result
    // §8.2：停容器前把去抖窗口里的冷备上行做完（失败不阻断 stop；失败项留在队列，退出 / 下一次 flush 再试）
    if (action !== 'start') {
      await options.workspace?.flushForShutdown().catch((error: unknown) => {
        options.log?.('warn', { event: 'workspace-flush-failed', action, containerId: parsed.value.containerId, detail: error instanceof Error ? error.message : String(error) }, '停容器前 flush 工作区冷备失败（已忽略）')
      })
    }
    const result =
      action === 'start'
        ? await lifecycle.startContainer({ containerId: parsed.value.containerId })
        : action === 'stop'
          ? await lifecycle.stopContainer({ containerId: parsed.value.containerId })
          : await lifecycle.removeContainer({ containerId: parsed.value.containerId, force: parsed.value.force === true })
    if (!result.ok) return fromLifecycleFailure(result.error)
    return { ok: true, data: result.value }
  }

  // ═════════════════════════════ attach（双工） ═════════════════════════════

  /**
   * `POST /host/containers/attach`：**双工** NDJSON。
   *
   * 上行 = 请求体流（{@link hostAttachInputFrameSchema}：`input` / `close-stdin` / `cancel`）；
   * 下行 = 响应体流（{@link hostAttachFrameSchema}：`ready` / `data` / `exit` / `rejected`）。
   *
   * 顺序（每一处都不能换）：
   *   1. 查询串过 schema（`contractVersion` / `containerId` / `leaseId` / `fencingToken`）；
   *   2. `admit` —— fencing 判据（旧 owner 被拒 ⇒ `rejected` 后**立刻关**，不再连 docker）；
   *   3. `docker attach`（存在 / 在跑也在这里判）—— 失败 ⇒ `rejected{unknown-container|stopped}`；
   *   4. `bind`（bind 之前又被顶掉 ⇒ 自己退位）；
   *   5. 开下行管道，开始逐帧转发上行。
   */
  async function handleAttach(input: { req: IncomingMessage; res: ServerResponse; url: URL }): Promise<void> {
    const { req, res, url } = input
    if (!attachAvailable) {
      // 没有 lifecycle 也没有注入 transport ⇒ 这台 host 不配套（与容器端点同一口径：501 而不是 500）
      send(res, 501, { ok: false, error: { status: 501, reason: 'not-implemented-in-this-batch', message: 'attach 需要容器生命周期（未配置）' } })
      return
    }
    const parsed = hostAttachOpenQuerySchema.safeParse(Object.fromEntries(url.searchParams))
    if (!parsed.success) {
      send(res, 400, { ok: false, error: { status: 400, reason: 'invalid-request', message: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ') } })
      return
    }
    if (parsed.data.contractVersion !== HOST_API_CONTRACT_VERSION) {
      // 契约偏斜：**连接还没开**，用普通 JSON 回（调用方按 400 处理，不会去解 NDJSON）
      send(res, 400, { ok: false, error: { status: 400, reason: 'contract-mismatch', message: `attach 契约版本 ${String(parsed.data.contractVersion)} ≠ 本机 ${String(HOST_API_CONTRACT_VERSION)}` } })
      return
    }
    const { containerId, leaseId, fencingToken } = parsed.data
    // ⚠️ 关键：**立刻把响应头 flush 出去**。
    //    Node 的 `res.write()` 在 `cork` 状态下会攒着（等到 `flushHeaders()` 或下一次 tick），而客户端
    //    （控制面）在"收到响应头"之前不会开始上传 —— 两端互相等 = 双向流死锁。
    res.writeHead(200, { 'content-type': STREAM_CONTENT_TYPE, 'cache-control': 'no-store', 'x-accel-buffering': 'no' })
    res.flushHeaders?.()
    res.socket?.setNoDelay?.(true)

    // ── 下行管道（先挂好：`openAttach` 一成功就可能开始吐 `data` 帧） ──────────────
    let downClosed = false
    const writeDown = (frame: HostAttachFrame): void => {
      if (downClosed) return
      try {
        res.write(`${JSON.stringify(hostAttachFrameSchema.parse(frame))}\n`)
      } catch {
        downClosed = true
      }
    }
    const endDown = (): void => {
      if (downClosed) return
      downClosed = true
      res.end()
    }

    const admission = sessions.admit({ containerId, leaseId, fencingToken, now: now() })
    if (!admission.ok) {
      writeDown({ kind: 'rejected', reason: admission.reason })
      endDown()
      return
    }
    // 被顶掉的旧的一代：先让它退位（它会自己发 `rejected{superseded}` 并关下行）
    admission.superseded?.connection?.cancel('superseded')

    const opened = await transport.openAttach({
      containerId,
      onFrame: (frame) => writeDown(frame),
      onClose: (info) => {
        sessions.release(admission.holder)
        // 被取消 / 被顶掉 ⇒ 控制面已经知道原因；其余（进程自己退出）已由 `exit` 帧表达
        if (info.error !== null) writeDown({ kind: 'rejected', reason: 'contract' })
        endDown()
        options.lifecycle?.touch(containerId)
      },
    })
    if (!opened.ok) {
      sessions.release(admission.holder)
      writeDown({ kind: 'rejected', reason: opened.reason === 'docker-failed' || opened.reason === 'docker-unavailable' ? 'unknown-container' : opened.reason })
      endDown()
      return
    }

    const connection: AttachedConnectionHandle = opened.connection
    if (!sessions.bind(admission.holder, connection)) {
      // docker 往返期间被别人用更大的 token 顶掉 ⇒ 不占着这条流，立刻退位
      connection.cancel('superseded')
      writeDown({ kind: 'rejected', reason: 'superseded' })
      endDown()
      return
    }
    options.lifecycle?.touch(containerId)

    // ── 上行：请求体流（**逐行**；半条行留到下一块，与 `jsonl.ts` 同一纪律：只认 LF） ──────
    const active = connection
    let buffered = ''
    let cancelled = false
    let malformed = 0
    const stop = (reason: string): void => {
      if (cancelled) return
      cancelled = true
      active.cancel(reason)
    }
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => {
      if (cancelled) return
      buffered += chunk
      if (Buffer.byteLength(buffered, 'utf8') > (options.config.attachBodyMaxBytes ?? 1_048_576)) {
        stop('user')
        return
      }
      let index = buffered.indexOf('\n')
      while (index >= 0) {
        const line = buffered.slice(0, index).replace(/\r$/u, '')
        buffered = buffered.slice(index + 1)
        if (line.trim() !== '') {
          const frame = parseInputFrame(line)
          if (frame === undefined) {
            // 坏帧 ⇒ 不收（但**不断连接**）：控制面可能先发一条探测帧；坏帧本身由控制面在写侧负责
            malformed += 1
          } else if (frame.kind === 'input') {
            void active.writeFrame({ data: frame.data })
          } else if (frame.kind === 'close-stdin') {
            active.closeStdin()
          } else {
            stop(frame.reason)
          }
        }
        index = buffered.indexOf('\n')
      }
    })
    // ⚠️ 请求体结束**不等于**容器 stdin 结束：`close-stdin` 是**显式帧**（§3.3 的半关闭）。
    //    把 transport 的 EOF 当"用户说完了"会让一条只读的半双工客户端（不支持双向流的代理）
    //    在我们读完它的最后一帧时就把容器 stdin 关掉 —— 那头还在等输入，于是整轮挂住。
    req.on('end', () => {
      if (malformed > 0) options.log?.('warn', { event: 'attach-malformed-frames', count: malformed, containerId }, 'attach 忽略了无法解析的上行帧')
    })
    // 客户端断开 ⇒ 拆这条连接（**只在它还是当前代时**：退位之后 `res` 的 close 也会来，那时不能把
    // 新的那一代从表里抹掉）
    req.on('aborted', () => stop('client'))
    res.on('close', () => {
      if (!downClosed) stop('client')
      sessions.release(admission.holder)
    })
  }

  // ═════════════════════════════ exec（流式） ═════════════════════════════

  /** `POST /host/containers/exec`：stdout/stderr/exit 三帧。请求体是普通 JSON（帧走响应体流）。 */
  async function handleExec(input: { body: Buffer; res: ServerResponse }): Promise<void> {
    const parsed = parseJson(input.body, hostExecRequestSchema)
    if (!parsed.ok) {
      send(input.res, parsed.status, { ok: false, error: parsed.error })
      return
    }
    const request = parsed.value
    const res = input.res
    res.writeHead(200, { 'content-type': STREAM_CONTENT_TYPE, 'cache-control': 'no-store', 'x-accel-buffering': 'no' })
    res.flushHeaders?.()
    let downClosed = false
    const write = (frame: unknown): void => {
      if (downClosed) return
      try {
        res.write(`${JSON.stringify(hostExecFrameSchema.parse(frame))}\n`)
      } catch {
        downClosed = true
      }
    }
    const handle = transport.exec({
      containerId: request.containerId,
      argv: request.argv,
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      ...(request.env === undefined ? {} : { env: request.env }),
      ...(request.user === undefined ? {} : { user: request.user }),
      timeoutMs: request.timeoutMs ?? options.defaultExecTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
      onFrame: write,
    })
    options.lifecycle?.touch(request.containerId)
    // HTTP 断开 ⇒ 取消容器里的命令（否则它会一直跑到超时，占着容器的进程名额）
    res.on('close', () => {
      if (!downClosed) handle.cancel('client')
      downClosed = true
    })
    const result = await handle.done
    if (downClosed) return
    downClosed = true
    res.end()
    options.onExecDone?.({
      containerId: request.containerId,
      argvCount: request.argv.length,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      cancelled: result.cancelled,
    })
  }

  /** 当前请求的 URL（`listContainers` 读查询串用；`handle` 里赋值） */
  let currentUrl = '/'

  /** JSON 请求体 → schema（**统一**的 400 文案：路径 + 原因） */
  function parseJson<T>(body: Buffer, schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false; error: { issues: { path: (string | number)[]; message: string }[] } } }): { ok: true; value: T } | { ok: false; status: number; error: { status: number; reason: string; message: string } } {
    let decoded: unknown
    try {
      decoded = JSON.parse(body.toString('utf8'))
    } catch {
      return { ok: false, status: 400, error: { status: 400, reason: 'invalid-json', message: '请求体不是 JSON' } }
    }
    const parsed = schema.safeParse(decoded)
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        error: { status: 400, reason: 'invalid-request', message: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ') },
      }
    }
    return { ok: true, value: parsed.data }
  }

  function parseBody<T>(body: Buffer, schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false; error: { issues: { path: (string | number)[]; message: string }[] } } }): { ok: true; value: T } | { ok: false; result: HostRouteResult } {
    let decoded: unknown
    try {
      decoded = JSON.parse(body.toString('utf8'))
    } catch {
      return { ok: false, result: { ok: false, error: { status: 400, reason: 'invalid-json', message: '请求体不是 JSON' } } }
    }
    const parsed = schema.safeParse(decoded)
    if (!parsed.success) return { ok: false, result: invalidRequest(parsed.error.issues) }
    return { ok: true, value: parsed.data }
  }

  function invalidRequest(issues: readonly { path: (string | number)[]; message: string }[]): HostRouteResult {
    return { ok: false, error: { status: 400, reason: 'invalid-request', message: issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ') } }
  }

  /** 生命周期失败 → 信封（`data` 带上 `ownerId` / `ticket` 这类控制面要读的附加值） */
  function fromLifecycleFailure(failure: LifecycleFailure): HostRouteResult {
    return { ok: false, error: { status: failure.status, reason: failure.reason, message: failure.message, ...(failure.data === undefined ? {} : { data: failure.data }) } }
  }

  function notImplemented(routeKey: string): HostRouteResult {
    return {
      ok: false,
      error: { status: 501, reason: 'not-implemented-in-this-batch', message: `${routeKey} 属阶段 b 的后续批次（b-5 回调与策略）或 d 的后续批次` },
    }
  }

  return {
    server,
    async listen() {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(options.config.port, options.config.bind, () => {
          server.removeListener('error', reject)
          resolve()
        })
      })
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : options.config.port
      return { host: options.config.bind, port }
    },
    /** attach 是长连接：`server.close()` 只停止接受新连接，已在的必须显式拆（否则进程退不掉） */
    attachCount() {
      return sessions.size
    },
    async close() {
      sessions.closeAll('shutdown')
      await (callbackReader as { close?: () => Promise<void> } | undefined)?.close?.()
      await new Promise<void>((resolve) => {
        // ⚠️ attach 是长连接：`server.close()` 只停"接受新连接"，**不会**关已建立的 socket
        //    （Node 18+ 有 `closeIdleConnections`，但 attach 的连接不是 idle）。这里显式断，
        //    否则"关服务"会永远不 resolve（真实表现是进程退不掉、回归脚本也不退出）。
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
        server.close(() => resolve())
      })
    },
  }

}

/** 契约里有、但本批还没实现的路径（501）。**故意用契约的路径**，不手写字符串 */
const KNOWN_ROUTE_PATHS = new Set<string>(Object.values(HOST_API_ROUTES))

function send(res: ServerResponse, status: number, payload: unknown): void {
  if (status === 204 || payload === null) {
    res.writeHead(204)
    res.end()
    return
  }
  const text = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(text)) })
  res.end(text)
}

/** 原始字节响应（zip / preview）：**不套 JSON 信封**；错误仍走 {@link send} */
function sendBytes(res: ServerResponse, status: number, raw: { body: Buffer; contentType: string; headers?: Record<string, string> }): void {
  res.writeHead(status, {
    'content-type': raw.contentType,
    'content-length': String(raw.body.byteLength),
    'cache-control': 'no-store',
    ...raw.headers,
  })
  res.end(raw.body)
}

/** 请求体超限（**显式 413**，不要让它落进 500 兜底） */
class RequestBodyTooLarge extends Error {
  constructor(readonly limit: number) {
    super(`请求体超过 ${String(limit)} 字节`)
    this.name = 'RequestBodyTooLarge'
  }
}

/** 请求体（默认上限 1 MiB；workspace 路由按配置放宽 —— 文本文件可以大得多） */
async function readBody(req: IncomingMessage, limit = 1_048_576): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer)
    size += buffer.length
    if (size > limit) throw new RequestBodyTooLarge(limit)
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

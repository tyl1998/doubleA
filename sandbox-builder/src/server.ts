/**
 * Build API 服务（P1-25c-1；设计稿 §7.3）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 端点与"谁可以调"
 * ─────────────────────────────────────────────────────────────────────
 * | 端点 | 鉴权 | 说明 |
 * |---|---|---|
 * | `GET /builder/capabilities` | 控制面签名 | 在线 / 并发 / 平台 / **`profileDigest`** |
 * | `POST /builder/build/runtime` | 控制面签名 | 启动构建（幂等键由控制面给，builder 只核对） |
 * | `GET /builder/build/jobs/:id` | 控制面签名 | 快照 |
 * | `GET /builder/build/jobs/:id/logs` | 控制面签名 | NDJSON 日志（`follow=1` 持续到尾） |
 * | `POST /builder/build/jobs/:id/cancel` | 控制面签名 | 取消（幂等） |
 *
 * ★ **用户不直连 builder**（设计稿 §7.3）：builder 只持有一把与控制面共享的 HMAC 密钥；
 *   没有密钥 ⇒ 所有构建端点 403（只保留 TCP 探活能力）。这与 host 的取舍一致。
 *
 * ★ 签名信封与 host 完全同构（`shared#hostSigning` / `x-host-id` 放 builder id）。之所以不复用
 *   `sandbox-host/src/server.ts`：builder 不 import 执行面 / 控制面（设计稿 §六 依赖规则），
 *   而且 build 的响应体形状（快照 / 日志流）与 host 的容器 API 没有任何交集。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

import {
  BUILD_API_CONTRACT_VERSION,
  BUILD_API_ROUTES,
  builderBuildRequestSchema,
  builderCancelResultSchema,
  builderCapabilitiesSchema,
  builderRequestVerdict,
  readHostEnvelopeHeaders,
  type BuilderBuildRequest,
} from '@doubulea/shared'

import { builderProfileDigest, type BuilderConfig, type BuildContextDigest } from './config.js'
import { BuilderQueue, BuilderQueueError } from './queue.js'
import { BuilderReplayGuard } from './replayGuard.js'
import { verifyBuilderSignature } from './signing.js'

export interface BuilderError {
  status: number
  reason: string
  message: string
  data?: Record<string, unknown>
}

export interface BuilderServerOptions {
  config: BuilderConfig
  queue: BuilderQueue
  /** 本进程版本（`capabilities.version`；取 package.json，缺省 `0.1.0`） */
  version?: string
  /** runtime 构建上下文摘要（启动时算一次；请求里的值必须逐字相等） */
  buildContext: BuildContextDigest
  now?: () => number
  replayWindowMs?: number
  log?: (level: 'info' | 'warn', fields: Record<string, unknown>, message: string) => void
  /** 日志 follow 的轮询间隔（毫秒；回归脚本调小） */
  logPollMs?: number
}

export interface BuilderServer {
  server: Server
  listen(): Promise<{ host: string; port: number }>
  close(): Promise<void>
}

type RouteResult = { ok: true; data: unknown; status?: number } | { ok: false; error: BuilderError }

const BODY_LIMIT_BYTES = 1_048_576
const LOG_POLL_MS = 250

export function createBuilderServer(options: BuilderServerOptions): BuilderServer {
  const now = options.now ?? Date.now
  const replayGuard = new BuilderReplayGuard({
    now,
    ...(options.replayWindowMs === undefined ? {} : { windowMs: options.replayWindowMs }),
  })
  const version = options.version ?? '0.1.0'
  const profileDigest = builderProfileDigest(options.config.profile)

  const server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        try {
          res.end()
        } catch {
          // 已经断了
        }
        return
      }
      sendJson(res, 500, {
        ok: false,
        error: {
          status: 500,
          reason: 'internal',
          message: error instanceof Error ? error.message : String(error),
        },
      })
    })
  })

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${options.config.advertiseHost}`)
    const pathname = url.pathname
    const method = (req.method ?? 'GET').toUpperCase()
    const routeKey = `${method} ${pathname}`

    // 日志流也是 GET，但它是**流式响应**，不能先 sendJson；单独先于统一信封分发。
    const logsMatch = /^\/builder\/build\/jobs\/([^/]+)\/logs$/u.exec(pathname)
    if (method === 'GET' && logsMatch !== null) {
      const rejection = verifyEnvelope({ req, body: Buffer.alloc(0), method, path: `${pathname}${url.search}` })
      if (rejection !== undefined) {
        sendJson(res, rejection.status, { ok: false, error: rejection })
        return
      }
      await streamLogs({ req, res, url, buildId: decodeURIComponent(logsMatch[1] ?? '') })
      return
    }

    const body = await readBody(req)
    const rejection = verifyEnvelope({ req, body, method, path: `${pathname}${url.search}` })
    if (rejection !== undefined) {
      sendJson(res, rejection.status, { ok: false, error: rejection })
      return
    }

    const outcome = await dispatch({ routeKey, pathname, body })
    if (outcome.ok) sendJson(res, outcome.status ?? 200, { ok: true, data: outcome.data })
    else sendJson(res, outcome.error.status, { ok: false, error: outcome.error })
  }

  function verifyEnvelope(input: { req: IncomingMessage; body: Buffer; method: string; path: string }): BuilderError | undefined {
    const config = options.config
    if (config.signingKeyPem === undefined) {
      return { status: 403, reason: 'no-signing-key', message: '本 builder 没有签名密钥：拒绝一切构建 API' }
    }
    const headers = readHostEnvelopeHeaders({ ...input.req.headers })
    if (headers.hostId === undefined || headers.timestamp === undefined || headers.nonce === undefined || headers.requestId === undefined) {
      return { status: 401, reason: 'missing-envelope', message: '缺 x-host-id / x-host-timestamp / x-host-nonce / x-host-request-id' }
    }
    if (headers.hostId !== config.builderId) {
      return { status: 401, reason: 'builder-id-mismatch', message: `信封里的 id=${headers.hostId} 不是本机（${config.builderId}）` }
    }
    const verdict = verifyBuilderSignature({
      secret: config.signingKeyPem,
      signature: headers.signature,
      request: {
        method: input.method,
        path: input.path,
        timestamp: headers.timestamp,
        nonce: headers.nonce,
        requestId: headers.requestId,
        body: input.body,
      },
    })
    if (!verdict.ok) return { status: 401, reason: verdict.reason, message: `验签失败：${verdict.reason}` }
    const replay = replayGuard.check({ nonce: headers.nonce, timestamp: headers.timestamp })
    if (!replay.ok) return { status: 409, reason: replay.reason, message: `拒绝重放：${replay.reason}` }
    return undefined
  }

  async function dispatch(input: { routeKey: string; pathname: string; body: Buffer }): Promise<RouteResult> {
    if (input.routeKey === `GET ${BUILD_API_ROUTES.capabilities}`) {
      return { ok: true, data: capabilities() }
    }
    if (input.routeKey === `POST ${BUILD_API_ROUTES.createRuntimeBuild}`) {
      return startBuild(input.body)
    }

    const match = /^\/builder\/build\/jobs\/([^/]+)(\/cancel)?$/u.exec(input.pathname)
    if (match !== null) {
      const buildId = decodeURIComponent(match[1] ?? '')
      const cancel = match[2] !== undefined
      if (cancel && input.routeKey === `POST /builder/build/jobs/${match[1] ?? ''}/cancel`) {
        return cancelBuild(buildId)
      }
      if (!cancel && input.routeKey === `GET /builder/build/jobs/${match[1] ?? ''}`) {
        return snapshot(buildId)
      }
    }

    return { ok: false, error: { status: 404, reason: 'not-found', message: `没有这条路径：${input.routeKey}` } }
  }

  function capabilities(): unknown {
    const stats = options.queue.stats()
    return builderCapabilitiesSchema.parse({
      contractVersion: BUILD_API_CONTRACT_VERSION,
      builderId: options.config.builderId,
      version,
      profileDigest,
      buildContextDigest: options.buildContext.digest,
      platforms: options.config.platforms,
      maxConcurrency: options.config.maxConcurrency,
      running: stats.running,
      queued: stats.queued,
      sources: options.config.sourcesNote,
    })
  }

  function startBuild(body: Buffer): RouteResult {
    const parsed = parseBody(body)
    if (!parsed.ok) return parsed.result
    const verdict = builderRequestVerdict({
      request: parsed.value,
      profileDigest,
      buildContextDigest: options.buildContext.digest,
    })
    if (!verdict.ok) {
      const status = verdict.reason === 'profile-mismatch' || verdict.reason === 'context-mismatch' ? 409 : 400
      return {
        ok: false,
        error: {
          status,
          reason: verdict.reason,
          message: `${verdict.reason}（expected=${verdict.expected} actual=${verdict.actual}）`,
        },
      }
    }
    try {
      const submitted = options.queue.submit(parsed.value)
      if (submitted.deduped) options.log?.('info', { event: 'build-deduped', buildId: submitted.snapshot.buildId }, '同键构建已在队列/已完成，直接复用')
      return { ok: true, data: submitted.snapshot, status: submitted.deduped ? 200 : 202 }
    } catch (error) {
      if (error instanceof BuilderQueueError && error.reason === 'platforms-uncovered') {
        return { ok: false, error: { status: 409, reason: error.reason, message: error.message } }
      }
      throw error
    }
  }

  function snapshot(buildId: string): RouteResult {
    try {
      return { ok: true, data: options.queue.snapshot(buildId) }
    } catch (error) {
      return fromJobError(error)
    }
  }

  function cancelBuild(buildId: string): RouteResult {
    try {
      const canceled = options.queue.cancel(buildId)
      return {
        ok: true,
        data: builderCancelResultSchema.parse({
          contractVersion: BUILD_API_CONTRACT_VERSION,
          buildId,
          canceled: canceled.canceled,
        }),
      }
    } catch (error) {
      return fromJobError(error)
    }
  }

  async function streamLogs(input: { req: IncomingMessage; res: ServerResponse; url: URL; buildId: string }): Promise<void> {
    let initial: { lines: string[]; next: number; running: boolean }
    try {
      const since = Number(input.url.searchParams.get('since') ?? '0')
      initial = options.queue.logs(input.buildId, Number.isFinite(since) ? since : 0)
    } catch (error) {
      const outcome = fromJobError(error)
      if (!outcome.ok) sendJson(input.res, outcome.error.status, { ok: false, error: outcome.error })
      return
    }

    const follow = input.url.searchParams.get('follow') === '1'
    input.res.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    input.res.flushHeaders()
    let cursor = initial.next
    let closed = false
    // ⚠️ 监听**响应**的 close（客户端断开 / 响应结束），不要监听请求的 close：
    //    Node 16+ 的 `req` 在请求体读完时就可能触发，follow 会在第一轮之前被误判成"客户端走了"。
    input.res.once('close', () => {
      closed = true
    })

    const write = (payload: Record<string, unknown>): void => {
      if (closed) return
      input.res.write(`${JSON.stringify(payload)}\n`)
    }
    for (const line of initial.lines) write({ line })

    if (!follow || !initial.running || closed) {
      write({ end: true })
      input.res.end()
      return
    }

    const pollMs = options.logPollMs ?? LOG_POLL_MS
    while (!closed) {
      await delay(pollMs)
      if (closed) break
      let batch: { lines: string[]; next: number; running: boolean }
      try {
        batch = options.queue.logs(input.buildId, cursor)
      } catch {
        break
      }
      cursor = batch.next
      for (const line of batch.lines) write({ line })
      if (!batch.running) break
    }
    write({ end: true })
    input.res.end()
  }

  function parseBody(body: Buffer): { ok: true; value: BuilderBuildRequest } | { ok: false; result: RouteResult } {
    let decoded: unknown
    try {
      decoded = JSON.parse(body.toString('utf8'))
    } catch {
      return { ok: false, result: { ok: false, error: { status: 400, reason: 'invalid-json', message: '请求体不是 JSON' } } }
    }
    const parsed = builderBuildRequestSchema.safeParse(decoded)
    if (!parsed.success) {
      return {
        ok: false,
        result: {
          ok: false,
          error: {
            status: 400,
            reason: 'invalid-request',
            message: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
          },
        },
      }
    }
    return { ok: true, value: parsed.data }
  }

  function fromJobError(error: unknown): RouteResult {
    if (error instanceof BuilderQueueError && error.reason === 'unknown-job') {
      return { ok: false, error: { status: 404, reason: 'unknown-job', message: error.message } }
    }
    throw error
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
    async close() {
      await new Promise<void>((resolve) => {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
        server.close(() => resolve())
      })
    },
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const text = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(text)),
  })
  res.end(text)
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer)
    size += buffer.length
    if (size > BODY_LIMIT_BYTES) throw new Error('request body too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

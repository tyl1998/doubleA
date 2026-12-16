/**
 * 控制面的**内部**沙箱回调入口（P1-25b-5）—— `/internal/sandbox/*`
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §9「host 把 `/api/sandbox/*` 转发到 gateway 的内部回调入口
 *      （不直连控制面），保留原始 `x-sandbox-token`，并附 host 签名；控制面同时校验 host 签名与
 *      sandbox token」；`docs/子方案/沙箱制品与部署解耦-实施计划.md` P1-25b-5。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么是"反代"而不是"把 v1 的 handler 再挂一遍"
 * ─────────────────────────────────────────────────────────────────────
 * v1 的沙箱代理链（`sandbox/proxy.ts` 的 MCP 两段、`workspace/proxy.ts` 的工作区读写、`gitProxy.ts`
 * 的凭据换取）**只挂在沙箱 listener 上**，判据（令牌 ⇒ 会话 ⇒ 归属、危险判定、跨请求确认、
 * 凭据解密）全在那一份代码里。把同一批 handler 再挂到业务 listener 上 = **第二条写入路径**：
 * 两处判据迟早漂移（这个仓已经因为"两处各写一份"吃过好几次亏）。
 *
 * ⇒ 内部入口只做三件事：
 *   ① **验 host 签名**（`shared#canonicalHostRequest`，body 是**收到的原始字节**）——
 *      证明"这条回调真是那台 host 转来的"，并拒重放（nonce 窗口）；
 *   ② **校验 sandbox token 可解析**（`sandbox/token.ts`，与 v1 listener 同一份）——
 *      让"令牌不认"在**这一跳**就 401，而不是反代到 127.0.0.1 再绕一圈；
 *      真正的授权判定仍由那一跳的 handler 做（本文件**不**复制任何归属/危险判定）；
 *   ③ **反代回本机沙箱 listener**（`127.0.0.1:{SANDBOX_CALLBACK_PORT}`，路径换回 `/api/sandbox/*`）。
 *
 * ⚠️ 反代目标写 `127.0.0.1`：`listener.ts` 默认绑的是**沙箱网桥的网关地址**（宿主接口），
 *   `127.0.0.1` 在宿主上一定可达（同一进程）。容器走的永远是"host → gateway → 这里"，
 *   绝不会直接到这里 —— 内部路径也不在公网 listener 的其它路由里出现第二次。
 *
 * ★ **不挂 `requireAuth`**：调用方是 host（机器），不是用户。凭据是 host 签名 + 容器令牌。
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { request as httpRequest } from 'node:http'

import {
  HOST_API_CONTRACT_VERSION,
  HOST_WORKSPACE_CALLBACK_ROUTES,
  canonicalHostRequest,
  hostWorkspaceWatcherBatchSchema,
  readHostEnvelopeHeaders,
  sandboxContainerCallbackPath,
  HOST_SIGNATURE_CLOCK_WINDOW_MS,
} from '@doubulea/shared'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import { config } from '../config.js'
import { getLogger } from '../infra/logger.js'
import { getPrisma } from '../infra/prisma.js'
import { ensureRedisConnected } from '../infra/redis.js'
import { sandboxTokenFromHeader } from '../sandbox/proxyAuth.js'
import { resolveSandboxToken } from '../sandbox/token.js'
import { applyHostWorkspaceChange } from '../workspace/service.js'
import { ensureWorkspaceOwnerFor } from '../sandbox/owner.js'

/** 签名时钟窗口（`shared#HOST_SIGNATURE_CLOCK_WINDOW_MS`）之外的抖动容忍 */
const CLOCK_SKEW_TOLERANCE_MS = 100

/** 回给 host 的错误（与 `sandbox/proxy.ts` 同族：**不套信封**，客户端是机器） */
interface InternalError {
  status: number
  code: string
  message: string
}

/**
 * host 签名的验签（**纯判据 + 一次 Redis**；导出给回归直接调，不必起 host）。
 *
 * @param input.body **收到的原始字节**（不能先解析再序列化 —— 那样签名一定对不上）
 */
export async function verifyHostCallbackSignature(input: {
  headers: Record<string, string | string[] | undefined>
  method: string
  path: string
  body: Buffer
  signingKey: string
  expectedHostId?: string
  now?: number
}): Promise<InternalError | undefined> {
  const envelope = readHostEnvelopeHeaders(input.headers)
  if (envelope.hostId === undefined || envelope.timestamp === undefined || envelope.nonce === undefined || envelope.requestId === undefined) {
    return { status: 401, code: 'MISSING_ENVELOPE', message: '缺 x-host-id / timestamp / nonce / request-id' }
  }
  if (input.expectedHostId !== undefined && envelope.hostId !== input.expectedHostId) {
    return { status: 401, code: 'HOST_MISMATCH', message: '信封里的 hostId 不是本控制面绑定的那台 host' }
  }
  if (envelope.signature === undefined || envelope.signature.trim() === '') {
    return { status: 401, code: 'MISSING_SIGNATURE', message: '缺 x-host-signature' }
  }
  const timestamp = Number(envelope.timestamp)
  if (!Number.isFinite(timestamp)) return { status: 401, code: 'BAD_TIMESTAMP', message: 'timestamp 不是数字' }
  const now = input.now ?? Date.now()
  if (Math.abs(now - timestamp) > HOST_SIGNATURE_CLOCK_WINDOW_MS + CLOCK_SKEW_TOLERANCE_MS) {
    return { status: 401, code: 'CLOCK_SKEW', message: 'host 时间戳超出窗口（检查两边时钟）' }
  }
  const canonical = canonicalHostRequest({
    method: input.method,
    path: input.path,
    timestamp: envelope.timestamp,
    nonce: envelope.nonce,
    requestId: envelope.requestId,
    body: input.body,
  })
  const expected = Buffer.from(createHmac('sha256', input.signingKey).update(canonical, 'utf8').digest('hex'), 'utf8')
  const given = Buffer.from(envelope.signature.trim().toLowerCase(), 'utf8')
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return { status: 401, code: 'BAD_SIGNATURE', message: 'host 签名不匹配' }
  }
  // ⚠️ 重放判定在**验签之后**（否则伪造签名就能灌满 nonce 表 —— 与 host 侧 `replayGuard` 同一纪律）
  const fresh = await ensureRedisConnected()
    .then((redis) => redis.set(`sandbox:host-cb:nonce:${envelope.hostId}:${envelope.nonce}`, '1', 'EX', 600, 'NX'))
    .catch(() => 'OK')
  if (fresh === null) return { status: 409, code: 'REPLAY', message: '同一 nonce 的回调已处理过' }
  return undefined
}

/** 反代到本机沙箱 listener（响应体按流写回） */
export async function relayToSandboxListener(input: {
  method: string
  /** 容器路径（`/api/sandbox/...`，含查询串） */
  containerPath: string
  headers: Record<string, string | string[] | undefined>
  body: Buffer
  port: number
  host?: string
  timeoutMs?: number
}): Promise<{ status: number; headers: Record<string, string | string[]>; body: Buffer } | InternalError> {
  const host = input.host ?? '127.0.0.1'
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(input.headers)) {
    const lower = name.toLowerCase()
    // hop-by-hop 与 host 信封都不进下一跳（listener 不认它们；`x-sandbox-token` 必须留着）
    if (['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'host', 'content-length'].includes(lower)) continue
    if (lower.startsWith('x-host-')) continue
    if (value === undefined) continue
    headers[lower] = Array.isArray(value) ? value.join(', ') : value
  }
  headers.host = `${host}:${String(input.port)}`
  headers['content-length'] = String(input.body.byteLength)

  return await new Promise((resolve) => {
    const req = httpRequest({ host, port: input.port, method: input.method, path: input.containerPath, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.once('end', () => resolve({ status: res.statusCode ?? 502, headers: res.headers as Record<string, string | string[]>, body: Buffer.concat(chunks) }))
      res.once('error', () => resolve({ status: 502, code: 'LISTENER_BODY_FAILED', message: '沙箱 listener 的响应体中断' }))
    })
    req.setTimeout(input.timeoutMs ?? Math.max(30_000, config.sandbox.proxyTimeoutSec * 1_000), () => req.destroy(new Error('timeout')))
    req.on('error', (error: unknown) =>
      resolve({ status: 502, code: 'LISTENER_UNREACHABLE', message: `沙箱 listener 不可达（${error instanceof Error ? error.message : String(error)}）` }),
    )
    req.end(input.body)
  })
}

/** 摘掉 hop-by-hop / host 信封后的响应头（写回 host 用） */
function passThroughHeaders(headers: Record<string, string | string[]>): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase()
    if (['connection', 'keep-alive', 'transfer-encoding', 'content-length'].includes(lower)) continue
    out[lower] = value
  }
  return out
}

export function registerSandboxInternalRoutes(app: FastifyInstance): void {
  // ⚠️ 内部入口要**原始字节**（签名覆盖 body，不能先反序列化）⇒ 这条前缀整体用 `parseAs: 'buffer'`。
  // ⚠️ 但 Fastify 内置的 `application/json` 解析器**优先于** `*`：在根作用域直接挂 `*` 时，
  //    JSON 回调的 body 已被解析成对象，验签只能按空 body 算 ⇒ 必然 `BAD_SIGNATURE`。
  //    解析器是**插件作用域**的，所以真正的注册放在本函数末尾的独立 scope 里（先清空再挂 `*`）；
  //    根作用域不能动，否则所有普通 JSON 路由都会拿到 Buffer。
  const handleWorkspaceCallback = async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
    const raw = request.body
    const body = Buffer.isBuffer(raw) ? raw : typeof raw === 'string' ? Buffer.from(raw, 'utf8') : Buffer.alloc(0)
    const rawUrl = request.raw.url ?? '/'
    const queryStart = rawUrl.indexOf('?')
    const pathname = queryStart >= 0 ? rawUrl.slice(0, queryStart) : rawUrl
    const search = queryStart >= 0 ? rawUrl.slice(queryStart) : ''
    if (pathname !== HOST_WORKSPACE_CALLBACK_ROUTES.events) {
      return reply.code(404).send({ error: { code: 'NOT_A_WORKSPACE_CALLBACK', message: `不是 workspace 回调路径：${pathname}` } })
    }
    const signingKey = config.sandbox.hostSigningKey
    if (signingKey === undefined) {
      return reply.code(503).send({ error: { code: 'HOST_CALLBACK_DISABLED', message: '未配置 SANDBOX_HOST_SIGNING_KEY —— 内部回调入口关闭' } })
    }
    const rejected = await verifyHostCallbackSignature({
      headers: { ...request.headers },
      method: request.raw.method ?? 'POST',
      path: `${pathname}${search}`,
      body,
      signingKey,
    })
    if (rejected !== undefined) {
      getLogger().warn({ code: rejected.code, path: pathname }, '内部 workspace 回调被拒（host 签名）')
      return reply.code(rejected.status).send({ error: { code: rejected.code, message: rejected.message } })
    }
    let decoded: unknown
    try {
      decoded = JSON.parse(body.toString('utf8'))
    } catch {
      return reply.code(400).send({ error: { code: 'INVALID_JSON', message: 'workspace 回调不是合法 JSON' } })
    }
    const parsed = hostWorkspaceWatcherBatchSchema.safeParse(decoded)
    if (!parsed.success) {
      return reply.code(400).send({ error: { code: 'INVALID_BATCH', message: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ') } })
    }
    const batch = parsed.data
    const envelope = readHostEnvelopeHeaders({ ...request.headers })
    if (envelope.hostId !== batch.hostId) {
      return reply.code(400).send({ error: { code: 'HOST_ID_MISMATCH', message: '批次里的 hostId 与签名信封不一致' } })
    }
    // host 目录可能是孤儿（工作区 / 会话已删 / 从未在此控制面建过）⇒ 200 + unknownWorkspace，让 host 清队列
    const workspace = await getPrisma().workspace.findUnique({ where: { id: batch.workspaceId }, select: { id: true } })
    if (workspace === null) {
      // 旧数据：工作区行懒创建，会话 id = 工作区 id；第一条回调先落行（见 applyHostWorkspaceChange）
      const conversation = await getPrisma().conversation.findUnique({
        where: { id: batch.workspaceId },
        select: { id: true },
      })
      if (conversation === null) {
        return reply.send({
          ok: true,
          data: { contractVersion: HOST_API_CONTRACT_VERSION, applied: 0, unknownWorkspace: true },
        })
      }
    }
    // ★ P1-25d-3：回调带 hostId —— 工作区首次被 host 触达时把钉机记录写成 hostId（而不是控制面 id），
    //   否则后续读 / 写 / 清理找不到字节在哪台 host（多机下是硬错误）。
    //   ★ P1-26b：钉机键按 `workspaceId`（`workspace:owner:{workspaceId}`）。
    await ensureWorkspaceOwnerFor(batch.workspaceId, batch.hostId).catch((error: unknown) => {
      getLogger().warn({ err: error, workspaceId: batch.workspaceId }, 'host 回调时写工作区钉机记录失败（多机路由可能不粘性）')
    })
    let applied = 0
    try {
      for (const event of batch.events) {
        const created = await applyHostWorkspaceChange(batch.workspaceId, batch.rootPath, event)
        if (created !== null) applied += 1
      }
    } catch (error) {
      getLogger().warn({ err: error, workspaceId: batch.workspaceId, batchId: batch.batchId }, 'workspace 回调落库失败（host 会重试，幂等）')
      return reply.code(500).send({ error: { code: 'WORKSPACE_EVENT_FAILED', message: error instanceof Error ? error.message : String(error) } })
    }
    return reply.send({ ok: true, data: { contractVersion: HOST_API_CONTRACT_VERSION, applied, unknownWorkspace: false } })
  }

  const handle = async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
    const raw = request.body
    const body = Buffer.isBuffer(raw) ? raw : typeof raw === 'string' ? Buffer.from(raw, 'utf8') : Buffer.alloc(0)
    const rawUrl = request.raw.url ?? '/'
    const queryStart = rawUrl.indexOf('?')
    const pathname = queryStart >= 0 ? rawUrl.slice(0, queryStart) : rawUrl
    const search = queryStart >= 0 ? rawUrl.slice(queryStart) : ''
    if (pathname === HOST_WORKSPACE_CALLBACK_ROUTES.events || pathname.startsWith('/internal/workspace/')) {
      return await handleWorkspaceCallback(request, reply)
    }
    const containerPath = sandboxContainerCallbackPath(pathname)
    if (containerPath === undefined) {
      return reply.code(404).send({ error: { code: 'NOT_A_SANDBOX_CALLBACK', message: `不是沙箱回调路径：${pathname}` } })
    }
    const signingKey = config.sandbox.hostSigningKey
    if (signingKey === undefined) {
      // 没配密钥 ⇒ **显式关闭**这条入口（不是"跳过验签"）：没密钥的部署不该存在一条可伪造的回调通道
      return reply.code(503).send({ error: { code: 'HOST_CALLBACK_DISABLED', message: '未配置 SANDBOX_HOST_SIGNING_KEY —— 内部回调入口关闭' } })
    }
    const rejected = await verifyHostCallbackSignature({
      headers: { ...request.headers },
      method: request.raw.method ?? 'POST',
      // ⚠️ 签名覆盖的是 host **实际发出的** request-target（内部路径 + 查询串）
      path: `${pathname}${search}`,
      body,
      signingKey,
    })
    if (rejected !== undefined) {
      getLogger().warn({ code: rejected.code, path: pathname }, '内部沙箱回调被拒（host 签名）')
      return reply.code(rejected.status).send({ error: { code: rejected.code, message: rejected.message } })
    }
    // 令牌在这一跳先判一次（早失败）：真正的授权判定仍在 listener 的 handler 里（见文件头）
    const record = await resolveSandboxToken(sandboxTokenFromHeader({ ...request.headers }))
    if (record === undefined) {
      return reply.code(401).send({ error: { code: 'SANDBOX_TOKEN_INVALID', message: '沙箱代理令牌无效或已过期。' } })
    }
    const relayed = await relayToSandboxListener({
      method: request.raw.method ?? 'POST',
      containerPath: `${containerPath}${search}`,
      headers: { ...request.headers },
      body,
      port: config.sandbox.callbackPort,
    })
    if ('body' in relayed) {
      const outHeaders = passThroughHeaders(relayed.headers)
      const text = relayed.body
      outHeaders['content-length'] = String(text.byteLength)
      void reply.headers(outHeaders).code(relayed.status)
      return reply.send(text)
    }
    return reply.code(relayed.status).send({ error: { code: relayed.code, message: relayed.message } })
  }

  // ⚠️ 每个方法都挂（容器侧都是 POST；HEAD/OPTIONS 不挂 —— 没有客户端会那么调）。
  // ⚠️ 必须放进**独立插件作用域**：内容类型解析器按 scope 继承，只有在该 scope 里清空并重挂
  //    才能让 `application/json` 也走 buffer（根作用域的解析器不能动，见函数开头的注释）。
  void app.register(async (scope: FastifyInstance) => {
    scope.removeAllContentTypeParsers()
    scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => {
      done(null, body)
    })
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      scope.route({ method, url: '/internal/sandbox/*', handler: handle })
      scope.route({ method, url: '/internal/workspace/*', handler: handle })
    }
  })
}

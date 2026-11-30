/**
 * 容器回调的**中转**（P1-25b-5；设计稿 §9「容器 `SANDBOX_BACKEND_URL` 指向 host listener；host 把
 * `/api/sandbox/*` 转发到 gateway 的内部回调入口（不直连控制面），保留原始 `x-sandbox-token`」）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * host 在这一段里**只做三件事**（设计稿原文："host 不读 chat.active、不持有路由逻辑"）
 * ─────────────────────────────────────────────────────────────────────
 *   ① **白名单**：只转发 `shared#classifySandboxCallback` 认得的路径（`/api/sandbox/*`），其余一律 404。
 *      不这么做的话，host listener 就成了"容器能摸到任意 URL"的通用代理（包括控制面的业务 API）。
 *   ② **原样透传**：方法与 body 字节原样发给 gateway；请求头只去掉 hop-by-hop 与**host 自己的信封**
 *      （请求方向的 `x-host-*` 是**对 host** 的，转给控制面只会被当成伪造）。
 *   ③ **附 host 签名**（**响应方向**的信封：`x-host-id` + `x-host-timestamp` + `x-host-nonce` +
 *      `x-host-request-id` + `x-host-signature`）：控制面按 hostId 验签，确认"这条回调真是那台 host 转来的"。
 *      签名对象仍是 `shared#canonicalHostRequest`（`method` 换成实际方法、`path` 换成**内部入口**路径、
 *      `body` 是**转发出去的那份字节**）—— 于是控制面能对"收到的 body"验签，中间人改一个字节都不行。
 *
 * ⚠️ **`x-sandbox-token` 必须原样保留**：控制面把它当"这只容器的身份"（`sandbox/token.ts`），
 *   而 host 从头到尾看不见 token 的含义（也不该看见）。gateway 侧按它对应的 `chat.active` 决定粘性。
 *
 * ★ 为什么是"读完 body 再 `node:http` 请求"而不是"流式透传"：回调请求体都很小（工具参数，上限
 *   `SANDBOX_HOST_CALLBACK_BODY_MAX_BYTES`），而 host **必须对 body 字节签名** —— 边签边转发做不到
 *   （规范化串里是 body 的 sha256）。所以：先读完、签、再发。（v1 listener 也是同一个形状：Fastify 读完 body 再处理。）
 */

import { randomBytes } from 'node:crypto'
import { request as httpRequest, type IncomingHttpHeaders, type ServerResponse } from 'node:http'

import {
  canonicalHostRequest,
  classifySandboxCallback,
  hostEnvelopeHeaders,
  sandboxInternalCallbackPath,
} from '@doubulea/shared'

import { signHostRequest } from '../signing.js'

/** 转发结果（`undefined` = 已把响应写回；非 `undefined` = 拒绝，由 `server.ts` 发信封） */
export interface CallbackRejection {
  status: number
  reason: string
  message: string
}

export interface CallbackRelayOptions {
  /** gateway 基址（`http://gateway:13000`）；缺省 ⇒ 一切回调 503（**每一跳按 `selectCallbackTarget` 现算**） */
  baseUrl:
    | string
    | undefined
    | ((input: { method: string; pathname: string; conversationId: string | undefined }) => Promise<string | undefined>)
  hostId: string
  /** host 的 HMAC 密钥（与请求方向同一把；`main.ts` 保证已配置） */
  signingKey: string | undefined
  timeoutMs: number
  /**
   * 从容器到 host 的**超时**：超过这么久还没收到 gateway 的响应头 ⇒ 504。
   * ⚠️ 确认类回调可能要等很久（人在界面上点），所以它用的是 `timeoutMs`（默认 15 分钟），
   * 而不是一个"短请求"的口径。
   */
  now?: () => number
}

/** 一次转发需要的输入（`server.ts` 从 `IncomingMessage` 里取出来） */
export interface CallbackForwardInput {
  method: string
  /** 原始 request-target（含查询串） */
  url: string
  headers: IncomingHttpHeaders
  /** 请求体字节（回调都很小；上限由 `server.ts` 的 `readBody` 把着） */
  body: Buffer
  res: ServerResponse
}

/** hop-by-hop 头（RFC 7230 §6.1）：逐跳的，不该跨代理转发 */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'])

/**
 * 请求头 → 转发头（**纯函数**）。
 *
 * 去掉：hop-by-hop、`host`（换成 gateway 的）、**请求方向的 `x-host-*` 信封**（那是对 host 的，
 * 不能冒充成控制面的）、`content-length`（用转发出去的实际字节数重算）。
 * 保留：`x-sandbox-token`（控制面唯一的身份来源）、`content-type`、`authorization` 等一切其余头。
 */
export function callbackForwardHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase()
    if (HOP_BY_HOP.has(lower)) continue
    if (lower === 'host' || lower === 'content-length') continue
    if (lower.startsWith('x-host-')) continue
    if (value === undefined) continue
    out[lower] = Array.isArray(value) ? value.join(', ') : value
  }
  return out
}

/**
 * host → 控制面的信封头（**纯函数**：给出规范化串 + 响应头，便于回归逐条核对）。
 *
 * @param internalPath 控制面的内部入口路径（`/internal/sandbox/mcp/call?x=1`）—— 必须**含查询串**，
 *                     否则 `?` 后面可被改而不破坏签名（与 `canonicalHostRequest` 的纪律一致）。
 */
export function callbackEnvelopeHeaders(input: {
  signingKey: string
  hostId: string
  method: string
  internalPath: string
  body: Buffer
  now: number
  nonce?: string
  requestId?: string
}): Record<string, string> {
  const nonce = input.nonce ?? randomBytes(16).toString('hex')
  const requestId = input.requestId ?? `cb-${nonce}`
  const timestamp = String(input.now)
  const signature = signHostRequest(input.signingKey, {
    method: input.method,
    path: input.internalPath,
    timestamp,
    nonce,
    requestId,
    body: input.body,
  })
  return hostEnvelopeHeaders({ hostId: input.hostId, timestamp: input.now, nonce, requestId, signature })
}

/**
 * 一次回调的完整转发（**唯一实现**：`server.ts` 只调它）。
 *
 * 顺序（每步都不能换）：
 *   ① 分类：不是 `/api/sandbox/*` ⇒ `404 not-a-sandbox-callback`（**不是** 502：那是"路径写错了"）；
 *   ② 没配 gateway / 没密钥 ⇒ `503 callback-not-configured`（容器侧看到"后端不可达"，与 v1 同一族语义）；
 *   ③ 拼内部入口 + 验签用的规范化串；
 *   ④ 发请求（`node:http`，流式 body）；
 *   ⑤ 把 gateway 的响应原样写回容器（除 hop-by-hop 与 `x-host-*`：那是 host 与 gateway 之间的东西）。
 *
 * @returns `undefined` = 已写响应；非 `undefined` = 拒绝原因（调用方发信封）
 */
export async function forwardSandboxCallback(
  options: CallbackRelayOptions,
  input: CallbackForwardInput & { conversationId?: string | undefined },
): Promise<CallbackRejection | undefined> {
  const url = new URL(input.url, 'http://host')
  const dispatch = classifySandboxCallback(input.method, url.pathname)
  if (dispatch.kind === 'reject') {
    return { status: 404, reason: dispatch.reason, message: `host listener 只转发沙箱回调路径（${url.pathname} 不是）` }
  }
  const baseUrl = typeof options.baseUrl === 'function' ? await options.baseUrl({ method: input.method, pathname: url.pathname, conversationId: input.conversationId }) : options.baseUrl
  if (baseUrl === undefined) {
    return { status: 503, reason: 'callback-not-configured', message: '本 host 没有配置回调目标（SANDBOX_HOST_CALLBACK_URL / SANDBOX_HOST_CONTROL_PLANES）' }
  }
  if (options.signingKey === undefined) {
    return { status: 403, reason: 'no-signing-key', message: '本 host 没有签名密钥：不能向控制面转发回调' }
  }
  const internalPath = sandboxInternalCallbackPath(url.pathname)
  if (internalPath === undefined) {
    // 分类已经保证在前缀下；这里只是让 TS 收窄，永不命中
    return { status: 404, reason: 'not-a-sandbox-callback', message: '内部入口路径拼接失败' }
  }
  const target = `${internalPath}${url.search}`
  const envelope = callbackEnvelopeHeaders({
    signingKey: options.signingKey,
    hostId: options.hostId,
    method: input.method,
    internalPath: target,
    body: input.body,
    now: (options.now ?? Date.now)(),
  })
  const base = new URL(baseUrl)
  const headers: Record<string, string> = {
    ...callbackForwardHeaders(input.headers),
    host: base.host,
    'content-length': String(input.body.byteLength),
    ...envelope,
  }

  return await new Promise<CallbackRejection | undefined>((resolve) => {
    let settled = false
    const settle = (value: CallbackRejection | undefined): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const upstream = httpRequest(
      { host: base.hostname, port: base.port === '' ? 80 : Number(base.port), method: input.method, path: target, headers },
      (upstreamRes) => {
        const outHeaders: Record<string, string | string[]> = {}
        for (const [name, value] of Object.entries(upstreamRes.headers)) {
          const lower = name.toLowerCase()
          if (HOP_BY_HOP.has(lower) || lower.startsWith('x-host-')) continue
          if (value !== undefined) outHeaders[lower] = value
        }
        input.res.writeHead(upstreamRes.statusCode ?? 502, outHeaders)
        upstreamRes.pipe(input.res)
        upstreamRes.once('end', () => settle(undefined))
        input.res.once('close', () => settle(undefined))
        upstreamRes.once('error', () => {
          if (!input.res.headersSent) return settle({ status: 502, reason: 'upstream-body-failed', message: '控制面的响应体中断' })
          input.res.destroy()
          settle(undefined)
        })
        if (upstreamRes.readableEnded) settle(undefined)
      },
    )
    const timer = setTimeout(() => {
      upstream.destroy()
      if (!input.res.headersSent) settle({ status: 504, reason: 'callback-timeout', message: `控制面在 ${String(Math.round(options.timeoutMs / 1000))}s 内没有响应` })
      else {
        input.res.destroy()
        settle(undefined)
      }
    }, options.timeoutMs)
    timer.unref?.()
    upstream.on('error', (error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error)
      if (!input.res.headersSent) settle({ status: 502, reason: 'callback-upstream-failed', message: `转发到控制面失败：${detail}` })
      else {
        input.res.destroy()
        settle(undefined)
      }
    })
    // 容器断开 ⇒ 立刻放弃上游（确认类回调没有人等了；继续等只会占住控制面的一个确认槽）
    input.res.on('close', () => {
      if (!input.res.writableEnded) upstream.destroy()
    })
    upstream.end(input.body)
  })
}

/** 签名用的规范化串（导出给回归核对"host 签的"与"控制面验的"是同一份） */
export function callbackCanonicalString(input: { method: string; internalPath: string; timestamp: string; nonce: string; requestId: string; body: Buffer }): string {
  return canonicalHostRequest({
    method: input.method,
    path: input.internalPath,
    timestamp: input.timestamp,
    nonce: input.nonce,
    requestId: input.requestId,
    body: input.body,
  })
}

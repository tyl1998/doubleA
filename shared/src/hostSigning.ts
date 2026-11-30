/**
 * Host API 请求签名的**规范化串**（P1-25b-2；设计稿 §9「host 请求带 `hostId + timestamp + nonce +
 * requestId`，控制面按 hostId 验签并拒绝重放」/ §十二「host API 信任」）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么规范化串放在 shared
 * ─────────────────────────────────────────────────────────────────────
 * 这套信封有**两个**使用者：host（`sandbox-host/src/server.ts` 验）与阶段 b-6 的控制面
 * `hostClient`（签）。两边各写一份规范化串的下场是静默的 —— host 回 401，而控制面看起来
 * "请求发出去了、也收到了"（只是被拒）。⇒ **规范化串只此一处**，两侧都调 {@link canonicalHostRequest}。
 *
 * ★ 算法：HMAC-SHA256（密钥 = 按 host 下发的对称密钥，§9「host 只持有本机签名密钥」）。
 *   与 `release.json` 的 detached 签名（ed25519/ecdsa/rsa，签的是"这份发布清单"）**互不通用**。
 *
 * ⚠️ 本文件**零 IO、零 Node 依赖**（`shared` 同时进浏览器图）：HMAC 本身由调用方用
 *    `node:crypto`/WebCrypto 做，这里只固定"签哪些字节"。
 */

import { hostSignedEnvelopeFields } from './hostApi.js'
import { sha256HexBytes } from './skill.js'


/** 签名算法标识（进规范化串的第一行；改算法必须改名，旧 host 会明确拒而不是"验不过"） */
export const HOST_SIGNATURE_ALGORITHM = 'hmac-sha256'

/**
 * 规范化串：`alg\nMETHOD\npath\ntimestamp\nnonce\nrequestId\nbodySha256`。
 *
 * · `path` 是**含查询串**的 request-target（`/host/containers/list?v=1`）—— 否则 `?` 后面的参数
 *   可以被中间人改掉而签名不变；
 * · `bodySha256` 是**原始字节**的 sha256（十六进制）；空体 = `sha256("")`；
 * · 字段顺序与分隔符是契约的一部分（两侧必须逐字相同）。
 */
export function canonicalHostRequest(input: {
  method: string
  path: string
  timestamp: string
  nonce: string
  requestId: string
  body: string | Uint8Array
}): string {
  const body = typeof input.body === 'string' ? new TextEncoder().encode(input.body) : input.body
  return [
    HOST_SIGNATURE_ALGORITHM,
    input.method.toUpperCase(),
    input.path,
    input.timestamp,
    input.nonce,
    input.requestId,
    sha256HexBytes(body),
  ].join('\n')
}

/**
 * 从请求头里读出信封五件套（**读取顺序只有一份**：host 的中间件、控制面客户端、回归脚本共用）。
 *
 * 兼容 `string[]`（Node 的 `IncomingHttpHeaders` 对重复头给数组）。
 */
export function readHostEnvelopeHeaders(headers: Record<string, string | string[] | undefined>): {
  hostId: string | undefined
  timestamp: string | undefined
  nonce: string | undefined
  requestId: string | undefined
  signature: string | undefined
} {
  const pick = (name: string): string | undefined => {
    const value = headers[name]
    if (typeof value === 'string') return value
    if (Array.isArray(value)) return value[0]
    return undefined
  }
  return {
    hostId: pick(hostSignedEnvelopeFields.hostIdHeader),
    timestamp: pick(hostSignedEnvelopeFields.timestampHeader),
    nonce: pick(hostSignedEnvelopeFields.nonceHeader),
    requestId: pick(hostSignedEnvelopeFields.requestIdHeader),
    signature: pick(hostSignedEnvelopeFields.signatureHeader),
  }
}

/** 信封头（写侧；控制面签发时用它，避免手写头名） */
export function hostEnvelopeHeaders(input: {
  hostId: string
  timestamp: number
  nonce: string
  requestId: string
  signature: string
}): Record<string, string> {
  return {
    [hostSignedEnvelopeFields.hostIdHeader]: input.hostId,
    [hostSignedEnvelopeFields.timestampHeader]: String(input.timestamp),
    [hostSignedEnvelopeFields.nonceHeader]: input.nonce,
    [hostSignedEnvelopeFields.requestIdHeader]: input.requestId,
    [hostSignedEnvelopeFields.signatureHeader]: input.signature,
  }
}

/** 时钟窗口（毫秒）：`|now - timestamp| > window` ⇒ 拒（设计稿 §9 的 `timestamp` 防重放） */
export const HOST_SIGNATURE_CLOCK_WINDOW_MS = 5 * 60_000

/** nonce 的 LRU 容量（窗口内的去重表；host 侧维护） */
export const HOST_NONCE_CACHE_SIZE = 20_000

/**
 * `sandbox-host` 侧的 HMAC 验签（P1-25b-2）。
 *
 * 规范化串与头名**都在** `@doubulea/shared/hostSigning`（那一份同时给阶段 b-6 的控制面 `hostClient`
 * 用）—— 本文件只做 Node 侧的两件事：算 HMAC、时序安全比较。两边各写一份规范化串的下场见 shared
 * 那份文件头（症状：host 回 401，控制面却以为一切正常）。
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

import { canonicalHostRequest, HOST_SIGNATURE_ALGORITHM } from '@doubulea/shared'

export { HOST_SIGNATURE_ALGORITHM }

/** 待签的请求（与 shared 的入参同形，避免本包再造一个形状） */
export type HostSignableRequest = Parameters<typeof canonicalHostRequest>[0]

/** `HMAC-SHA256(secret, canonical)` 的十六进制 */
export function signHostRequest(secret: string, request: HostSignableRequest): string {
  return createHmac('sha256', secret).update(canonicalHostRequest(request), 'utf8').digest('hex')
}

/** 验签结论（`reason` 就是拒绝理由：`missing-header` / `bad-signature`） */
export type HostSignatureVerdict = { ok: true } | { ok: false; reason: 'missing-header' | 'bad-signature' }

/**
 * 验签（**时序安全比较**；长度不等直接拒）。
 *
 * ⚠️ 时钟窗口与 nonce 去重是**中间件**的职责（`replayGuard.ts`）：这里只回答"串对不对"，
 * 好让 `--check-config` / 回归脚本能只验算法而不用维护 nonce 表。
 */
export function verifyHostSignature(input: {
  secret: string
  signature: string | undefined
  request: HostSignableRequest
}): HostSignatureVerdict {
  if (input.signature === undefined || input.signature.trim() === '') return { ok: false, reason: 'missing-header' }
  const expected = Buffer.from(signHostRequest(input.secret, input.request), 'utf8')
  const given = Buffer.from(input.signature.trim().toLowerCase(), 'utf8')
  if (expected.length !== given.length) return { ok: false, reason: 'bad-signature' }
  return timingSafeEqual(expected, given) ? { ok: true } : { ok: false, reason: 'bad-signature' }
}

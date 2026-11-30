/**
 * builder 侧的 HMAC 验签（P1-25c-1）。
 *
 * 规范化串**只此一处**：`@doubulea/shared/hostSigning`。builder 与控制面 `builderClient`
 * 都用同一份；信封头名也复用 `x-host-id`（值 = builder id）—— 它是"这条请求发给哪台构建机"的
 * 身份位，不随角色改名字（设计稿 §9 的信封是 host / builder 共用的）。
 *
 * ⚠️ 这里**不做**时钟窗口与 nonce 去重（那是 `replayGuard.ts` 的职责，且必须在验签之后）。
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

import { canonicalHostRequest, HOST_SIGNATURE_ALGORITHM } from '@doubulea/shared'

export { HOST_SIGNATURE_ALGORITHM }

export type BuilderSignableRequest = Parameters<typeof canonicalHostRequest>[0]

export function signBuilderRequest(secret: string, request: BuilderSignableRequest): string {
  return createHmac('sha256', secret).update(canonicalHostRequest(request), 'utf8').digest('hex')
}

export type BuilderSignatureVerdict = { ok: true } | { ok: false; reason: 'missing-header' | 'bad-signature' }

export function verifyBuilderSignature(input: {
  secret: string
  signature: string | undefined
  request: BuilderSignableRequest
}): BuilderSignatureVerdict {
  if (input.signature === undefined || input.signature.trim() === '') return { ok: false, reason: 'missing-header' }
  const expected = Buffer.from(signBuilderRequest(input.secret, input.request), 'utf8')
  const given = Buffer.from(input.signature.trim().toLowerCase(), 'utf8')
  if (expected.length !== given.length) return { ok: false, reason: 'bad-signature' }
  return timingSafeEqual(expected, given) ? { ok: true } : { ok: false, reason: 'bad-signature' }
}
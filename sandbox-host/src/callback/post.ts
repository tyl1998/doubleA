/**
 * host → 控制面的**通用签名回调**（P1-25d-2）—— watcher 事件 / 将来其它低频通知共用
 *
 * 与容器回调中转（`relay.ts`）同一套信封：`canonicalHostRequest` + `callbackEnvelopeHeaders`
 * （hostId / timestamp / nonce / requestId / signature）。差别只在**没有容器令牌**：
 * 调用方是 host 自己，控制面只验 host 签名。
 */

import { callbackEnvelopeHeaders } from './relay.js'

export interface SignedCallbackTarget {
  baseUrl: string
  signingKey: string
  hostId: string
  timeoutMs: number
  now?: () => number
  fetch?: typeof fetch
}

export interface SignedCallbackResult {
  status: number
  ok: boolean
  text: string
}

/** 发一条 host 签名的 JSON 回调（`path` 必须是**内部入口**路径，可带查询串） */
export async function postSignedHostCallback(
  target: SignedCallbackTarget,
  input: { path: string; body: Buffer },
): Promise<SignedCallbackResult> {
  const envelope = callbackEnvelopeHeaders({
    signingKey: target.signingKey,
    hostId: target.hostId,
    method: 'POST',
    internalPath: input.path,
    body: input.body,
    now: (target.now ?? Date.now)(),
  })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), target.timeoutMs)
  timer.unref?.()
  try {
    const response = await (target.fetch ?? fetch)(`${target.baseUrl.replace(/\/+$/u, '')}${input.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...envelope },
      body: input.body,
      signal: controller.signal,
    })
    return { status: response.status, ok: response.ok, text: await response.text() }
  } finally {
    clearTimeout(timer)
  }
}
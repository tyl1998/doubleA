/**
 * 回调要送给**哪台控制面**（P1-25b-5；设计稿 §9「host 不读 `chat.active`、不持有路由逻辑」的
 * **唯一例外，且是刻意的**）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么这一步必须在 host（而不是在 gateway）
 * ─────────────────────────────────────────────────────────────────────
 * 设计稿 §4 的粘性来源是 `chat.active:{conversationId}` 的 `controlPlaneId`（"持有该会话 SSE 通道的
 * 那台控制面"）。gateway 侧也有这把键，但 **host 先看到请求**，而且：
 *   · 若让 gateway 判，host 就得把回调发给"某个网关"，而网关可能不属于那台控制面 ⇒ 还要一跳内部转发，
 *     多一层"网关 → 网关"，失败面与排障成本都翻倍；
 *   · host 判只需要**一次 Redis GET**（`chat.active` 的值本来就是控制面写的，host 只读）。
 *
 * ⇒ 判据拆成两层，各自只有一条：
 *   · **host**：`/api/sandbox/mcp/call`、`/api/sandbox/builtin/call`（`shared#classifySandboxCallback`
 *     的 `sticky`）⇒ 读 `chat.active`，把回调送给 **`controlPlaneId` 对应的回调地址**；
 *     其余回调（工具清单 / 工作区 / git 凭据 / 控制信号）⇒ 默认回调地址（任一台都行）。
 *   · **gateway**：只送给自己那台控制面（见 `router/gateway.ts`）。
 *
 * ⚠️ **目录读不到时不猜**：`chat.active` 缺失 / 值坏 / `controlPlaneId=null`（旧快照）⇒ 用默认地址，
 *   并在日志里记 `sticky-miss`。这时"确认类回调落错控制面"的后果与 v1 相同（`NO_CHANNEL`），
 *   **但不会更糟**（至少没把请求扔给一台根本不存在的机器）。
 *
 * ⚠️ host **只读**这把键：不续期、不创建、不写 —— 它属于控制面（写侧 `orchestrator/sse.ts`）。
 */

import { classifySandboxCallback, parseActiveSnapshot } from '@doubulea/shared'

import { ResplRedis } from '../registration.js'

/** 回调目标：`url` = 完整基址（`http://gateway:13000`） */
export interface CallbackTarget {
  url: string
  /** 这一跳的判据（日志 / 回归断言用） */
  reason: 'sticky' | 'default' | 'sticky-miss' | 'sticky-without-map'
}

/** 控制面 id → 回调基址（部署方配 `SANDBOX_HOST_CONTROL_PLANES=cpA=http://gw-a:13000,cpB=http://gw-b:13000`） */
export type ControlPlaneCallbackMap = Readonly<Record<string, string>>

/**
 * `"cpA=http://a:1, cpB=http://b:2"` → 映射（**纯函数**；非法项直接丢弃并回报，便于 `--check-config` 报错）。
 *
 * 形式刻意与 `HOST_ALLOWED_REGISTRIES` 同族：逗号分隔的 `key=value`，value 是 URL。
 */
export function parseControlPlaneCallbackMap(raw: string): { map: Record<string, string>; invalid: string[] } {
  const map: Record<string, string> = {}
  const invalid: string[] = []
  for (const item of raw.split(',')) {
    const entry = item.trim()
    if (entry === '') continue
    const eq = entry.indexOf('=')
    if (eq <= 0 || eq === entry.length - 1) {
      invalid.push(entry)
      continue
    }
    const id = entry.slice(0, eq).trim()
    const url = entry.slice(eq + 1).trim()
    if (id === '' || !/^https?:\/\/[^/\s]+/u.test(url)) {
      invalid.push(entry)
      continue
    }
    map[id] = url.replace(/\/+$/u, '')
  }
  return { map, invalid }
}

/**
 * `chat.active` 的原始值 → `controlPlaneId`（`undefined` = 未知）。
 *
 * 复用 `shared#parseActiveSnapshot`（唯一读侧）：它已经把"旧快照 / 值坏 / 空串"统一成 `null`。
 */
export function readControlPlaneId(raw: string | null | undefined): string | undefined {
  if (raw === null || raw === undefined) return undefined
  const snapshot = parseActiveSnapshot(raw)
  return snapshot.controlPlaneId ?? undefined
}

/**
 * 选这次回调的目标（**纯函数**：读目录由调用方注入，便于回归不连 Redis）。
 *
 * @param defaultUrl 默认回调地址（`SANDBOX_HOST_CALLBACK_URL`）
 * @param map        控制面 id → 回调地址
 * @param readActive `conversationId` → `chat.active` 原始值（缺省 ⇒ 不读，一切走默认地址）
 * @param conversationId 这次回调属于哪个会话（从 `x-sandbox-token` 解出来的；`undefined` = 不知道）
 */
export async function selectCallbackTarget(input: {
  method: string
  pathname: string
  defaultUrl: string | undefined
  map: ControlPlaneCallbackMap
  conversationId: string | undefined
  readActive?: (conversationId: string) => Promise<string | null>
}): Promise<CallbackTarget | undefined> {
  const dispatch = classifySandboxCallback(input.method, input.pathname)
  const fallback = input.defaultUrl
  if (dispatch.kind !== 'sticky') {
    return fallback === undefined ? undefined : { url: fallback, reason: 'default' }
  }
  if (input.conversationId === undefined || input.readActive === undefined) {
    return fallback === undefined ? undefined : { url: fallback, reason: 'sticky-miss' }
  }
  let raw: string | null
  try {
    raw = await input.readActive(input.conversationId)
  } catch {
    return fallback === undefined ? undefined : { url: fallback, reason: 'sticky-miss' }
  }
  const controlPlaneId = readControlPlaneId(raw)
  if (controlPlaneId === undefined) return fallback === undefined ? undefined : { url: fallback, reason: 'sticky-miss' }
  const mapped = input.map[controlPlaneId]
  if (mapped === undefined) {
    // 目录指向一台本 host **没有地址**的控制面 ⇒ 不猜（猜错 = 危险工具静默按未执行拒）
    return fallback === undefined ? undefined : { url: fallback, reason: 'sticky-without-map' }
  }
  return { url: mapped, reason: 'sticky' }
}

// ═════════════════════════════ 只读 Redis（令牌 ⇒ 会话 / chat.active） ═════════════════════════════

/**
 * 回调中转需要的**两个只读**查询（注入点：生产走 `ResplRedis`，回归传内存实现）。
 *
 * ⚠️ 只管**读**：host 从不写 `sandbox.token:*`（控制面写）与 `chat.active:*`（控制面写）——
 *   写它们会造出第二条真相（那正是 v2 要消解的分叉）。
 */
export interface CallbackReader {
  /** `sandbox.token:{token}` → 会话 id（`null` = 不认这个令牌） */
  tokenConversationId(token: string): Promise<string | null>
  /** `chat.active:{conversationId}` → 原始值（`null` = 没有活跃流） */
  readChatActive(conversationId: string): Promise<string | null>
  close?: () => Promise<void>
}

/**
 * 建一个只读 Redis 连接（**懒连接**：第一次查询时才 `open`；失败后下一次查询重连 —— 回调是低频路径，
 * 不值得为它维护一个常驻心跳）。
 */
export function createCallbackReader(input: { redisUrl: string; open?: (url: string) => Promise<ResplRedis> }): CallbackReader {
  const open = input.open ?? ((url: string) => ResplRedis.open(url))
  let client: Promise<ResplRedis> | undefined
  const get = (): Promise<ResplRedis> => {
    client ??= open(input.redisUrl).catch((error: unknown) => {
      client = undefined
      throw error
    })
    return client
  }
  return {
    tokenConversationId: async (token) => await (await get()).get(`sandbox.token:${token}`),
    readChatActive: async (conversationId) => await (await get()).get(`chat.active:${conversationId}`),
    close: async () => {
      const pending = client
      client = undefined
      if (pending !== undefined) {
        try {
          ;(await pending).close()
        } catch {
          // 已经断了
        }
      }
    },
  }
}

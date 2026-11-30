/**
 * egress 策略的**运行期下发**（P1-25b-5；设计稿 §9「出网策略由控制面下发，不由 host 读库」）。
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §9 —— 控制面在 `setEgressPolicy` 时与周期心跳里把解析后的
 *      策略（`{allow, deny, modelHosts, revision}`）推给**每个已注册 host（含 `ready=false`）**
 *      （`POST /host/egress/policy`），host 回报已应用的 `revision`，控制面据此显示"已下发 / 滞后"。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 三件事，各有唯一落点
 * ─────────────────────────────────────────────────────────────────────
 *   ① **解析**（scope + 两张表 + 模型池 → `{allow, deny, modelHosts}`）：**复用** `shared#resolveEgressPolicy`
 *      —— 与 v1 `egress-up.sh#compute_policy` 同一口径（`ALL`⇒`['*']`；`NONE`/`REGISTRY` ⇒ 模型池 ∪ …）。
 *      `revision` 是**单调递增的墙钟毫秒**：它只需要"后写的更大"，不需要全局有序。
 *   ② **下发**（逐 host POST）：签名在 b-6 的 `hostClient`；本批先用同一份 `shared#hostSigning` 现签。
 *      ⚠️ **失败只记不抛**：一台 host 离线不该让管理员"点保存"失败 —— 下一拍心跳会重推。
 *   ③ **回执**（`revision < 当前` ⇒ 滞后）：host 回的是它**应用到的** revision；控制面只展示，不重试循环
 *      （同一条策略在下一拍会再推一次，`egressPolicy.ts` 的单调守门会让重复下发变成幂等写）。
 *
 * ★ 与 v1 的关系：`infra/scripts/egress-up.sh` 的"读库 + 解析 + 写策略文件"在 v2 里由本文件接替；
 *   脚本仍保留"起代理本身"（且 `--host` 模式下只起不读库，见该脚本头注）。阶段 b 期间**两条路径可以并存**：
 *   谁都写同一个策略文件也没关系（内容一致时 `rename` 是幂等的），而**读库**的那条会被本批的
 *   `egress:regression` 钉住"不再是唯一来源"。
 */

import { createHmac } from 'node:crypto'

import {
  HOST_API_CONTRACT_VERSION,
  HOST_API_ROUTES,
  canonicalHostRequest,
  hostEnvelopeHeaders,
  resolveEgressPolicy,
  type EgressScope,
  type SandboxHostRegistration,
} from '@doubulea/shared'

import { config } from '../config.js'
import { getLogger } from '../infra/logger.js'
import { getPrisma } from '../infra/prisma.js'
import { getRedis, readRegistrationRaw } from '../infra/redis.js'
import { getEgressPolicy, modelHostsOfProviders } from '../services/egressPolicy.service.js'

/** 一次下发的目标（host 注册值里的最小字段） */
export interface EgressHostTarget {
  hostId: string
  hostApiUrl: string
}

/** 单台 host 的下发结果（日志 / 管理页） */
export interface EgressPushResult {
  hostId: string
  ok: boolean
  /** host 回报的已应用 revision（`ok=false` 时 = 当前本地记录 / `null` = 不知道） */
  appliedRevision: number | null
  detail: string | undefined
}

/** 进程内的"已下发 revision"（`/admin/egress` 显示"滞后"用；进程重启后归零，由下一拍重推） */
let lastPushedRevision = 0
let lastPushAt: number | null = null

/** 当前已下发的 revision（`0` = 本进程还没推过） */
export function lastEgressRevision(): { revision: number; pushedAt: number | null } {
  return { revision: lastPushedRevision, pushedAt: lastPushAt }
}

/** 回归用：把内部状态复位（**只给脚本**；生产没有调用方） */
export function resetEgressRevisionForTest(): void {
  lastPushedRevision = 0
  lastPushAt = null
}

/**
 * `revision` = "这次下发的单调序号"：取 `max(now, lastPushed+1)`。
 *
 * ⚠️ 不落库：它只用于"host 应用的 >= 我最近推的"，进程重启后从当前墙钟重新开始 —— 只要它
 *   **比 host 上次收到的都大**就够了（host 的守门是"更旧的不覆盖"）。
 */
export function nextEgressRevision(now: number, last: number): number {
  return Math.max(now, last + 1)
}

/**
 * 由库里的策略 + 模型池解析出**要下发的那份**（**纯函数**：模型池主机由调用方读好传进来）。
 *
 * @returns `allow` 里已经并入模型池主机（`NONE` / `REGISTRY` 档）；`ALL` 档是 `['*']`
 */
export function buildHostPolicyPayload(input: {
  scope: EgressScope
  allowHosts: readonly string[]
  denyHosts: readonly string[]
  modelHosts: readonly string[]
  revision: number
}): { contractVersion: number; revision: number; allow: string[]; deny: string[]; modelHosts: string[] } {
  const resolved = resolveEgressPolicy({
    scope: input.scope,
    allowHosts: input.allowHosts,
    denyHosts: input.denyHosts,
    modelHosts: input.modelHosts,
  })
  return {
    contractVersion: HOST_API_CONTRACT_VERSION,
    revision: input.revision,
    allow: resolved.allow,
    deny: resolved.deny,
    modelHosts: [...input.modelHosts],
  }
}

/** host 签名（与 host 侧 `signing.ts` 同一份规范化串；b-6 的 `hostClient` 落地后这里改为复用） */
function signHostCall(input: {
  secret: string
  method: string
  path: string
  body: string
  hostId: string
  now: number
}): Record<string, string> {
  const timestamp = String(input.now)
  const nonce = `${input.now.toString(36)}-${Math.random().toString(16).slice(2, 10)}`
  const requestId = `egress-${nonce}`
  const signature = createHmac('sha256', input.secret)
    .update(canonicalHostRequest({ method: input.method, path: input.path, timestamp, nonce, requestId, body: input.body }), 'utf8')
    .digest('hex')
  return hostEnvelopeHeaders({ hostId: input.hostId, timestamp: input.now, nonce, requestId, signature })
}

/**
 * 逐 host 下发（**唯一写入口**）。`fetch` 可注入（回归不联网）。
 *
 * @param hosts 目标 host（缺省由 {@link listRegisteredHosts} 从注册键读）
 */
export async function pushEgressPolicy(input: {
  hosts?: readonly EgressHostTarget[]
  fetch?: typeof fetch
  now?: number
  signingKey?: string | undefined
} = {}): Promise<{ revision: number; results: EgressPushResult[] }> {
  const now = input.now ?? Date.now()
  const revision = nextEgressRevision(now, lastPushedRevision)
  const policy = await getEgressPolicy()
  const modelHosts = await listEnabledModelHosts()
  const payload = buildHostPolicyPayload({
    scope: policy.scope,
    allowHosts: policy.allowHosts,
    denyHosts: policy.denyHosts,
    modelHosts,
    revision,
  })
  const hosts = input.hosts ?? (await listRegisteredHosts())
  const signingKey = input.signingKey ?? config.sandbox.hostSigningKey
  const doFetch = input.fetch ?? fetch
  const body = JSON.stringify(payload)
  const results: EgressPushResult[] = []
  for (const host of hosts) {
    if (signingKey === undefined) {
      results.push({ hostId: host.hostId, ok: false, appliedRevision: null, detail: 'no-signing-key' })
      continue
    }
    const headers = {
      'content-type': 'application/json',
      ...signHostCall({ secret: signingKey, method: 'POST', path: HOST_API_ROUTES.egressPolicy, body, hostId: host.hostId, now }),
    }
    try {
      const response = await doFetch(`${host.hostApiUrl}${HOST_API_ROUTES.egressPolicy}`, { method: 'POST', headers, body })
      const text = await response.text()
      const applied = parseAppliedRevision(text)
      if (response.ok && applied !== null) {
        results.push({ hostId: host.hostId, ok: true, appliedRevision: applied, detail: undefined })
      } else {
        results.push({ hostId: host.hostId, ok: false, appliedRevision: applied, detail: `status ${String(response.status)}` })
      }
    } catch (error) {
      results.push({ hostId: host.hostId, ok: false, appliedRevision: null, detail: error instanceof Error ? error.message : String(error) })
    }
  }
  lastPushedRevision = revision
  lastPushAt = now
  const failed = results.filter((item) => !item.ok)
  getLogger().info(
    { revision, hosts: results.length, failed: failed.length },
    failed.length === 0 ? 'egress 策略已下发到全部 host' : `egress 策略下发：${String(failed.length)} 台未确认（下一拍心跳重推）`,
  )
  return { revision, results }
}

/** 响应体 → `appliedRevision`（`null` = 解析不出来；**不抛**） */
export function parseAppliedRevision(text: string): number | null {
  try {
    const decoded = JSON.parse(text) as {
      data?: { appliedRevision?: unknown }
      error?: { data?: { appliedRevision?: unknown } }
    }
    const data = decoded.data ?? decoded.error?.data
    const value = data?.appliedRevision
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
  } catch {
    return null
  }
}

/**
 * 读**所有已注册 host**（不含过期判定：过期的注册键会在 TTL 后自然消失，而"推给一台已经死掉的"
 * 只会在 `pushEgressPolicy` 里变成一条失败日志 —— 比"漏推一台还活着的"便宜得多）。
 *
 * ⚠️ 只读注册键、**不读** `sandbox:host` 的解析器：本函数要的是"有哪些 hostId"，不是"它是否健康"。
 *   `readRegistrationRaw` 是既有的**单键**原语；批量扫描由 `hostRegistry.ts` 提供（b-6 也会用它）。
 */
export async function listRegisteredHosts(): Promise<EgressHostTarget[]> {
  const keys = await scanHostRegistrationKeys(getRedis())
  const out: EgressHostTarget[] = []
  for (const { hostId, key } of keys) {
    const raw = await readRegistrationRaw(key)
    if (raw === null) continue
    try {
      const parsed = JSON.parse(raw) as { hostApiUrl?: unknown }
      if (typeof parsed.hostApiUrl === 'string' && parsed.hostApiUrl.trim() !== '') out.push({ hostId, hostApiUrl: parsed.hostApiUrl.trim() })
    } catch {
      // 值坏只丢这一条（同 `parseSandboxHostRegistration` 的纪律）
      continue
    }
  }
  return out
}

/**
 * `SCAN sandbox:host:*` → `[{hostId, key}]`（**数量级 = host 数**，几十个以内；同 `readRegistrationKeys`）。
 *
 * `scan` 的签名写成 ioredis 的重载形态（只接受 `MATCH`/`COUNT` 字面量），于是回归可以塞一个同类桩。
 */
export async function scanHostRegistrationKeys(redis: {
  scan: (cursor: string, matchToken: 'MATCH', pattern: string, countToken: 'COUNT', count: string) => Promise<[string, string[]]>
}): Promise<Array<{ hostId: string; key: string }>> {
  const keys: Array<{ hostId: string; key: string }> = []
  let cursor = '0'
  do {
    const [next, batch] = await redis.scan(cursor, 'MATCH', 'sandbox:host:*', 'COUNT', '100')
    cursor = next
    for (const key of batch) {
      if (!key.startsWith('sandbox:host:')) continue
      const hostId = key.slice('sandbox:host:'.length)
      if (hostId === '' || keys.some((item) => item.key === key)) continue
      keys.push({ hostId, key })
    }
  } while (cursor !== '0')
  return keys
}

/** 读库里 enabled 的 model provider 主机（**只读**；失败只 warn 并回空表 —— 与 v1 脚本的"取不到就不注入"一致） */
export async function listEnabledModelHosts(): Promise<string[]> {
  try {
    const rows = await getPrisma().modelProvider.findMany({ where: { enabled: true }, select: { baseUrl: true, customUrl: true } })
    return modelHostsOfProviders(rows)
  } catch (error) {
    getLogger().warn({ detail: error instanceof Error ? error.message : String(error) }, '读模型池主机失败：本次下发不注入模型主机')
    return []
  }
}

/**
 * 周期心跳式下发（P1-25b-5）：**只在有 host 注册时**才推（单机 v1 形态下这是零成本的空转）。
 *
 * ⚠️ 与 v1 `egress-up.sh --watch` 的区别：v1 是**代理所在机器**每 30s 读一次库；v2 是**控制面**每
 *   `intervalSec` 推一次已解析好的策略。两条同时存在时，写进策略文件的内容一致（`rename` 幂等），
 *   而 host 回报的 `revision` 只有控制面这一条路能对上。
 *
 * @returns 停止函数（进程退出 / 回归收尾时调）
 */
export function startEgressPolicyPusher(options: { intervalSec: number; push?: typeof pushEgressPolicy }): () => void {
  const push = options.push ?? pushEgressPolicy
  if (options.intervalSec <= 0) return () => undefined
  let stopped = false
  const tick = async (): Promise<void> => {
    if (stopped) return
    try {
      await push()
    } catch (error) {
      getLogger().warn({ detail: error instanceof Error ? error.message : String(error) }, 'egress 策略周期下发失败（下一拍重试）')
    }
  }
  const timer = setInterval(() => void tick(), options.intervalSec * 1_000)
  timer.unref?.()
  return () => {
    stopped = true
    clearInterval(timer)
  }
}

/** `SandboxHostRegistration` → 下发目标（导给回归与 b-6 复用） */
export function egressTargetOf(registration: SandboxHostRegistration): EgressHostTarget {
  return { hostId: registration.hostId, hostApiUrl: registration.hostApiUrl }
}
